import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { hashPassword, comparePassword } from '../common/utils/bcrypt-pool';
import { File, FileAccessType } from '../common/entities/file.entity';
import { ShareLink, ShareTargetType, ShareLinkStatus } from '../common/entities/share-link.entity';
import { User } from '../common/entities/user.entity';
import { BannedIP } from '../common/entities/banned-ip.entity';
import { ConfigCacheService } from '../common/services/config-cache.service';
import { RateLimitService } from '../common/services/rate-limit.service';
import { AuditService } from '../common/services/audit.service';
import { BCRYPT_ROUNDS } from '../common/constants/bcrypt';
import { assertFileWritable } from '../common/utils/file-permissions';

/**
 * 文件访问策略与密码/IP 封禁服务（M6 拆分：从 FileService 抽出，约 270 行）。
 *
 * 职责边界（访问语义域）：
 * - 访问策略变更：公开/私有、访问次数上限、访问密码、有效期；
 * - 访问校验：密码比对、次数与时效的原子扣减；
 * - 防爆破：密码错误计数、IP 封禁与升级策略。
 *
 * 不负责：上传、删除、下载流、缩略图、分享链接生成（仍由 FileService 负责）。
 *
 * 与 FileService 的耦合约定：`updateAccessCount` 的次数上限由调用方（FileService）
 * 传入——该值来自配置热更新（FILE_ACCESS_COUNT_MAX），保持单一来源，本服务不自行读取。
 */
@Injectable()
export class FileAccessControlService {
  /** 第 5 次封禁升级为 6 小时 */
  private readonly BAN_6H = 6 * 3600 * 1000;
  /** 1 小时内被封禁 5 次触发升级 */
  private readonly BAN_COUNT_LIMIT = 5;
  /** 封禁次数统计窗口 */
  private readonly BAN_WINDOW = 3600 * 1000;
  /** 密码错误统计窗口 */
  private readonly PWD_WINDOW = 3600 * 1000;

  constructor(
    @InjectRepository(File)
    private readonly fileRepository: Repository<File>,
    @InjectRepository(BannedIP)
    private readonly bannedIPRepository: Repository<BannedIP>,
    private readonly auditService: AuditService,
    private readonly configCacheService: ConfigCacheService,
    private readonly rateLimitService: RateLimitService,
  ) {}

  // ---------- 访问策略变更 ----------

  /**
   * A-01：ShareLink 是访问约束的唯一权威，File 上的 5 个 @deprecated 约束列
   * 降级为兼容镜像（本轮不删列，删列留到下一个 major）。
   *
   * 此前两侧都是活写入权威：File 侧扣次与 ShareLink 侧扣次各算各的，
   * 任一侧改约束都可能被另一侧静默绕过或误拦；`createDownloadLink('permanent')`
   * 甚至必须显式清空 File 侧约束才能让公开链接可用——重复已是承重结构。
   *
   * 收敛口径：所有 setter 写入 File 镜像后同步到 legacy ShareLink；
   * 所有执行点（扣次/时效/密码）只读 ShareLink。
   */
  private legacyShareRepo() {
    return this.fileRepository.manager.getRepository(ShareLink);
  }

  /**
   * 取得（必要时一次性迁移创建）该文件的 legacy ShareLink（token = 文件 ID）。
   * 仅在文件确实带约束时调用，避免为无约束文件凭空物化分享行。
   */
  private async ensureLegacyShare(file: File): Promise<ShareLink> {
    const repo = this.legacyShareRepo();
    // token 的唯一索引**覆盖软删行**（@Index({ unique: true }) 无 where 条件）。
    // 文件转私有会软删该 legacy 行（见 updateAccessType 的纵深防御），token 仍被占用；
    // 若这里只查 isDeleted=false，就会误判「不存在」→ INSERT 撞唯一键 → 回查仍查不到 → 404。
    // 因此按 token 查全量：软删行同样是本文件约束的权威载体，直接复用。
    // **刻意不复活 isDeleted**：那会重新打开 /s/<fileId> 公开入口，抵消转私有的防御。
    const existing = await repo.findOne({ where: { token: file.id } });
    if (existing) return existing;

    const created = repo.create({
      token: file.id,
      // 私有文件绝不能凭空获得公开入口：token = 文件 ID，一旦 isDeleted 默认 false，
      // 任何人 GET /api/s/<fileId> 即可零凭据拿到私有文件（分享入口只看 link，不看 accessType）。
      // 该行此后只作为配额/时效的权威载体，公开入口保持关闭。
      isDeleted: file.accessType === FileAccessType.PRIVATE,
      targetType: ShareTargetType.FILE,
      targetId: file.id,
      creatorId: file.uploaderId,
      password: file.password ?? null,
      maxAccessCount: file.maxAccessCount ?? -1,
      currentAccessCount: file.currentAccessCount ?? 0,
      expiresIn: file.expiresIn ?? null,
      expiresStartAt: file.expiresStartAt ?? null,
      status: ShareLinkStatus.ACTIVE,
    });
    try {
      return await repo.save(created);
    } catch {
      // 并发创建撞唯一约束：另一个请求已建好，直接取回（同样不限 isDeleted）
      const raced = await repo.findOne({ where: { token: file.id } });
      if (!raced) throw new NotFoundException('文件访问约束初始化失败');
      return raced;
    }
  }

