import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { File } from '../common/entities/file.entity';
import { Folder } from '../common/entities/folder.entity';
import { FileAccessLog } from '../common/entities/file-access-log.entity';
import { User } from '../common/entities/user.entity';
import { AuditService } from '../common/services/audit.service';
import { DirectoryNamespaceService } from '../common/services/directory-namespace.service';
import { FileCacheService } from './file-cache.service';
import { ThumbnailService } from './thumbnail.service';
import { FolderService } from '../folder/folder.service';
import { FileObjectCleanupService } from './file-object-cleanup.service';
import { PeriodicTaskRegistry } from '../jobs/periodic-task.registry';
import { assertFileWritable } from '../common/utils/file-permissions';
import { hasAdminPrivileges } from '../common/auth-context';
import { FILE_DELETE_GRACE_MS, FILE_DELETE_COOLDOWN_MS, FILE_FORCE_DELETE_WAIT_MS, MS_PER_SECOND } from '../common/constants/durations';
import { databasePessimisticWriteLock } from '../database/database-types';

/**
 * A-04：回收站域（软删 / 恢复 / 永久删除 / 到期清扫）。
 * 与上传、回源、缓存取流彼此独立，只依赖仓库、命名空间、缓存与缩略图清理。
 *
 * A-09：到期清扫改由 PeriodicTaskRegistry 驱动（原 @Cron 每小时），
 * 周期不变但获得重入保护与停摆告警——清扫静默失效会让回收站无界增长。
 */
