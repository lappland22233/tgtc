import { Injectable, Logger, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, TreeRepository, Not, IsNull, In } from 'typeorm';
import { Folder } from '../common/entities/folder.entity';
import { File } from '../common/entities/file.entity';
import { TelegramFileCopy } from '../common/entities/telegram-file-copy.entity';
import { AuditService } from '../common/services/audit.service';
import { AuditAction } from '../common/entities/audit-log.entity';
import { CreateFolderDto, RenameFolderDto, MoveFolderDto, MoveFileDto, RenameFileDto, CopyFileDto } from './folder.dto';
import { databaseCast, databaseForUpdate, databasePessimisticWriteLock, databaseQuery, databaseRawQuery, getDatabaseType, isDatabaseUniqueViolation } from '../database/database-types';
import { DirectoryNamespaceService } from '../common/services/directory-namespace.service';

const SOFT_DELETE_GRACE_DAYS = 7;

/** 文件夹最大嵌套深度（根目录子级为 0）。限制层级避免闭包表平方级膨胀与递归栈溢出 */
const MAX_FOLDER_DEPTH = 20;

/** Windows 保留设备名：不区分大小写、忽略扩展名（如 con.txt 也命中） */
const RESERVED_DEVICE_NAME_PATTERN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * 文件夹服务：网盘层级管理。
 *
 * 设计要点：
 * 1. 所有操作强制校验 ownership（ownerId === user.id），防止跨用户越权。
 * 2. 移动文件夹时检测循环（不能把文件夹移入自己的子树）。
 * 3. 软删除联动子树 + 内含文件，沿用 files 表的 7 天延迟机制。
 * 4. 文件移动到 null folderId = 网盘根目录。
 *
 * 注意：注入 TreeRepository 的方式 —— NestJS @nestjs/typeorm v10 不再导出
 * InjectTreeRepository 装饰器；使用 @InjectRepository + 类型断言，
 * TypeORM 会根据 entity 的 @Tree 装饰器自动返回 TreeRepository 实例。
 */
@Injectable()
export class FolderService {
  private readonly logger = new Logger(FolderService.name);
  /** SQLite 下串行化目录创建/移动的进程内队列（SQLite 无行锁，避免并发成环/重名竞态）。 */
  private sqliteFolderChain: Promise<void> = Promise.resolve();

  constructor(
    @InjectRepository(Folder)
    private readonly folderRepo: TreeRepository<Folder>,
    @InjectRepository(File)
    private readonly fileRepo: Repository<File>,
    private readonly audit: AuditService,
    private readonly namespace: DirectoryNamespaceService,
  ) {}

  // ---------- 查询方法 ----------

  /** 列出指定文件夹下的直接子文件夹 */
  async listSubfolders(ownerId: string, parentId: string | null): Promise<Folder[]> {
    if (parentId) {
      await this.assertFolderOwned(parentId, ownerId);
    }
    return this.folderRepo.find({
      where: { ownerId, parentId: parentId ?? IsNull(), isDeleted: false },
      order: { name: 'ASC' },
    });
  }

  /**
   * 构建当前用户的完整文件夹树（递归），用于左侧导航。
   * 单次查询拿到所有未删的 folder，前端在内存里构建树。
   * 用户单账号 folder 数量预期 <5000，O(n) 内存构建可接受。
   */
  async getTree(ownerId: string): Promise<Folder[]> {
    const allFolders = await this.folderRepo.find({
      where: { ownerId, isDeleted: false },
      order: { name: 'ASC' },
    });
    return this.buildTreeFromFlat(allFolders);
  }

  /**
   * 返回从根到当前文件夹的路径（面包屑）。
   *
   * 沿 parentId 链逐级上溯实现，不依赖闭包表行：历史上闭包联结表名曾配置错误
   * （实体默认解析为 folders_closure，而迁移建的是 folder_closure），存量文件夹
   * 的闭包行可能缺失或从未写入，若此处用 findAncestors（闭包表查询）会导致
   * 面包屑返回空甚至 SQL 报错，进而阻断前端文件夹导航。
   * folders."parentId" 有索引且深度 ≤ MAX_FOLDER_DEPTH，O(depth) 单行查询可接受。
   */
  async getBreadcrumb(ownerId: string, folderId: string | null): Promise<Folder[]> {
    if (!folderId) return [];
    const path: Folder[] = [];
    let current: Folder | null = await this.assertFolderOwned(folderId, ownerId);
    const seen = new Set<string>();
    while (current) {
      if (seen.has(current.id)) break; // 脏数据防御：parentId 成环时终止
      seen.add(current.id);
      path.push(current);
      if (!current.parentId) break;
      current = await this.folderRepo.findOne({ where: { id: current.parentId } });
      // 祖先必须属于同一用户（跨用户数据视为断链）
      if (current && current.ownerId !== ownerId) break;
    }
    // path 收集顺序为自身→根，反转为根→自身；与旧实现一致过滤已删除节点
    return path.reverse().filter((f) => !f.isDeleted);
  }