  /**
   * 把文件转为公开，并**在权威侧**（legacy ShareLink）与镜像侧（File）同时清空
   * 全部访问约束：密码、访问次数、有效期。
   *
   * `createDownloadLink('permanent')` 的承诺是「任何人可访问」。历史实现只更新 File 表，
   * 而密码/次数/时效的执行点（`assertShareUsable`、`enforceAccessConstraints`）只读
   * ShareLink —— 于是曾设过约束的文件生成的永久链接仍会索要密码或报「次数已用尽」。
   *
   * 判定条件必须两侧取并集：只看 File 会漏掉「File 已被清空、legacy 行仍带约束」的
   * 历史脏数据，那种状态下连写回都会被跳过，缺陷自我维持。
   *
   * 返回值用于审计（是否真的清过约束），不决定是否写库。
   */
  async makePublicWithClearedConstraints(
    id: string,
    user: User,
  ): Promise<{ clearedConstraints: boolean }> {
    const file = await this.fileRepository.findOne({ where: { id, isDeleted: false } });
    if (!file) {
      throw new NotFoundException('文件不存在');
    }
    assertFileWritable(file, user);

    // token 唯一索引覆盖软删行：转私有会软删该行，约束仍在其中，必须按 token 查全量
    const legacy = await this.legacyShareRepo().findOne({ where: { token: id } });
    const fileHasConstraints = !!file.password
      || (file.maxAccessCount ?? -1) > 0
      || (file.expiresIn !== null && file.expiresIn !== undefined);
    const legacyHasConstraints = Boolean(legacy) && (
      !!legacy!.password
      || (legacy!.maxAccessCount ?? -1) > 0
      || (legacy!.expiresIn !== null && legacy!.expiresIn !== undefined)
    );
    const legacyNeedsRestore = Boolean(legacy)
      && (legacy!.isDeleted || legacy!.status !== ShareLinkStatus.ACTIVE);
    if (
      file.accessType === FileAccessType.PUBLIC
      && !fileHasConstraints
      && !legacyHasConstraints
      && !legacyNeedsRestore
    ) {
      return { clearedConstraints: false };
    }

    // 同一事务：File 镜像与 ShareLink 权威必须一起翻转，否则会留下
    // 「文件已公开但分享仍要密码」的中间态。
    await this.fileRepository.manager.transaction(async (manager) => {
      await manager.getRepository(File).update(id, {
        accessType: FileAccessType.PUBLIC,
        password: null,
        maxAccessCount: -1,
        currentAccessCount: 0,
        expiresIn: null,
        expiresStartAt: null,
      });

      if (!legacy) return;
      // 只恢复既有行，不在此凭空物化：无约束的公开文件首次访问时由
      // ensureLegacyPublicShare 懒创建，避免每次生成链接都写一行。
      await manager.getRepository(ShareLink).update({ id: legacy.id }, {
        password: null,
        maxAccessCount: -1,
        currentAccessCount: 0,
        expiresIn: null,
        expiresStartAt: null,
        status: ShareLinkStatus.ACTIVE,
        isDeleted: false,
      });
    });

    return { clearedConstraints: fileHasConstraints || legacyHasConstraints };
  }