@Injectable()
export class FileRecycleService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(FileRecycleService.name);
  private stopSweep: (() => void) | null = null;

  constructor(
    @InjectRepository(File)
    private fileRepository: Repository<File>,
    @InjectRepository(Folder)
    private folderRepository: Repository<Folder>,
    private auditService: AuditService,
    private namespaceService: DirectoryNamespaceService,
    private fileCacheService: FileCacheService,
    private thumbnailService: ThumbnailService,
    private folderService: FolderService,
    private objectCleanup: FileObjectCleanupService,
    private readonly periodic: PeriodicTaskRegistry,
  ) {}

  onModuleInit(): void {
    this.stopSweep = this.periodic.register('file-recycle-sweep', 60 * 60 * 1000, () => this.sweepPendingDeletions());
  }

  onApplicationShutdown(): void {
    this.stopSweep?.();
    this.stopSweep = null;
  }

  /**
   * 请求删除文件（延迟删除机制）：
   * 1. 前端立即标记文件为"删除中"并停止访问
   * 2. 后端将文件标记为已删除，进入 7 天等待期
   * 3. 等待期内可调用 restoreDelete() 恢复
   * 4. 请求后 10 分钟内不可重复请求删除（冷却窗口）
   * 5. 7 天后定时任务执行永久删除
   */
  async delete(id: string, user: User): Promise<{ status: string; scheduledAt?: Date }> {
    // 先查找文件（无论是否已删除）
    const file = await this.fileRepository.findOne({
      where: { id },
    });

    if (!file) {
      throw new NotFoundException('文件不存在');
    }

    assertFileWritable(file, user);

    const now = new Date();

    // 文件已被管理员删除 → 普通用户/API Key 不可操作
    if (file.isDeleted && file.deletedByAdmin) {
      if (!hasAdminPrivileges(user)) {
        throw new ForbiddenException('该文件由管理员删除，请联系管理员处理');
      }
      // 管理员可以直接强制删除
      await this.forceDelete(id, user);
      return { status: 'permanently_deleted' };
    }

    // 文件已处于待删除状态（自主删除）
    if (file.isDeleted) {
      return {
        status: 'already_deleted',
        scheduledAt: file.deleteScheduledAt || undefined,
      };
    }

    // 检查冷却窗口：10 分钟内不可重复请求
    if (file.deleteCooldownUntil && now < file.deleteCooldownUntil) {
      const remainingSeconds = Math.ceil((file.deleteCooldownUntil.getTime() - now.getTime()) / 1000);
      throw new BadRequestException(`删除请求过于频繁，请 ${remainingSeconds} 秒后再试`);
    }

    // 标记删除状态（用户自主删除，非管理员操作）
    const deleteRequestedAt = now;
    const deleteScheduledAt = new Date(now.getTime() + FILE_DELETE_GRACE_MS);
    const deleteCooldownUntil = new Date(now.getTime() + FILE_DELETE_COOLDOWN_MS);
    // v1.2.6：软删除与统一命名空间名称释放同事务（进入回收站即释放名称）
    //
    // 写回用**条件 update** 而不是 save(file)：file 是事务外读到的快照，
    // 若在此期间异步上传刚提交了新引用（storageBackend/fileId 等），
    // 整实体 save 会用旧字段把它覆盖掉。条件 `isDeleted=false` 同时保证幂等。
    const changed = await this.fileRepository.manager.transaction(async (manager) => {
      const result = await manager.getRepository(File).update(
        { id, isDeleted: false },
        {
          isDeleted: true,
          deletedByAdmin: false,
          deleteRequestedAt,
          deleteScheduledAt,
          deleteCooldownUntil,
        },
      );
      if (!result.affected) return false;
      await this.namespaceService.release(manager, { entityType: 'file', entityId: id });
      return true;
    });
    if (!changed) {
      // 并发删除已经先行完成：返回当前状态而不是伪装成功
      const current = await this.fileRepository.findOne({ where: { id } });
      return { status: 'already_deleted', scheduledAt: current?.deleteScheduledAt || undefined };
    }

    // 审计日志：文件请求删除
    this.auditService.log({
      action: 'file_delete_request',
      userId: user.id,
      resourceType: 'file',
      resourceId: id,
      metadata: { filename: file.originalName, scheduledAt: deleteScheduledAt.toISOString() },
    });

    return { status: 'pending', scheduledAt: deleteScheduledAt };
  }

  /**
   * 恢复已请求删除的文件（在 7 天等待期内）
   */
  async restoreDelete(id: string, user: User): Promise<void> {
    const file = await this.fileRepository.findOne({
      where: { id, isDeleted: true },
    });

    if (!file) {
      throw new NotFoundException('文件不存在或未被标记为删除');
    }

    if (!file.deleteRequestedAt) {
      throw new BadRequestException('该文件未处于待删除状态');
    }

    // 管理员删除的文件，普通用户/API Key 不可恢复
    if (file.deletedByAdmin && !hasAdminPrivileges(user)) {
      throw new ForbiddenException('该文件由管理员删除，普通用户不可恢复。请联系管理员处理');
    }

    assertFileWritable(file, user);

    const now = new Date();
    // 如果已过 scheduledAt，文件已被永久删除
    if (file.deleteScheduledAt && now >= file.deleteScheduledAt) {
      throw new BadRequestException('删除等待期已过，文件已永久删除');
    }

    // 祖先链校验：父目录仍在回收站时直接恢复文件会得到「活跃文件挂在已删目录下」，
    // 目录树里看不到它却仍占用命名空间。与 folder.service.ts 的恢复前校验保持一致。
    if (file.folderId) {
      let ancestorId: string | null = file.folderId;
      // 深度护栏：正常树深度受文件夹服务限制，这里只防脏数据造成的环
      for (let depth = 0; ancestorId && depth < 64; depth++) {
        const ancestor: Folder | null = await this.folderRepository.findOne({ where: { id: ancestorId } });
        if (!ancestor) break;
        if (ancestor.isDeleted) {
          throw new BadRequestException('该文件所在的目录仍处于回收站中，请先恢复上级目录');
        }
        ancestorId = ancestor.parentId ?? null;
      }
    }

    // G2-08：恢复与清扫（sweepPendingDeletions）存在竞态 —— 清扫可能在 restore 的
    // save 前删除行，导致 save 退化为 INSERT（重新插入一条幽灵记录）。
    // 改为事务内锁定行 + 条件 UPDATE：仅在记录仍存在且仍为待删除态时更新，
    // affected=0 表示清扫已删除该行，此时抛出"已永久删除"，绝不再 INSERT。
    try {
      await this.fileRepository.manager.transaction(async (manager) => {
        const locked = await manager.getRepository(File).findOne({
          where: { id, isDeleted: true },
          ...databasePessimisticWriteLock(),
        });
        if (!locked) {
          throw new BadRequestException('删除等待期已过，文件已永久删除');
        }
        const updated = await manager.getRepository(File)
          .createQueryBuilder()
          .update()
          .set({
            isDeleted: false,
            deletedByAdmin: false,
            deleteRequestedAt: null,
            deleteScheduledAt: null,
            deleteCooldownUntil: null,
          })
          .where('id = :id', { id })
          .andWhere('isDeleted = true')
          .execute();
        if (!updated.affected) {
          throw new BadRequestException('删除等待期已过，文件已永久删除');
        }
        // v1.2.6：恢复时重新占用统一命名空间名称；与现存文件/文件夹重名即失败回滚。
        // N3：必须走完整 acquire——升级前已软删的实体没有名称行，仅 reactivateMany
        // 的 UPDATE 命中 0 行且静默成功，恢复后会出现重名（唯一约束失效）。
        await this.namespaceService.acquire(manager, {
          ownerId: file.uploaderId,
          folderId: file.folderId,
          name: file.originalName,
          entityType: 'file',
          entityId: id,
        });
      });
    } catch (error: unknown) {
      // namespaceService.acquire 内部已把唯一约束转成 ConflictException，
      // 外层判原始数据库错误码永远不成立（不可达）。
      if (error instanceof ConflictException) {
        throw new ConflictException('恢复失败：当前目录已存在同名文件或文件夹，请先处理重名');
      }
      throw error;
    }

    // 审计日志：文件恢复
    this.auditService.log({
      action: 'file_restore',
      userId: user.id,
      resourceType: 'file',
      resourceId: id,
      metadata: { filename: file.originalName },
    });
  }

  /**
   * 强制永久删除本站文件记录，不等待 7 天冷静期。
   *
   * 冷静期规则（v1.2.6）：
   * - 普通用户/API Key：仅可强删自己的、已软删除的文件，且距删除请求（deleteRequestedAt）
   *   已满 FILE_FORCE_DELETE_WAIT_MS（1 分钟）。未软删、管理员删除的文件、等待未满均拒绝。
   * - 管理员：沿用两阶段删除语义（先标记删除、再次调用立即强删），不受 1 分钟等待限制。
   *
   * 不调用 Telegram deleteMessage：当前仅保存 file_id，且引用副本可能共享远端对象。
   */
  async forceDelete(id: string, user: User): Promise<void> {
    const isAdmin = hasAdminPrivileges(user);
    const file = await this.fileRepository.manager.transaction(async (manager) => {
      const repo = manager.getRepository(File);
      const file = await repo.findOne({ where: { id }, ...databasePessimisticWriteLock() });
      if (!file) throw new NotFoundException('文件不存在');
      assertFileWritable(file, user);
      if (isAdmin) {
        // 管理员强删要求文件已进入待删除状态（两阶段删除第二步）
        if (!file.isDeleted) {
          throw new BadRequestException('文件未处于待删除状态，请先执行删除操作');
        }
      } else {
        // 普通用户/API Key：必须已软删且非管理员删除，并等待冷静期满 1 分钟
        if (!file.isDeleted) {
          throw new BadRequestException('请先将文件移入回收站，再执行强制删除');
        }
        if (file.deletedByAdmin) {
          throw new ForbiddenException('该文件由管理员删除，请联系管理员处理');
        }
        if (file.deleteRequestedAt) {
          const elapsedMs = Date.now() - file.deleteRequestedAt.getTime();
          if (elapsedMs < FILE_FORCE_DELETE_WAIT_MS) {
            const remainingSeconds = Math.ceil((FILE_FORCE_DELETE_WAIT_MS - elapsedMs) / 1000);
            throw new BadRequestException(
              `强制删除需等待 ${FILE_FORCE_DELETE_WAIT_MS / MS_PER_SECOND} 秒，请 ${remainingSeconds} 秒后再试`,
            );
          }
        }
      }

      await manager.getRepository(FileAccessLog).delete({ fileId: id });
      // v1.2.6：物理删除同时移除统一命名空间名称行（软删时已释放，此处幂等清理）
      await this.namespaceService.remove(manager, { entityType: 'file', entityId: id });
      const snapshot = { ...file } as File;
      await repo.remove(file);
      return snapshot;
    });

    // 数据库删除成功后再清理可重建的本地衍生数据。
    // invalidate 必须 await（与 1192 行的覆盖路径一致）：fire-and-forget 会让
    // 在途 build/spool 会话在行已删除后仍写出旧内容，抛出未捕获的 rejection。
    await this.thumbnailService.deleteLocalThumbnail(file);
    await this.fileCacheService.invalidate(id);

    // 非 TG 后端：DB 删除成功后经共享引用检查 best-effort 清理远端对象（TG 维持不删现状）
    void this.objectCleanup.cleanupNonTelegramObject(file);
    void this.objectCleanup.cleanupGDriveCacheObject(file);

    // 审计日志：按实际操作者区分管理员强删与用户自助强删
    await this.auditService.logAwait({
      action: isAdmin ? 'file_delete_by_admin' : 'file_force_delete',
      userId: user.id,
      resourceType: 'file',
      resourceId: id,
      metadata: { filename: file.originalName, forced: true },
    });
  }

  /**
   * 每小时清理具备完整删除时间链且已到期的软删除文件。
   * 必须同时满足 isDeleted=true、deleteRequestedAt 非空、
   * deleteScheduledAt 非空且计划时间已到；异常残缺记录绝不永久删除。
   */
  async sweepPendingDeletions(): Promise<number> {
    const now = new Date();

    const batchSize = 100;
    let deletedCount = 0;
    let lastId: string | null = null;
    let iterations = 0;
    const maxIterations = 10000; // 安全护栏，防止异常数据导致死循环

    // 分页（按 id 游标推进）拉取待删除文件，避免一次性载入全部软删文件导致 OOM
    while (iterations++ < maxIterations) {
      const qb = this.fileRepository
        .createQueryBuilder('file')
        .where('file.isDeleted = true')
        // 永久删除必须具备完整时间链，禁止仅凭 isDeleted/updatedAt 推断。
        .andWhere('file.deleteRequestedAt IS NOT NULL')
        .andWhere('file.deleteScheduledAt IS NOT NULL')
        .andWhere('file.deleteScheduledAt <= :now', { now })
        .orderBy('file.id', 'ASC')
        .take(batchSize);
      if (lastId) {
        qb.andWhere('file.id > :lastId', { lastId });
      }

      const batch = await qb.getMany();
      if (batch.length === 0) break;

      for (const file of batch) {
        // 在 remove() 前保存标识：TypeORM 成功移除后可能清空传入实体的主键。
        const fileId = file.id;
        // 无论成功失败都推进游标：失败的文件留待下次定时任务重试，不阻塞本批后续文件
        lastId = fileId;
        try {
          // 删除前再次确认记录仍处于到期删除状态，避免批次处理期间状态变化后继续误删。
          const stillPending = await this.fileRepository
            .createQueryBuilder('pendingFile')
            .where('pendingFile.id = :fileId', { fileId })
            .andWhere('pendingFile.isDeleted = true')
            .andWhere('pendingFile.deleteRequestedAt IS NOT NULL')
            .andWhere('pendingFile.deleteScheduledAt IS NOT NULL')
            .andWhere('pendingFile.deleteScheduledAt <= :now', { now })
            .getOne();
          if (!stillPending) {
            this.logger.warn(`跳过状态已变化或不再到期的文件: ${file.originalName} (${fileId})`);
            continue;
          }

          // telegramFileId 是 file_id，不是 deleteMessage 所需的 message_id；且引用复制会共享
          // 同一远端对象。永久删除这里只移除本站元数据，不误删 Telegram 远端消息。
          const removed = await this.fileRepository.manager.transaction(async (manager) => {
            const lockedFile = await manager.getRepository(File).findOne({
              where: { id: fileId },
              ...databasePessimisticWriteLock(),
            });
            if (
              !lockedFile ||
              !lockedFile.isDeleted ||
              !lockedFile.deleteRequestedAt ||
              !lockedFile.deleteScheduledAt ||
              lockedFile.deleteScheduledAt > now
            ) {
              return false;
            }
            await manager.getRepository(FileAccessLog).delete({ fileId });
            // v1.2.6：物理删除同时移除统一命名空间名称行（软删时已释放，幂等清理）
            await this.namespaceService.remove(manager, { entityType: 'file', entityId: fileId });
            await manager.getRepository(File).remove(lockedFile);
            return true;
          });
          if (!removed) {
            this.logger.warn(`跳过事务复核后不再到期的文件: ${file.originalName} (${fileId})`);
            continue;
          }
          await this.thumbnailService.deleteLocalThumbnail(file);
          await this.fileCacheService.invalidate(fileId);
          // 非 TG 后端：经共享引用检查 best-effort 清理远端对象（失败只告警，不影响删除结论）
          void this.objectCleanup.cleanupNonTelegramObject(file);
          void this.objectCleanup.cleanupGDriveCacheObject(file);
          deletedCount++;
          await this.auditService.logAwait({
            action: 'file_delete',
            userId: file.uploaderId,
            resourceType: 'file',
            resourceId: fileId,
            metadata: {
              filename: file.originalName,
              source: 'scheduled_sweep',
              requestedAt: file.deleteRequestedAt?.toISOString(),
              scheduledAt: file.deleteScheduledAt?.toISOString(),
              deletedByAdmin: file.deletedByAdmin,
            },
          });
          this.logger.log(`已永久删除文件数据库记录: ${file.originalName} (${fileId})`);
        } catch (error: unknown) {
          const errMsg = error instanceof Error ? error.message : '未知错误';
          this.logger.warn(
            `清除文件数据库记录失败，保留记录待下次重试: ${file.originalName} (${fileId}), 错误: ${errMsg}`,
          );
        }
      }

      if (batch.length < batchSize) break; // 已是最后一批
    }

    // 文件清理完成后回收**文件夹**：此前只有 files 表有清扫任务，
    // 软删目录及其 directory_names 行永远留在库里，7 天后用户还能恢复出一个空壳目录。
    // 顺序：先清文件（上面已完成，子项先于父项消失），再按扫描时间出的深度倒序清目录。
    deletedCount += await this.folderService.sweepDeletedFolders(now);
    return deletedCount;
  }


  // ---------- 访问策略变更（M6 拆分：实现见 FileAccessControlService） ----------

}