  /**
   * 列出指定文件夹下的内容（子文件夹 + 文件），用于网盘主区域。
   * 这是网盘用户最常调用的接口，需保证性能。
   */
  async listContents(
    ownerId: string,
    folderId: string | null,
    options: { includeDeleted?: boolean; page?: number; limit?: number } = {},
  ) {
    if (folderId) {
      await this.assertFolderOwned(folderId, ownerId);
    }
    const fileWhere: Record<string, unknown> = {
      uploaderId: ownerId,
      folderId: folderId ?? IsNull(),
    };
    if (!options.includeDeleted) {
      fileWhere.isDeleted = false;
    }
    // C-09：本接口是网盘最常调用的端点。此前无条件 find 全量加载目录内所有文件，
    // 万级文件目录每次浏览/刷新都要全表段加载 + 全量 JSON 序列化，内存与响应时间线性膨胀。
    // 显式传 page/limit 时改为分页；省略时保持历史全量行为，不破坏既有调用方。
    const paginated = options.page !== undefined && options.limit !== undefined;
    const [subfolders, filesResult] = await Promise.all([
      this.folderRepo.find({
        where: { ownerId, parentId: folderId ?? IsNull(), isDeleted: false },
        order: { name: 'ASC' },
      }),
      paginated
        ? this.fileRepo.findAndCount({
          where: fileWhere,
          order: { originalName: 'ASC' },
          skip: (options.page! - 1) * options.limit!,
          take: options.limit!,
        })
        : this.fileRepo.find({
          where: fileWhere,
          order: { originalName: 'ASC' },
        }),
    ]);
    if (paginated) {
      const [files, total] = filesResult as [File[], number];
      return { subfolders, files, total, page: options.page, limit: options.limit };
    }
    return { subfolders, files: filesResult as File[] };
  }

  // ---------- 写操作 ----------

  /** 在 SQLite 进程内串行链上执行目录写操作（createFolder / moveFolder 共用）。 */
  private async withSqliteFolderChain<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.sqliteFolderChain;
    let release!: () => void;
    this.sqliteFolderChain = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async createFolder(ownerId: string, dto: CreateFolderDto): Promise<Folder> {
    if (getDatabaseType() === 'sqlite') {
      return this.withSqliteFolderChain(() => this.createFolderInternal(ownerId, dto));
    }
    return this.createFolderInternal(ownerId, dto);
  }

  private async createFolderInternal(ownerId: string, dto: CreateFolderDto): Promise<Folder> {
    // 特殊保留名称拦截（'.'/'..' 与 Windows 设备名），在任何持久化操作之前执行
    this.assertFolderNameAllowed(dto.name);
    // 保留 assertFolderOwned 返回的完整父实体，供下方 parent 关联使用；
    // 仅传 { id } 部分对象会让 TypeORM 闭包表插入时缺少必要的实体信息
    let parentFolder: Folder | null = null;
    if (dto.parentId) {
      parentFolder = await this.assertFolderOwned(dto.parentId, ownerId);
      // 嵌套深度上限校验，避免闭包表平方级膨胀与递归栈溢出
      const parentDepth = await this.getFolderDepth(dto.parentId);
      if (parentDepth + 1 > MAX_FOLDER_DEPTH) {
        throw new BadRequestException(`文件夹嵌套层级不能超过 ${MAX_FOLDER_DEPTH} 层`);
      }
    }
    const existing = await this.folderRepo.findOne({
      where: { ownerId, parentId: dto.parentId ?? IsNull(), name: dto.name, isDeleted: false },
    });
    if (existing) {
      throw new ConflictException('同层级下已存在同名文件夹');
    }
    const folder = this.folderRepo.create({
      name: dto.name,
      ownerId,
      parentId: dto.parentId ?? null,
      parent: parentFolder,
    });
    let saved: Folder;
    try {
      // v1.2.6：文件夹记录与统一命名空间占用在同一事务内完成，
      // 与文件/文件夹跨表重名（大小写不敏感）冲突时整体回滚。
      saved = await this.folderRepo.manager.transaction(async (manager) => {
        const created = await manager.getRepository(Folder).save(folder);
        await this.namespace.acquire(manager, {
          ownerId,
          folderId: dto.parentId ?? null,
          name: dto.name,
          entityType: 'folder',
          entityId: created.id,
        });
        return created;
      });
    } catch (error: unknown) {
      // G6-06：并发下同层重名可能绕过服务层 pre-check，被部分唯一索引（23505）兜底拦截，
      // 统一转为 409 冲突，与 pre-check 的语义一致。
      this.throwConflictIfUniqueViolation(error, '同层级下已存在同名文件或文件夹');
      throw error;
    }
    this.audit.log({
      action: 'folder_create' as AuditAction,
      userId: ownerId,
      resourceType: 'folder',
      resourceId: saved.id,
      metadata: { name: dto.name, parentId: dto.parentId ?? null },
    });
    return saved;
  }

  async renameFolder(ownerId: string, id: string, dto: RenameFolderDto): Promise<Folder> {
    // 特殊保留名称拦截，与 createFolder 规则一致
    this.assertFolderNameAllowed(dto.name);
    const folder = await this.assertFolderOwned(id, ownerId);
    const oldName = folder.name;
    let saved: Folder;
    try {
      // v1.2.6：重命名与统一命名空间键更新同事务，跨表（文件）重名同样冲突
      saved = await this.folderRepo.manager.transaction(async (manager) => {
        const repo = manager.getRepository(Folder);
        // 事务内行锁重读 + 字段级 UPDATE：事务外读到的快照可能已被并发软删/移动改写，
        // 整实体 save() 会把 isDeleted / deleteScheduledAt / parentId 一并回写，
        // 表现为「已进回收站的目录被重命名复活」或「并发移动被回滚到旧父级」。
        const locked = await repo.findOne({
          where: { id, ownerId, isDeleted: false },
          ...databasePessimisticWriteLock(),
        });
        if (!locked) throw new NotFoundException('文件夹不存在或已被删除');
        const sibling = await repo.findOne({
          where: {
            ownerId,
            parentId: locked.parentId ?? IsNull(),
            name: dto.name,
            isDeleted: false,
            id: Not(id),
          },
        });
        // 与 createFolder 保持一致：重名是资源冲突（409），不是参数格式错误（400）
        if (sibling) throw new ConflictException('同层级下已存在同名文件夹');
        await repo.update(id, { name: dto.name });
        await this.namespace.acquire(manager, {
          ownerId,
          folderId: locked.parentId ?? null,
          name: dto.name,
          entityType: 'folder',
          entityId: id,
        });
        locked.name = dto.name;
        return locked;
      });
    } catch (error: unknown) {
      // G6-06：并发重命名撞同名，由唯一索引兜底转 409
      this.throwConflictIfUniqueViolation(error, '同层级下已存在同名文件或文件夹');
      throw error;
    }
    this.audit.log({
      action: 'folder_rename' as AuditAction,
      userId: ownerId,
      resourceType: 'folder',
      resourceId: id,
      metadata: { from: oldName, to: dto.name },
    });
    return saved;
  }