  /**
   * 公开直链/公开媒体入口的约束判定。
   *
   * 这两个入口历史上只读 File 镜像（`file.password` / `maxAccessCount` / `expiresIn`），
   * 而权威侧是 legacy ShareLink —— 一旦用户经 `PATCH /shares/:id` 给该文件的 legacy 行
   * 设了密码或次数，`/s/<id>` 会要求密码、而公开媒体直链仍可零凭据访问。
   *
   * 这里统一按权威侧判定：无约束直接放行（不为无约束文件物化分享行），
   * 有约束则一律拒绝直链——公开直链本就不该承载密码/次数/时效语义。
   */
  async rejectIfConstrainedForDirectAccess(file: File): Promise<void> {
    const share = await this.legacyShareRepo().findOne({ where: { token: file.id } });
    // 与 enforceAccessConstraints 同口径：>0 才算次数限制；作品镜像可能滞后于权威侧
    const hasConstraints = !!share && (
      !!share.password
      || (share.maxAccessCount ?? -1) > 0
      || (share.expiresIn !== null && share.expiresIn !== undefined)
    );
    if (!hasConstraints) return;
    if (share!.password) {
      throw new ForbiddenException('受密码保护的文件不能使用公开直链');
    }
    throw new ForbiddenException('受访问次数或有效期限制的文件不能使用公开直链');
  }

  /** 把约束变更同步到权威侧；legacy 行不存在时按当前 File 镜像一次性创建 */
  private async mirrorConstraints(id: string, patch: Partial<ShareLink>): Promise<void> {
    const file = await this.fileRepository.findOne({ where: { id, isDeleted: false } });
    if (!file) return;
    const share = await this.ensureLegacyShare(file);
    await this.legacyShareRepo().update({ id: share.id }, patch);
  }

  async updateAccessType(id: string, accessType: FileAccessType, user: User): Promise<void> {
    const file = await this.fileRepository.findOne({
      where: { id, isDeleted: false },
    });

    if (!file) {
      throw new NotFoundException('文件不存在');
    }

    assertFileWritable(file, user);

    // 访问类型变更与「遗留型公开分享」撤销必须在同一事务内完成：
    // 历史缺陷是先更新文件再撤销分享，撤销失败（varchar=uuid 解析错误）会留下
    // 「文件已 private 但 legacy 直链仍可访问」的中间状态。
    let revokedLegacyShares = 0;
    await this.fileRepository.manager.transaction(async (manager) => {
      await manager.getRepository(File).update(id, { accessType });

      if (accessType === FileAccessType.PRIVATE) {
        // 纵深防御：文件转私有后，软删「遗留型」公开分享链接，
        // 防止攻击者用已知文件 ID 通过 /api/s/<fileId>/download/<fileId> 继续下载已转私有的文件。
        // 显式创建的随机 token 分享不受影响。
        //
        // 注意：legacy token 就是文件 ID 本身（36 字符 UUID 字符串）。
        // 禁止写 "token" = "targetId" —— token 是 varchar(64)、targetId 是 uuid，
        // PostgreSQL 解析期即报 operator does not exist: character varying = uuid。
        // 改为将已知文件 ID 作为参数与 token（varchar）比较，类型安全且跨库一致。
        const revokeResult = await manager
          .getRepository(ShareLink)
          .createQueryBuilder()
          .update(ShareLink)
          .set({ isDeleted: true })
          .where('"targetType" = :targetType', { targetType: ShareTargetType.FILE })
          .andWhere('"targetId" = :id', { id })
          .andWhere('"token" = :legacyToken', { legacyToken: id })
          .andWhere('"isDeleted" = false')
          .execute();
        revokedLegacyShares = revokeResult.affected ?? 0;
      }
    });

    // 审计日志：文件访问类型变更
    this.auditService.log({
      action: 'file_access_change',
      userId: user.id,
      resourceType: 'file',
      resourceId: id,
      metadata: { accessType, ...(revokedLegacyShares > 0 ? { revokedLegacyShares } : {}) },
    });
  }

  /**
   * 变更访问次数上限。
   * @param maxLimit 由宿主注入的热更新上限（FILE_ACCESS_COUNT_MAX）；<= 0 表示不限制
   */
  async updateAccessCount(
    id: string,
    maxAccessCount: number,
    user: User,
    maxLimit: number,
  ): Promise<void> {
    const file = await this.fileRepository.findOne({
      where: { id, isDeleted: false },
    });

    if (!file) {
      throw new NotFoundException('文件不存在');
    }

    assertFileWritable(file, user);

    if (maxLimit > 0 && (maxAccessCount < 1 || maxAccessCount > maxLimit)) {
      throw new BadRequestException(`访问次数必须为 1 到 ${maxLimit} 之间`);
    }

    await this.fileRepository.update(id, { maxAccessCount });
    await this.mirrorConstraints(id, { maxAccessCount });

    // 审计日志：访问次数限制变更
    this.auditService.log({
      action: 'file_access_change',
      userId: user.id,
      resourceType: 'file',
      resourceId: id,
      metadata: { maxAccessCount },
    });
  }

  async setPassword(id: string, password: string, user: User): Promise<void> {
    const file = await this.fileRepository.findOne({
      where: { id, isDeleted: false },
    });

    if (!file) {
      throw new NotFoundException('文件不存在');
    }

    assertFileWritable(file, user);

    const hashedPassword = password ? await hashPassword(password, BCRYPT_ROUNDS) : null;
    await this.fileRepository.update(id, { password: hashedPassword });
    await this.mirrorConstraints(id, { password: hashedPassword });

    // 审计日志：文件密码设置/移除
    this.auditService.log({
      action: password ? 'file_password_set' : 'file_password_remove',
      userId: user.id,
      resourceType: 'file',
      resourceId: id,
    });
  }

  async updateExpires(id: string, expiresIn: number | null, user: User): Promise<void> {
    const file = await this.fileRepository.findOne({
      where: { id, isDeleted: false },
    });

    if (!file) {
      throw new NotFoundException('文件不存在');
    }

    assertFileWritable(file, user);

    const expiresStartAt = expiresIn !== null ? new Date() : null;
    await this.fileRepository.update(id, { expiresIn, expiresStartAt });
    await this.mirrorConstraints(id, { expiresIn, expiresStartAt });

    // 审计日志：文件有效期设置
    this.auditService.log({
      action: 'file_expiry_set',
      userId: user.id,
      resourceType: 'file',
      resourceId: id,
      metadata: { expiresIn },
    });
  }

  // ---------- 访问校验 ----------

  async verifyPassword(id: string, password: string): Promise<boolean> {
    const file = await this.fileRepository.findOne({
      where: { id, isDeleted: false },
    });

    if (!file || !file.password) {
      return true;
    }

    return comparePassword(password, file.password);
  }

  /**
   * 检查文件访问约束并递增计数器，返回是否允许访问。
   *
   * A-01：约束一律以 legacy ShareLink 为权威。无约束的文件直接放行，
   * 不为其物化分享行；带约束的文件先一次性迁移 File 镜像到 ShareLink，
   * 再在 ShareLink 上做原子扣次，杜绝两侧各算各的导致的绕过或误拦。
   */
  async checkAndIncrementAccess(id: string): Promise<{ allowed: boolean; reason?: string }> {
    const file = await this.fileRepository.findOne({ where: { id, isDeleted: false } });
    if (!file) return { allowed: false, reason: '文件不存在' };
    return this.enforceAccessConstraints(file);
  }

  /**
   * 配额与时效的**执行**口径：只读 ShareLink（A-01）。
   *
   * 与统计计数分离：`File.currentAccessCount` 保留为统计镜像（不限次文件也要计数，
   * 供管理端分析用），但**不再参与任何上限判定**。调用方在通过本方法后自行递增镜像。
   * 这样既关闭了「两侧各算各的」的绕过/误拦，又不必为每个无约束文件物化分享行。
   */
  async enforceAccessConstraints(file: File): Promise<{ allowed: boolean; reason?: string }> {
    const hasConstraints = (file.maxAccessCount ?? -1) > 0
      || (file.expiresIn !== null && file.expiresIn !== undefined)
      || !!file.password;
    if (!hasConstraints) return { allowed: true };

    const share = await this.ensureLegacyShare(file);

    // 时效限制（用设置时间 expiresStartAt 计算过期）
    if (share.expiresIn !== null && share.expiresIn !== undefined && share.expiresStartAt) {
      const expiresAt = new Date(share.expiresStartAt.getTime() + share.expiresIn * 3600 * 1000);
      if (new Date() > expiresAt) {
        return { allowed: false, reason: '文件分享已过期' };
      }
    }

    // 访问次数（原子 UPDATE，防止并发超发）
    if ((share.maxAccessCount ?? -1) > 0) {
      const result = await this.legacyShareRepo()
        .createQueryBuilder()
        .update(ShareLink)
        .set({ currentAccessCount: () => '"currentAccessCount" + 1' })
        .where('id = :id', { id: share.id })
        .andWhere('"currentAccessCount" < "maxAccessCount"')
        // 刻意不加 isDeleted=false：转私有会把 legacy 行软删（公开入口防御），
        // 但该行仍是本文件配额的权威载体。若在此过滤软删，私有文件经授权路径下载
        // 会恒判「次数已用尽」。公开入口的关闭由分享侧的 isDeleted 判定负责，不靠这里。
        .execute();

      if (result.affected === 0) {
        return { allowed: false, reason: '文件访问次数已用尽' };
      }
    }

    return { allowed: true };
  }