  async moveFolder(ownerId: string, id: string, dto: MoveFolderDto): Promise<Folder> {
    if (getDatabaseType() === 'sqlite') {
      return this.withSqliteFolderChain(() => this.moveFolderInternal(ownerId, id, dto));
    }
    return this.moveFolderInternal(ownerId, id, dto);
  }

  private async moveFolderInternal(ownerId: string, id: string, dto: MoveFolderDto): Promise<Folder> {
    const newParentId = dto.parentId ?? null;

    // 事务内完成「校验 + 保存」，避免 check-then-act 竞态：
    // 先对被移动节点 SELECT ... FOR UPDATE 加行锁，串行化并发移动，
    // 防止两个并发 move 交换父子关系后形成 parentId 互指环。
    const { saved, oldParentId } = await this.folderRepo.manager.transaction(async (manager) => {
      const dbType = getDatabaseType();
      // 0. PostgreSQL：按 ownerId 取事务级咨询锁，把同一用户的目录移动串行化。
      // 仅锁 {id, newParentId} 不足以阻止「两对互不重叠的移动」各自通过环检测后
      // 合并成环（祖先链上的节点未被锁定，READ COMMITTED 下看不到对方未提交的修改）。
      if (dbType === 'postgres') {
        await databaseQuery<Array<Record<string, unknown>>>(
          manager,
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`folder-move:${ownerId}`],
          dbType,
        );
      }
      // 1. 一次性按 **ID 升序** 锁定涉及的节点。
      //
      // 为什么必须排序：并发执行「移 A 入 B」与「移 B 入 A」时，若各自先锁自己再锁对方，
      // 两个事务会以相反顺序持有行锁 → PostgreSQL 死锁（40P01）。
      // 统一的升序加锁顺序让后到的事务在第一个锁上排队，而不是互相等待。
      const idsToLock = Array.from(new Set([id, ...(newParentId ? [newParentId] : [])])).sort();
      const lockedRows = await databaseQuery<Folder[]>(
        manager,
        `SELECT * FROM folders WHERE id IN (${idsToLock.map((_, i) => `$${i + 1}`).join(', ')}) AND "ownerId" = $${idsToLock.length + 1} AND "isDeleted" = false ORDER BY id ASC${databaseForUpdate(dbType)}`,
        [...idsToLock, ownerId],
        dbType,
      );
      const locked = lockedRows.find(row => row.id === id);
      if (!locked) {
        throw new NotFoundException('文件夹不存在或无权访问');
      }
      // 先记录原父级，避免修改 parentId 后审计 from/to 恒为新值
      const oldParentId = locked.parentId;

      if (newParentId === id) {
        throw new BadRequestException('不能把文件夹移入自身');
      }

      let newParentIdFinal: string | null = null;
      if (newParentId) {
        // 2. 新父级已在同一批加锁中取回并校验（存在/未删/归属）
        if (!lockedRows.some(row => row.id === newParentId)) {
          throw new NotFoundException('文件夹不存在或无权访问');
        }
        // 3. 循环检测：新父级不能是当前文件夹的后代（沿 parentId 上溯，不依赖闭包表）
        // PG 已在步骤 0 串行化同一用户；SQLite 已在 withSqliteFolderChain 上串行化。
        if (await this.isDescendantOfInManager(manager, newParentId, id)) {
          throw new BadRequestException('不能把文件夹移入其自身子树');
        }
        // 4. 嵌套深度上限校验：新父级深度 + 1 + 被移动子树高度 不得超过上限
        const newParentDepth = await this.getFolderDepthInManager(manager, newParentId);
        const subtreeHeight = await this.getSubtreeHeightInManager(manager, id);
        if (newParentDepth + 1 + subtreeHeight > MAX_FOLDER_DEPTH) {
          throw new BadRequestException(`移动后文件夹嵌套层级不能超过 ${MAX_FOLDER_DEPTH} 层`);
        }
        newParentIdFinal = newParentId;
      }

      // 5. 同层级重名检查（排除自身）
      const sibling = await manager.getRepository(Folder).findOne({
        where: {
          ownerId,
          parentId: newParentIdFinal ?? IsNull(),
          name: locked.name,
          isDeleted: false,
          id: Not(id),
        },
      });
      if (sibling) {
        // 与 createFolder 保持一致：重名是资源冲突（409），不是参数格式错误（400）
        throw new ConflictException('目标层级下已存在同名文件夹');
      }

      // 6. 更新 parentId（走 SQL，保证闭包表与父链一致由 TypeORM save 语义处理）
      const repo = manager.getRepository(Folder);
      locked.parentId = newParentIdFinal;
      if (newParentIdFinal) {
        locked.parent = { id: newParentIdFinal } as Folder;
      } else {
        locked.parent = null;
      }
      let saved: Folder;
      try {
        saved = await repo.save(locked);
        // v1.2.6：移动同步更新统一命名空间 scopeKey；目标目录存在同名文件/文件夹时冲突回滚
        await this.namespace.acquire(manager, {
          ownerId,
          folderId: newParentIdFinal,
          name: locked.name,
          entityType: 'folder',
          entityId: id,
        });
      } catch (error: unknown) {
        // G6-06：并发移动撞同名，由唯一索引兜底转 409
        this.throwConflictIfUniqueViolation(error, '目标层级下已存在同名文件或文件夹');
        throw error;
      }
      return { saved, oldParentId };
    });

    this.audit.log({
      action: 'folder_move' as AuditAction,
      userId: ownerId,
      resourceType: 'folder',
      resourceId: id,
      metadata: { from: oldParentId, to: newParentId },
    });
    return saved;
  }

  /**
   * 软删除文件夹：联动软删子树 + 内含文件。
   * 沿用 files 表的 7 天延迟机制。
   */
  async softDeleteFolder(ownerId: string, id: string, byAdmin = false): Promise<void> {
    const folder = await this.assertFolderOwned(id, ownerId);
    const now = new Date();
    const scheduledAt = new Date(now.getTime() + SOFT_DELETE_GRACE_DAYS * 24 * 3600 * 1000);

    // 事务内原子执行：软删子文件夹 + 软删内含文件 + 释放统一命名空间名称
    //
    // 子树收集必须在事务内：事务外收集后并发新建/移入的子目录不会被软删，
    // 留下「活跃子目录挂在已删父目录下」的脏数据。
    let folderIds: string[] = [id];
    await this.folderRepo.manager.transaction(async (manager) => {
      folderIds = await this.collectSubtreeIdsInManager(manager, id);
      await manager.update(
        Folder,
        { id: In(folderIds), isDeleted: false },
        { isDeleted: true, deleteRequestedAt: now, deleteScheduledAt: scheduledAt },
      );
      await manager.update(
        File,
        { folderId: In(folderIds), isDeleted: false },
        { isDeleted: true, deleteRequestedAt: now, deleteScheduledAt: scheduledAt, deletedByAdmin: byAdmin },
      );

      // v1.2.6：释放子树内所有文件夹与文件的名称占用（幂等）
      const affectedFileIds = (
        await manager.getRepository(File).find({
          where: { folderId: In(folderIds), deleteRequestedAt: now },
          select: { id: true },
        })
      ).map((f) => f.id);
      await this.namespace.releaseMany(manager, [
        ...folderIds.map((id) => ({ entityType: 'folder' as const, entityId: id })),
        ...affectedFileIds.map((id) => ({ entityType: 'file' as const, entityId: id })),
      ]);
    });

    await this.audit.logAwait({
      action: (byAdmin ? 'folder_delete_by_admin' : 'folder_delete') as AuditAction,
      userId: ownerId,
      resourceType: 'folder',
      resourceId: id,
      metadata: {
        name: folder.name,
        affectedFolders: folderIds.length,
        affectedFiles: await this.fileRepo.count({
          where: { folderId: In(folderIds), deleteRequestedAt: now },
        }),
        scheduledAt,
        byAdmin,
      },
    });
  }

  async restoreFolder(ownerId: string, id: string): Promise<void> {
    const folder = await this.folderRepo.findOne({
      where: { id, ownerId, isDeleted: true },
    });
    if (!folder) {
      throw new NotFoundException('文件夹不存在或未被删除');
    }

    // 祖先链校验先于过期校验：只有「父级仍在回收站」这类可操作的情况才需要
    // 用户先处理父级；已过期的目录无论祖先状态如何都不可恢复。
    //
    // G6-05：恢复前校验祖先链。若存在被删（软删）的祖先，直接恢复会形成
    // 「父级仍被删、子级已恢复」的幻影根，破坏树结构一致性。此时拒绝恢复，
    // 提示先恢复顶层祖先；由上层递归逐级恢复保证整条链完整。
    let ancestor = folder.parentId ? await this.folderRepo.findOne({ where: { id: folder.parentId } }) : null;
    while (ancestor) {
      if (ancestor.isDeleted) {
        throw new BadRequestException('该文件夹的上级目录仍处于回收站中，请先恢复上级目录');
      }
      if (!ancestor.parentId) break;
      ancestor = await this.folderRepo.findOne({ where: { id: ancestor.parentId } });
    }

    // 过期校验：超过 deleteScheduledAt 表示其内含文件已被定时任务物理删除，
    // 此时恢复只会得到空壳目录。明确拒绝比给出一个「恢复了但里面什么都没有」的假象更好。
    if (folder.deleteScheduledAt && new Date() >= folder.deleteScheduledAt) {
      throw new BadRequestException('该文件夹已超过可恢复期限，无法恢复');
    }

    // 还原子树中所有 folder——但只恢复与本文件夹同批删除的，
    // 避免恢复在文件夹删除之前已独立删除的子文件夹。

    // 以本批次的计划删除时间作为同批标记（softDeleteFolder 对整批写入同一 deleteScheduledAt），
    // 比精确 deleteRequestedAt 更稳定；deleteScheduledAt 为空时回退到 deleteRequestedAt。
    //
    // 两个时间戳都可能为空（升级前遗留的软删数据）：此时必须用 IsNull()，
    // 直接传 `{ deleteRequestedAt: null }` 在 TypeORM 里是「忽略该条件」而不是
    // 「IS NULL」，会让 update 命中整个 owner 的所有软删除行，或反过来一行都命不中。
    const batchScheduledAt = folder.deleteScheduledAt;
    const batchRequestedAt = folder.deleteRequestedAt;
    const batchCriteria: Record<string, unknown> = batchScheduledAt
      ? { deleteScheduledAt: batchScheduledAt }
      : batchRequestedAt
        ? { deleteRequestedAt: batchRequestedAt }
        : { deleteScheduledAt: IsNull() };

    // 事务内原子还原子文件夹与内含文件，并重新占用统一命名空间名称；
    // 与其他活跃名称（文件或文件夹）冲突时整体回滚并给出明确提示。
    //
    // 子树收集同样移入事务：事务外收集时并发新建/移入的子目录不在集合内，
    // 恢复后它仍处于删除态却挂在活跃父目录下。
    try {
      await this.folderRepo.manager.transaction(async (manager) => {
        const folderIds = await this.collectSubtreeIdsInManager(manager, id);
        await manager.update(
          Folder,
          { id: In(folderIds), ...batchCriteria } as any,
          { isDeleted: false, deleteRequestedAt: null, deleteScheduledAt: null },
        );
        await manager.update(
          File,
          { folderId: In(folderIds), ...batchCriteria } as any,
          { isDeleted: false, deleteRequestedAt: null, deleteScheduledAt: null, deletedByAdmin: false },
        );

        // v1.2.6：收集本批实际还原的实体并重新占用名称行。
        // N3：走完整 acquire 而非仅 reactivateMany——升级前已软删的实体没有名称行，
        // UPDATE 命中 0 行且静默成功，恢复后会出现重名（唯一约束失效）。
        // acquire 对有名称行的实体原位重激活，对无名称行的实体补建并与活跃名称冲突校验。
        const restoredFolders = await manager.getRepository(Folder).find({
          where: { id: In(folderIds), isDeleted: false, deleteRequestedAt: IsNull() },
          select: { id: true, ownerId: true, parentId: true, name: true },
        });
        for (const f of restoredFolders) {
          await this.namespace.acquire(manager, {
            ownerId: f.ownerId,
            folderId: f.parentId,
            name: f.name,
            entityType: 'folder',
            entityId: f.id,
          });
        }
        const restoredFiles = await manager.getRepository(File).find({
          where: { folderId: In(folderIds), isDeleted: false, deleteRequestedAt: IsNull() },
          select: { id: true, uploaderId: true, folderId: true, originalName: true },
        });
        for (const f of restoredFiles) {
          await this.namespace.acquire(manager, {
            ownerId: f.uploaderId,
            folderId: f.folderId,
            name: f.originalName,
            entityType: 'file',
            entityId: f.id,
          });
        }
      });
    } catch (error: unknown) {
      // DirectoryNamespaceService.acquire 已把数据库唯一约束转成 ConflictException，
      // 外层再判 isDatabaseUniqueViolation 永远不成立（不可达）。这里改判 ConflictException，
      // 并保留原始 409 语义与更具体的恢复提示。
      if (error instanceof ConflictException) {
        throw new ConflictException('恢复失败：目标位置已存在同名文件或文件夹，请先处理重名后重试');
      }
      throw error;
    }

    this.audit.log({
      action: 'folder_restore' as AuditAction,
      userId: ownerId,
      resourceType: 'folder',
      resourceId: id,
    });
  }

  // ---------- 文件移动 ----------

  async moveFile(ownerId: string, fileId: string, dto: MoveFileDto): Promise<File> {
    const { saved, previous } = await this.fileRepo.manager.transaction(async (manager) => {
      const repo = manager.getRepository(File);
      const file = await repo.findOne({
        where: { id: fileId, uploaderId: ownerId, isDeleted: false },
        ...databasePessimisticWriteLock(),
      });
      if (!file) throw new NotFoundException('文件不存在');
      // 目标目录校验必须在事务内并与文件行锁一并完成，避免校验后目录被并发软删。
      if (dto.folderId) {
        await this.assertFolderOwnedInManager(manager, dto.folderId, ownerId);
      }
      const previous = file.folderId;
      file.folderId = dto.folderId ?? null;
      await repo.update(fileId, { folderId: file.folderId });
      await this.namespace.acquire(manager, {
        ownerId,
        folderId: dto.folderId ?? null,
        name: file.originalName,
        entityType: 'file',
        entityId: fileId,
      });
      return { saved: file, previous };
    });
    this.audit.log({
      action: 'file_move' as AuditAction,
      userId: ownerId,
      resourceType: 'file',
      resourceId: fileId,
      metadata: { from: previous, to: dto.folderId ?? null },
    });
    return saved;
  }

  // ---------- 文件重命名 ----------

  /**
   * 重命名文件显示名（originalName）。
   * 仅更新展示用名称，不改动底层存储的 filename / Telegram 引用。
   */
  async renameFile(ownerId: string, fileId: string, dto: RenameFileDto): Promise<File> {
    // 与文件夹同一套保留名/设备名拦截：文件显示名会进入 Content-Disposition 与下载落盘，
    // `..` / `CON.txt` 等属于路径穿越语义或在 Windows 上不可用（保留限制以兼容下载落盘/导出）。
    this.assertFolderNameAllowed(dto.newOriginalName);
    const { saved, previous } = await this.fileRepo.manager.transaction(async (manager) => {
      const repo = manager.getRepository(File);
      const file = await repo.findOne({
        where: { id: fileId, uploaderId: ownerId, isDeleted: false },
        ...databasePessimisticWriteLock(),
      });
      if (!file) throw new NotFoundException('文件不存在');
      const previous = file.originalName;
      file.originalName = dto.newOriginalName;
      await repo.update(fileId, { originalName: file.originalName });
      await this.namespace.acquire(manager, {
        ownerId,
        folderId: file.folderId ?? null,
        name: dto.newOriginalName,
        entityType: 'file',
        entityId: fileId,
      });
      return { saved: file, previous };
    });
    this.audit.log({
      action: 'file_rename' as AuditAction,
      userId: ownerId,
      resourceType: 'file',
      resourceId: fileId,
      metadata: { from: previous, to: dto.newOriginalName },
    });
    return saved;
  }

  // ---------- 文件复制 ----------

  /**
   * 复制文件（生成独立副本）。
   *
   * 副本复用源文件的存储引用（Telegram 字段或非 TG 的存储账号与对象引用），
   * 以及 thumbnailPath / mimeType / size / filename，不重新上传字节，属于轻量级
   * 引用复制。副本是独立的 File 记录，可单独重命名、移动、删除。
   * originalName 追加 " - 副本" 后缀；若已存在同名副本则累加计数。
   */
  async copyFile(ownerId: string, fileId: string, dto: CopyFileDto): Promise<File> {
    const source = await this.fileRepo.findOne({
      where: { id: fileId, uploaderId: ownerId, isDeleted: false },
    });
    if (!source) {
      throw new NotFoundException('文件不存在');
    }
    // G6-07：只允许复制 status === 'ready' 的文件。
    // processing/error 文件的 telegramFileId 尚未就绪或已失效，副本会指向无效引用，
    // 复制后无法下载。统一在复制前校验，未就绪文件抛 409。
    if (source.status !== 'ready') {
      throw new ConflictException('仅就绪状态的文件可以复制，请等待处理完成或稍后重试');
    }

    const copyName = await this.buildCopyName(source.originalName, ownerId, dto.folderId ?? null);
    const copy = this.fileRepo.create({
      filename: source.filename,
      originalName: copyName,
      mimeType: source.mimeType,
      size: source.size,
      telegramFileId: source.telegramFileId,
      telegramFilePath: source.telegramFilePath,
      telegramSourceAccountId: source.telegramSourceAccountId,
      telegramFileUniqueId: source.telegramFileUniqueId,
      telegramChatId: source.telegramChatId,
      telegramMessageId: source.telegramMessageId,
      storageBackend: source.storageBackend,
      storageAccountId: source.storageAccountId,
      storageObjectRef: source.storageObjectRef,
      thumbnailPath: source.thumbnailPath,
      folderId: dto.folderId ?? null,
      accessType: source.accessType,
      // G2-18：副本完整继承源文件的保护条件（密码/访问次数/有效期），
      // 避免副本"只继承 accessType 不继承约束"而裸奔（保护条件被绕过）。
      password: source.password,
      maxAccessCount: source.maxAccessCount,
      expiresIn: source.expiresIn,
      expiresStartAt: source.expiresStartAt,
      uploaderId: ownerId,
      status: 'ready',
    });
    // v1.2.6：副本记录与名称占用同事务（副本名已按跨表命名空间探测，并发时由唯一索引兜底）
    const saved = await this.fileRepo.manager.transaction(async (manager) => {
      // 目标目录在事务内重新校验，避免校验后目录被并发软删。
      if (dto.folderId) {
        await this.assertFolderOwnedInManager(manager, dto.folderId, ownerId);
      }
      const current = await manager.getRepository(File).findOne({
        where: { id: source.id, uploaderId: ownerId, isDeleted: false },
        ...databasePessimisticWriteLock(),
      });
      if (!current || current.status !== 'ready' || current.uploadVersion !== source.uploadVersion) {
        throw new ConflictException('源文件已变化，请重试复制');
      }
      const created = await manager.getRepository(File).save(copy);
      // 新逻辑文件沿用每个 Bot 自己的 file_id，保留已有副本的负载均衡/故障切换能力。
      const copies = manager.getRepository(TelegramFileCopy);
      const ready = await copies.find({ where: { ownerType: 'file', ownerId: source.id, status: 'ready' } });
      if (ready.length) {
        await copies.insert(ready.map((row) => ({
          ownerType: 'file' as const, ownerId: created.id, accountId: row.accountId,
          telegramFileId: row.telegramFileId, chatId: row.chatId, messageId: row.messageId,
          fileSize: row.fileSize, source: row.source, status: 'ready' as const,
        })));
      }
      await this.namespace.acquire(manager, {
        ownerId,
        folderId: dto.folderId ?? null,
        name: copyName,
        entityType: 'file',
        entityId: created.id,
      });
      return created;
    });
    this.audit.log({
      action: 'file_copy' as AuditAction,
      userId: ownerId,
      resourceType: 'file',
      resourceId: saved.id,
      metadata: { sourceId: fileId, to: dto.folderId ?? null },
    });
    return saved;
  }

  /**
   * 生成不与目标目录内现有文件或文件夹（大小写不敏感）重名的副本名称。
   * 形如 "photo.png - 副本"、"photo.png - 副本 2"……
   * v1.2.6：改查统一命名空间（directory_names），跨文件/文件夹判定。
   */
  private async buildCopyName(originalName: string, ownerId: string, folderId: string | null): Promise<string> {
    const base = `${originalName} - 副本`;
    let candidate = base;
    let counter = 1;
    // 逐个探测重名（副本操作低频，O(k) 查询可接受；k 为同名副本数量）
    for (;;) {
      const taken = await this.namespace.isNameTaken(ownerId, folderId, candidate);
      if (!taken) return candidate;
      counter += 1;
      candidate = `${base} ${counter}`;
    }
  }

  // ---------- 内部工具 ----------

  /**
   * 拒绝特殊保留名称：
   * - '.' / '..' 一律拒绝（防路径穿越，用户明确要求）；
   * - Windows 保留设备名 CON/PRN/AUX/NUL/COM1-9/LPT1-9（不区分大小写、忽略扩展名，
   *   如 con.txt 也拒绝），避免下载/打包时在 Windows 上产生不可用文件。
   * 字符集层面的非法字符（`< > " '` `: * ? |` `/ \` 与控制字符）由 DTO 层 @Matches
   * 拦截（服务层内调兼容绕过管道的使用方）。
   */
  private assertFolderNameAllowed(name: string): void {
    if (name === '.' || name === '..' || RESERVED_DEVICE_NAME_PATTERN.test(name)) {
      throw new BadRequestException('名称不允许使用保留名称');
    }
  }

  /**
   * G6-06：将"同层重名"数据库唯一约束冲突转换为 409 ConflictException，
   * 与服务层 pre-check 的语义保持一致。该索引是并发场景下的最终防线。
   */
  private throwConflictIfUniqueViolation(error: unknown, message: string): void {
    if (isDatabaseUniqueViolation(error)) {
      throw new ConflictException(message);
    }
  }

  /**
   * 校验 folder 存在、未删除、且属于当前用户。
   * 返回 folder 实体供后续使用。
   */
  private async assertFolderOwned(folderId: string, ownerId: string): Promise<Folder> {
    const folder = await this.folderRepo.findOne({
      where: { id: folderId, ownerId, isDeleted: false },
    });
    if (!folder) {
      throw new NotFoundException('文件夹不存在或无权访问');
    }
    return folder;
  }

  /** 事务内版本：校验目标目录存在、未删除且归属当前用户。 */
  private async assertFolderOwnedInManager(
    manager: import('typeorm').EntityManager,
    folderId: string,
    ownerId: string,
  ): Promise<Folder> {
    const folder = await manager.getRepository(Folder).findOne({
      where: { id: folderId, ownerId, isDeleted: false },
    });
    if (!folder) {
      throw new NotFoundException('文件夹不存在或无权访问');
    }
    return folder;
  }

  /**
   * 收集以 rootId 为根的整棵子树 id（含自身），沿 parentId 递归 CTE 实现，
   * 不依赖闭包表（folder_closure 行可能缺失，历史配置错误）。
   * 结果含自身，供级联软删 / 恢复复用。
   */
  /**
   * 事务内版本：沿 parentId 递归收集子树。
   *
   * 必须在事务内执行：事务外收集后，并发新建/移入的子目录不会出现在 id 集合里，
   * 于是「活跃子目录挂在已删父目录下」——前端看不到它，却仍占用命名空间。
   */
  private async collectSubtreeIdsInManager(
    manager: import('typeorm').EntityManager,
    rootId: string,
  ): Promise<string[]> {
    const rows = await databaseRawQuery(manager,
      `WITH RECURSIVE subtree AS (
         SELECT id FROM folders WHERE id = $1
         UNION ALL
         SELECT f.id FROM folders f
         JOIN subtree s ON f."parentId" = s.id
       )
       SELECT id FROM subtree`,
      [rootId],
    );
    return rows.map((r: { id: string }) => r.id);
  }

  /**
   * 事务内版本：判断 candidateId 是否是 ancestorId 的后代（沿 parentId 上溯）。
   * 在 moveFolder 事务内使用，复用事务连接以保证与 FOR UPDATE 锁一致性视图。
   */
  private async isDescendantOfInManager(
    manager: import('typeorm').EntityManager,
    candidateId: string,
    ancestorId: string,
  ): Promise<boolean> {
    const seen = new Set<string>();
    let currentId: string | null = candidateId;
    while (currentId) {
      if (currentId === ancestorId) return true;
      if (seen.has(currentId)) return false;
      seen.add(currentId);
      const rows: Array<{ parentId: string | null }> = await databaseRawQuery(manager,
        `SELECT "parentId" FROM folders WHERE id = $1`,
        [currentId],
      );
      currentId = rows[0]?.parentId ?? null;
    }
    return false;
  }

  /**
   * 事务内版本：返回文件夹深度（根目录直接子级为 0）。
   * 沿 parentId 上溯计步，不依赖闭包表；与下载路径语义一致。
   */
  private async getFolderDepthInManager(
    manager: import('typeorm').EntityManager,
    folderId: string,
  ): Promise<number> {
    const seen = new Set<string>();
    let depth = 0;
    let currentId: string | null = folderId;
    while (currentId) {
      if (seen.has(currentId)) return depth; // 成环防御
      seen.add(currentId);
      const rows: Array<{ parentId: string | null }> = await databaseRawQuery(manager,
        `SELECT "parentId" FROM folders WHERE id = $1`,
        [currentId],
      );
      const parentId = rows[0]?.parentId ?? null;
      if (!parentId) break;
      depth += 1;
      currentId = parentId;
    }
    return depth;
  }

  /**
   * 事务内版本：返回以 folderId 为根的子树高度（自身为 0 层）。
   * 沿 parentId 向下递归 CTE 计算最大深度，不依赖闭包表。
   */
  private async getSubtreeHeightInManager(
    manager: import('typeorm').EntityManager,
    folderId: string,
  ): Promise<number> {
    const rows: Array<{ h: number }> = await databaseRawQuery(manager,
      `WITH RECURSIVE subtree AS (
         SELECT id, 0 AS depth FROM folders WHERE id = $1
         UNION ALL
         SELECT f.id, s.depth + 1 FROM folders f
         JOIN subtree s ON f."parentId" = s.id
       )
       SELECT ${databaseCast('COALESCE(MAX(depth), 0)', 'int')} AS h FROM subtree`,
      [folderId],
    );
    return rows[0]?.h ?? 0;
  }

  /**
   * 返回文件夹深度（根目录直接子级为 0）。
   * G6-08：改为沿 parentId 链上溯计步，不再依赖闭包表（folder_closure 行可能缺失，
   * 历史配置错误导致闭包行缺失时深度被错误地归零，绕过 MAX_FOLDER_DEPTH）。
   * 表名从实体元数据获取，避免硬编码。与 getFolderDepthInManager 语义一致。
   */
  private async getFolderDepth(folderId: string): Promise<number> {
    // 表名优先从实体元数据取（G6-08）；极端情况下（元数据未就绪）回退 'folders'，
    // 避免硬编码造成表名不一致的同时保持对单元测试 mock 的健壮性。
    const tableName = this.folderRepo.metadata?.tableName ?? 'folders';
    const seen = new Set<string>();
    let depth = 0;
    let currentId: string | null = folderId;
    while (currentId) {
      if (seen.has(currentId)) break; // 成环防御
      seen.add(currentId);
      const rows: Array<{ parentId: string | null }> = await databaseRawQuery(this.folderRepo.manager,
        `SELECT "parentId" FROM ${tableName} WHERE id = $1`,
        [currentId],
      );
      const parentId = rows[0]?.parentId ?? null;
      if (!parentId) break;
      depth += 1;
      currentId = parentId;
    }
    return depth;
  }

  /**
   * 把扁平 folder 数组构建成树（内存 O(n)）。
   * TypeORM TreeRepository.findTrees 也支持，但它按 root 节点过滤，
   * 这里我们直接拿全部 folder 自己构建，避免多次查询。
   */
  private buildTreeFromFlat(folders: Folder[]): Folder[] {
    const map = new Map<string, Folder>();
    const roots: Folder[] = [];
    // 第一遍：clone 并清空 children，构建 id->node 映射
    for (const f of folders) {
      map.set(f.id, { ...f, children: [] });
    }
    // 第二遍：连接 parent->child
    for (const f of folders) {
      const node = map.get(f.id)!;
      if (f.parentId && map.has(f.parentId)) {
        map.get(f.parentId)!.children!.push(node);
      } else {
        roots.push(node);
      }
    }
    return roots;
  }

  /**
   * 物理清理到期的软删文件夹与统一命名空间名称行。
   *
   * **只删「空」目录**。`folders.parentId` 是 `ON DELETE CASCADE`、`files.folderId`
   * 是 `ON DELETE SET NULL`，因此数据库层删一个父目录会连带删掉它下面**所有**子目录
   * （含未到期、甚至未删除的），并把其中未到期的文件静默移到根目录。
   * 这意味着清扫必须自己保证「该目录下没有任何其他行」：
   * - 任何子目录（无论是否到期）存在 → 跳过，交给子目录各自到期后先删；
   * - 任何文件（无论是否到期）仍挂在该目录 → 跳过，否则会把它变成根目录孤儿。
   *
   * 判定与删除在同一事务内完成（行锁 + 事务内复查），避免检查后被并发新建/移入。
   */
  async sweepDeletedFolders(now: Date): Promise<number> {
    const repo = this.folderRepo;
    const batchSize = 100;
    const pageSize = batchSize * 10;
    // B-21：此前单轮只取 1000 条且无游标续扫，批量删除 >1000 个目录后
    // 物理清理要等下一次小时级调度，积压时延迟线性放大。
    // 游标按 id 前进（被跳过的非空目录不会挡住后续页），并设轮次护栏避免无限占用调度。
    const MAX_ROUNDS = 20;
    let deleted = 0;
    let cursor: string | null = null;

    for (let round = 0; round < MAX_ROUNDS; round++) {
      const query = repo.createQueryBuilder('folder')
        .where('folder.isDeleted = true')
        .andWhere('folder.deleteScheduledAt IS NOT NULL')
        .andWhere('folder.deleteScheduledAt <= :now', { now })
        .orderBy('folder.id', 'ASC')
        .take(pageSize);
      if (cursor) query.andWhere('folder.id > :cursor', { cursor });
      const pending = await query.getMany();
      if (pending.length === 0) break;
      cursor = pending[pending.length - 1].id;

      // 计算深度：沿 parentId 上溯，只用本批数据 + 逐条查询兜底
      const depthOf = async (folder: Folder): Promise<number> => {
        let depth = 0;
        let parentId = folder.parentId;
        const guard = new Set<string>();
        while (parentId && depth < 64 && !guard.has(parentId)) {
          guard.add(parentId);
          const parent = await repo.findOne({ where: { id: parentId }, select: { id: true, parentId: true } });
          if (!parent) break;
          parentId = parent.parentId;
          depth++;
        }
        return depth;
      };

      const ranked: Array<{ folder: Folder; depth: number }> = [];
      for (const folder of pending) ranked.push({ folder, depth: await depthOf(folder) });
      ranked.sort((a, b) => b.depth - a.depth);

      for (const { folder } of ranked) {
        const folderId = folder.id;
        try {
          const removed = await repo.manager.transaction(async (manager) => {
            const folders = manager.getRepository(Folder);
            const locked = await folders.findOne({
              where: { id: folderId },
              ...databasePessimisticWriteLock(),
            });
            if (!locked || !locked.isDeleted || !locked.deleteScheduledAt) return false;
            if (locked.deleteScheduledAt > now) return false;

            // 子目录：不论是否到期、是否已删除，只要还有就直接跳过。
            // 数据库的 CASCADE 会连带删除它们，包括尚未到期的。
            const childFolders = await folders.count({ where: { parentId: folderId } });
            if (childFolders > 0) return false;

            // 文件：files.folderId 是 SET NULL，删目录会把未到期文件静默移到根目录。
            const childFiles = await manager.getRepository(File).count({ where: { folderId } });
            if (childFiles > 0) return false;

            await this.namespace.remove(manager, { entityType: 'folder', entityId: folderId });
            await folders.remove(locked);
            return true;
          });
          if (!removed) continue;
          deleted++;
          await this.audit.logAwait({
            action: 'folder_delete',
            userId: folder.ownerId,
            resourceType: 'folder',
            resourceId: folderId,
            metadata: { name: folder.name, source: 'scheduled_sweep', scheduledAt: folder.deleteScheduledAt?.toISOString() },
          }).catch(() => undefined);
          this.logger.log(`已永久删除文件夹数据库记录: ${folder.name} (${folderId})`);
        } catch (error: unknown) {
          this.logger.warn(
            `清除文件夹记录失败，保留记录待下次重试: ${folder.name} (${folderId}), 错误: ${(error as Error).message}`,
          );
        }
      }

      if (pending.length < pageSize) break;
    }
    return deleted;
  }
}