  /** 统计镜像递增：不限次文件也计数，仅供分析，不参与上限判定（A-01） */
  async bumpAccessStats(id: string): Promise<void> {
    await this.fileRepository
      .createQueryBuilder()
      .update(File)
      .set({ currentAccessCount: () => '"currentAccessCount" + 1' })
      .where('id = :id', { id })
      .andWhere('"isDeleted" = false')
      .execute();
  }

  async hasPassword(id: string): Promise<boolean> {
    const file = await this.fileRepository.findOne({
      where: { id, isDeleted: false },
      select: { password: true },
    });
    return !!(file && file.password);
  }

  async isPrivateFile(id: string): Promise<boolean> {
    const file = await this.fileRepository.findOne({
      where: { id, isDeleted: false },
      select: { accessType: true },
    });
    return !!(file && file.accessType === FileAccessType.PRIVATE);
  }

  // ---------- 防爆破：密码错误计数与 IP 封禁 ----------

  /** 从安全配置动态读取密码错误限流阈值（热更新） */
  private async getPwdErrorLimit(): Promise<number> { return Number(await this.configCacheService.get('sec_pwd_error_limit', '5')) || 5; }
  private async getPwdBanDuration(): Promise<number> { return (Number(await this.configCacheService.get('sec_pwd_ban_duration', '5')) || 5) * 60 * 1000; }

  async isIPBanned(ip: string): Promise<{ banned: boolean; message?: string }> {
    const now = new Date();
    const ban = await this.bannedIPRepository
      .createQueryBuilder('bannedIP')
      .where('bannedIP.ip = :ip', { ip })
      .andWhere('bannedIP.unbannedAt IS NULL')
      .andWhere(
        '(bannedIP.isPermanent = true OR (bannedIP.isPermanent = false AND bannedIP.expiresAt > :now))',
        { now },
      )
      .getOne();

    if (ban) {
      const remaining = ban.isPermanent
        ? '永久'
        : Math.ceil((ban.expiresAt!.getTime() - now.getTime()) / 60000) + '分钟';
      return {
        banned: true,
        message: `该IP因多次密码错误已被封禁，剩余 ${remaining}`,
      };
    }
    return { banned: false };
  }

  /**
   * 记录失败的密码尝试
   * 每5次错误 → 封禁1小时
   * 1小时内被封禁5次 → 升级为封禁6小时
   */
  async recordFailedPasswordAttempt(ip: string): Promise<void> {
    const pwdLimitKey = `pwd:${ip}`;
    const banLimitKey = `ban:${ip}`;
    const pwdErrorLimit = await this.getPwdErrorLimit();
    const pwdBanDuration = await this.getPwdBanDuration();

    // 密码错误计数（仅计数，不锁定——达到阈值后才触发封禁）
    const pwdResult = await this.rateLimitService.incrementCounter(
      pwdLimitKey, 'password_error', pwdErrorLimit, this.PWD_WINDOW,
    );

    // 未达到阈值，仅记录
    if (!pwdResult.thresholdReached) {
      return;
    }

    // 达到阈值，原子递增 1 小时内封禁触发次数
    const banResult = await this.rateLimitService.incrementCounter(
      banLimitKey, 'ban_count', this.BAN_COUNT_LIMIT, this.BAN_WINDOW,
    );

    const now = Date.now();
    const currentBanCount = banResult.count;

    // T3-5: 使用 UPSERT 原子化封禁记录的创建/更新，消除 findOne→save 的 TOCTOU 窗口
    if (currentBanCount >= this.BAN_COUNT_LIMIT) {
      // 连续封禁 → 升级为6小时
      const expiresAt = new Date(now + this.BAN_6H);
      const reason = `密码错误${pwdErrorLimit}次，1小时内第${currentBanCount}次触发封禁，升级为6小时`;
      await this.bannedIPRepository.upsert(
        { ip, reason, isPermanent: false, expiresAt, unbannedAt: null } as BannedIP,
        ['ip'],
      );
      await this.rateLimitService.reset(banLimitKey);
    } else {
      // 首次封禁 → 动态时长
      const expiresAt = new Date(now + pwdBanDuration);
      const reason = `密码错误${pwdErrorLimit}次，1小时内第${currentBanCount}次触发封禁`;
      await this.bannedIPRepository.upsert(
        { ip, reason, isPermanent: false, expiresAt, unbannedAt: null } as BannedIP,
        ['ip'],
      );
    }

    // 重置错误计数器
    await this.rateLimitService.reset(pwdLimitKey);
  }
}
