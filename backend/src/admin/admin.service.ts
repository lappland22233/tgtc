import { Injectable, NotFoundException, BadRequestException, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, LessThan, IsNull, In } from 'typeorm';
import { SystemConfig } from '../common/entities/system-config.entity';
import { BannedIP } from '../common/entities/banned-ip.entity';
import { File } from '../common/entities/file.entity';
import { User } from '../common/entities/user.entity';
import { FileAccessLog } from '../common/entities/file-access-log.entity';
import { AccessLog } from '../common/entities/access-log.entity';
import { AuditLog } from '../common/entities/audit-log.entity';
import { FileService } from '../file/file.service';
import { FileCacheService } from '../file/file-cache.service';
import { DOWNLOAD_CONFIG_DEFAULTS, DOWNLOAD_CONFIG_KEYS, DOWNLOAD_CONFIG_RANGES, normalizeBooleanFlag, normalizeDownloadConfigNumber, normalizeUpstreamQueuePolicy, UPSTREAM_QUEUE_POLICIES, type UpstreamQueuePolicy } from '../common/constants/download-config';
import { MailerService } from '../mailer/mailer.service';
import { ConfigCacheService } from '../common/services/config-cache.service';
import { AuditService } from '../common/services/audit.service';
import { encryptPassword } from '../common/utils/crypto.util';
import { FILE_DELETE_GRACE_MS, FILE_DELETE_COOLDOWN_MS } from '../common/constants/durations';
import { databaseCast, databaseCurrentTimestamp, databaseDateBucket, databaseQuery, getDatabaseType } from '../database/database-types';
import { ExportService, ExportOptions } from './export.service';
import { parseTimeRange } from './time-range';
import { SEC_CONFIG_META, SEC_CONFIG_DEFAULTS } from './security-config.defaults';

/** getStats 仪表盘短 TTL 缓存（毫秒）：30 秒。避免每次刷新都对 users/files/access_logs
 *  全表 COUNT，造成慢查询；可接受秒级延迟的仪表盘指标。 */
const STATS_CACHE_TTL_MS = 30 * 1000;

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  /** G7-04：getStats 结果缓存（短 TTL），避免全表 COUNT 慢查询 */
  private statsCache: { expiresAt: number; value: Awaited<ReturnType<AdminService['computeStats']>> } | null = null;

  constructor(
    @InjectRepository(SystemConfig)
    private systemConfigRepository: Repository<SystemConfig>,
    @InjectRepository(BannedIP)
    private bannedIPRepository: Repository<BannedIP>,
    @InjectRepository(File)
    private fileRepository: Repository<File>,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    @InjectRepository(FileAccessLog)
    private accessLogRepository: Repository<FileAccessLog>,
    @InjectRepository(AccessLog)
    private accessLogRepo: Repository<AccessLog>,
    @InjectRepository(AuditLog)
    private auditLogRepo: Repository<AuditLog>,
    private fileService: FileService,
    private configCacheService: ConfigCacheService,
    private auditService: AuditService,
    private exportService: ExportService,
    private mailerService: MailerService,
    // 可选注入：仅用于下载资源运行状态观测；缺失时状态接口降级返回 config
    private fileCacheService?: FileCacheService,
  ) {}

  async getStats(): Promise<{
    totalUsers: number;
    totalFiles: number;
    totalStorage: number;
    bannedUsers: number;
    activeUsers: number;
    totalAccessCount: number;
    monthlyAccess: { month: string; count: number }[];
  }> {
    // G7-04：短 TTL 缓存，避免仪表盘每次刷新都全表 COUNT 造成慢查询
    const now = Date.now();
    if (this.statsCache && this.statsCache.expiresAt > now) {
      return this.statsCache.value;
    }
    const value = await this.computeStats();
    this.statsCache = { expiresAt: now + STATS_CACHE_TTL_MS, value };
    return value;
  }

  private async computeStats(): Promise<{
    totalUsers: number;
    totalFiles: number;
    totalStorage: number;
    bannedUsers: number;
    activeUsers: number;
    totalAccessCount: number;
    monthlyAccess: { month: string; count: number }[];
  }> {
    // D-1: 合并查询为并行执行，减少数据库往返
    const [[userStats], [fileStats], [accessStats], monthlyAccess] = await Promise.all([
      this.userRepository
        .createQueryBuilder('user')
        .select([
          'COUNT(*) as "totalUsers"',
          'SUM(CASE WHEN user.isBanned = true THEN 1 ELSE 0 END) as "bannedUsers"',
        ])
        .getRawMany(),
      this.fileRepository
        .createQueryBuilder('file')
        .select([
          'COUNT(*) as "totalFiles"',
          'COALESCE(SUM(file.size), 0) as "totalStorage"',
        ])
        .where('file.isDeleted = false')
        .getRawMany(),
      this.accessLogRepository
        .createQueryBuilder('log')
        .select('COUNT(*) as "count"')
        .getRawMany(),
      this.getMonthlyAccessStats(),
    ]);

    const totalUsers = Number(userStats?.totalUsers || 0);
    const bannedUsers = Number(userStats?.bannedUsers || 0);

    return {
      totalUsers,
      totalFiles: Number(fileStats?.totalFiles || 0),
      totalStorage: Number(fileStats?.totalStorage || 0),
      bannedUsers,
      activeUsers: totalUsers - bannedUsers,
      totalAccessCount: Number(accessStats?.count || 0),
      monthlyAccess,
    };
  }

  private async getMonthlyAccessStats(): Promise<{ month: string; count: number }[]> {
    const monthExpression = getDatabaseType() === 'sqlite'
      ? "strftime('%Y-%m', log.createdAt)"
      : "TO_CHAR(log.createdAt, 'YYYY-MM')";
    const raw = await this.accessLogRepository
      .createQueryBuilder('log')
      .select(monthExpression, 'month')
      .addSelect('COUNT(*)', 'count')
      .where("log.createdAt >= :since", { since: new Date(Date.now() - 365 * 24 * 3600 * 1000) })
      .groupBy('month')
      .orderBy('month', 'ASC')
      .getRawMany<{ month: string; count: string }>();

    return raw.map((r) => ({ month: r.month, count: Number(r.count) }));
  }

  async getAdminFileStats(userId: string): Promise<{ fileCount: number; totalSize: number; totalAccessCount: number }> {
    const [fileStats] = await this.fileRepository
      .createQueryBuilder('file')
      .select([
        'COUNT(*) as "fileCount"',
        'COALESCE(SUM(file.size), 0) as "totalSize"',
      ])
      .where('file.uploaderId = :userId', { userId })
      .andWhere('file.isDeleted = false')
      .getRawMany();

    const [accessStats] = await this.accessLogRepository
      .createQueryBuilder('log')
      .select('COUNT(*) as "count"')
      .where('log.uploaderId = :userId', { userId })
      .getRawMany();

    return {
      fileCount: Number(fileStats?.fileCount || 0),
      totalSize: Number(fileStats?.totalSize || 0),
      totalAccessCount: Number(accessStats?.count || 0),
    };
  }

  async getConfig(): Promise<SystemConfig[]> {
    const rows = await this.systemConfigRepository.find();
    // G7-03：敏感配置键（SMTP_PASSWORD 等凭据）不回显给任何 ADMIN，返回掩码 `***`，
    // 防止管理端读取密文/明文凭据造成泄漏面。
    return rows.map((row) => {
      if (this.SENSITIVE_KEYS.has(row.key)) {
        return { ...row, value: '***' };
      }
      return row;
    });
  }

  async getConfigByKey(key: string): Promise<string | null> {
    return this.configCacheService.get(key, '');
  }

  /** 审计日志中需脱敏的敏感配置键 */
  private readonly SENSITIVE_KEYS = new Set([
    'SMTP_PASSWORD',
    'TELEGRAM_BOT_TOKEN',
    'JWT_SECRET',
    'COOKIE_SECRET',
    'DB_PASSWORD',
    'TURNSTILE_SECRET_KEY',
  ]);

  /**
   * 通用配置写入的 key 白名单。
   * 仅允许通过通用入口修改此白名单内的普通配置键；安全规则（sec_*）与敏感凭据
   * （SMTP_PASSWORD 等）一律走各自专用端点（updateSecurityConfig / updateSMTPConfig），
   * 防止通过通用入口绕过安全校验或写入明文密码。
   */
  private static readonly GENERIC_CONFIG_KEY_WHITELIST = new Set([
    'MAX_FILE_SIZE',
    'FILE_TYPE_MODE',
    'FILE_TYPE_FILTER',
    'FILE_ACCESS_COUNT_DEFAULT',
    'FILE_ACCESS_COUNT_MAX',
    'FILE_CACHE_MAX_SIZE_GB',
    'FILE_CACHE_MIN_FREE_DISK_GB',
    'FILE_CACHE_TTL_DAYS',
    'FILE_CACHE_NO_CACHE_MODE',
    'REGISTRATION_ENABLED',
    'EMAIL_VERIFICATION_ENABLED',
    'TURNSTILE_ENABLED',
    'TURNSTILE_SITE_KEY',
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_SECURE',
    'SMTP_USER',
    'SMTP_FROM',
    'SITE_TITLE',
  ]);

  /** 必须走专用加密/安全端点、禁止通用写入的键 */
  private static readonly GENERIC_CONFIG_FORBIDDEN_KEYS = new Set([
    'SMTP_PASSWORD',
    'TELEGRAM_BOT_TOKEN',
    'JWT_SECRET',
    'COOKIE_SECRET',
    'DB_PASSWORD',
    'TURNSTILE_SECRET_KEY',
  ]);

  /**
   * 校验通用配置写入的 key 是否被允许。
   * sec_* 安全键、敏感凭据键、以及白名单之外的未知键一律拒绝。
   */
  private assertGenericConfigKeyAllowed(key: string): void {
    if (key.startsWith('sec_')) {
      throw new BadRequestException(`安全配置键 ${key} 必须通过安全配置专用端点更新`);
    }
    if (AdminService.GENERIC_CONFIG_FORBIDDEN_KEYS.has(key)) {
      throw new BadRequestException(`敏感配置键 ${key} 必须通过专用端点更新`);
    }
    if (!AdminService.GENERIC_CONFIG_KEY_WHITELIST.has(key)) {
      throw new BadRequestException(`不允许通过通用配置端点修改未声明的键: ${key}`);
    }
  }

  private validateGenericConfigValue(key: string, value: string): void {
    if (key === 'SITE_TITLE') {
      const title = value.trim();
      if (!title) {
        throw new BadRequestException('网站标题不能为空');
      }
      if (title.length > 200) {
        throw new BadRequestException('网站标题不能超过 200 个字符');
      }
    }
  }

  async updateConfig(user: User, key: string, value: string, description?: string): Promise<void> {
    this.assertGenericConfigKeyAllowed(key);
    this.validateGenericConfigValue(key, value);
    await this.setConfigValue(key, value, description);

    // 审计日志：配置变更（敏感键脱敏）
    const sanitizedValue = this.SENSITIVE_KEYS.has(key)
      ? '***'
      : value.substring(0, 100);

    this.auditService.log({
      action: 'config_change',
      userId: user.id,
      resourceType: 'config',
      resourceId: key,
      metadata: { value: sanitizedValue, description },
    });
  }

  /** 仅写入配置不记录审计（供批量操作内部调用，避免重复记录） */
  private async setConfigValue(key: string, value: string, description?: string): Promise<void> {
    await this.configCacheService.set(key, value, description);
  }

  async updateConfigs(user: User, configs: { key: string; value: string; description?: string }[]): Promise<void> {
    // 逐键执行通用写入白名单校验，防止批量入口绕过安全规则/明文写敏感键
    for (const c of configs) {
      this.assertGenericConfigKeyAllowed(c.key);
      this.validateGenericConfigValue(c.key, c.value);
    }
    await this.configCacheService.setBatch(configs);

    // 审计日志：批量配置变更
    this.auditService.log({
      action: 'config_change',
      userId: user.id,
      resourceType: 'config',
      resourceId: 'batch',
      metadata: { keys: configs.map(c => c.key) },
    });
  }

  async getBannedIPs(): Promise<BannedIP[]> {
    return this.bannedIPRepository.find({
      order: { createdAt: 'DESC' },
    });
  }

  async banIP(user: User, ip: string, reason?: string, permanent = true, expiresAt?: Date): Promise<void> {
    const normalizedExpiry = permanent ? null : expiresAt;
    if (!permanent && (!normalizedExpiry || !Number.isFinite(normalizedExpiry.getTime()) || normalizedExpiry <= new Date())) {
      throw new BadRequestException('临时封禁必须提供晚于当前时间的到期时间');
    }

    // 单条 UPSERT 同时覆盖首次封禁和历史记录重新激活；活跃记录不更新。
    // UUID 在应用侧生成，时间和占位符按驱动转换，SQLite 写锁冲突做有限重试。
    const dbType = getDatabaseType();
    const currentTimestamp = databaseCurrentTimestamp();
    const rows = await databaseQuery<Array<{ id: string }>>(
      this.bannedIPRepository.manager,
      `INSERT INTO banned_ips (id, ip, reason, "isPermanent", "expiresAt", "unbanned_at", "createdAt")
       VALUES ($1, $2, $3, $4, $5, NULL, ${currentTimestamp})
       ON CONFLICT (ip) DO UPDATE SET
         reason = COALESCE(EXCLUDED.reason, banned_ips.reason),
         "isPermanent" = EXCLUDED."isPermanent",
         "expiresAt" = EXCLUDED."expiresAt",
         "unbanned_at" = NULL,
         "createdAt" = ${currentTimestamp}
       WHERE banned_ips."unbanned_at" IS NOT NULL
       RETURNING id`,
      [randomUUID(), ip, reason ?? null, permanent, normalizedExpiry ?? null],
      dbType,
    );
    if (!rows || rows.length === 0) {
      throw new BadRequestException('该IP已被封禁');
    }

    await this.auditService.logAwait({
      action: 'ip_ban',
      userId: user.id,
      resourceType: 'ip',
      resourceId: ip,
      metadata: { reason, permanent, expiresAt: normalizedExpiry?.toISOString() ?? null },
    });
  }

  async unbanIP(user: User, ip: string): Promise<void> {
    const bannedIP = await this.bannedIPRepository
      .createQueryBuilder('b')
      .where('b.ip = :ip', { ip })
      .andWhere('b.unbannedAt IS NULL')
      .getOne();

    if (!bannedIP) {
      throw new NotFoundException('该IP未被封禁');
    }

    await this.bannedIPRepository.update(bannedIP.id, { unbannedAt: new Date() });

    this.auditService.log({
      action: 'ip_unban',
      userId: user.id,
      resourceType: 'ip',
      resourceId: ip,
    });
  }

  async cleanupExpiredBans(): Promise<void> {
    await this.bannedIPRepository.update(
      { isPermanent: false, expiresAt: LessThan(new Date()), unbannedAt: IsNull() },
      { unbannedAt: new Date() },
    );
  }

  async getAllFiles(page = 1, limit = 20, keyword?: string, userId?: string, sortBy?: string, sortOrder?: string, cursor?: string): Promise<{ files: File[]; total: number; nextCursor?: string | null }> {
    return this.fileService.findAll(page, limit, userId, keyword, true, sortBy, sortOrder, cursor);
  }

  /**
   * 管理员删除用户文件（双重确认机制）：
   * - 第一次请求：标记文件进入 7 天冷静期（deletedByAdmin=true，普通用户不可恢复）
   * - 第二次请求：永久强制删除（从 Telegram + 数据库移除，无视冷静期）
   * 管理员不受 10 分钟冷却窗口限制，可立即请求第二次确认删除
   */
  async deleteFile(user: User, id: string): Promise<{ message: string }> {
    const file = await this.fileRepository.findOne({ where: { id } });

    if (!file) {
      throw new NotFoundException('文件不存在');
    }

    const now = new Date();

    // 第二步：文件已标记删除 → 永久强制删除
    if (file.isDeleted && file.deletedByAdmin) {
      await this.fileService.forceDelete(id, user);
      return { message: '文件已永久删除' };
    }

    // 第一步：标记为已删除（管理员无视冷却窗口，直接覆盖）
    file.isDeleted = true;
    file.deletedByAdmin = true;
    file.deleteRequestedAt = now;
    file.deleteScheduledAt = new Date(now.getTime() + FILE_DELETE_GRACE_MS);
    file.deleteCooldownUntil = new Date(now.getTime() + FILE_DELETE_COOLDOWN_MS);
    await this.fileRepository.save(file);

    // 审计日志：管理员标记删除
    await this.auditService.logAwait({
      action: 'file_delete_by_admin',
      userId: user.id,
      resourceType: 'file',
      resourceId: id,
      metadata: {
        filename: file.originalName,
        scheduledAt: file.deleteScheduledAt.toISOString(),
      },
    });

    return { message: `文件已标记为待删除（7 天后永久删除），再次请求将立即强制删除` };
  }

  async batchDeleteFiles(user: User, ids: string[]): Promise<void> {
    // 先查询存在的、未删除的文件
    const existingFiles = await this.fileRepository.find({
      where: { id: In(ids), isDeleted: false },
      select: { id: true, originalName: true },
    });

    if (existingFiles.length === 0) {
      throw new NotFoundException('未找到可删除的文件');
    }

    const now = new Date();
    const scheduledAt = new Date(now.getTime() + FILE_DELETE_GRACE_MS);
    const cooldownUntil = new Date(now.getTime() + FILE_DELETE_COOLDOWN_MS);

    const existingIds = existingFiles.map(f => f.id);
    await this.fileRepository.update(existingIds, {
      isDeleted: true,
      deletedByAdmin: true,
      deleteRequestedAt: now,
      deleteScheduledAt: scheduledAt,
      deleteCooldownUntil: cooldownUntil,
    });

    // 审计日志：批量删除文件，记录实际删除数量
    await this.auditService.logAwait({
      action: 'batch_delete_files_by_admin',
      userId: user.id,
      resourceType: 'file',
      metadata: {
        count: existingIds.length,
        requestedCount: ids.length,
        ids: existingIds,
        files: existingFiles.map(f => f.originalName),
        scheduledAt: scheduledAt.toISOString(),
      },
    });
  }

  async getAuthConfig(): Promise<{
    registrationEnabled: boolean;
    emailVerificationEnabled: boolean;
    turnstileEnabled: boolean;
    siteKey: string;
    secretKey: string;
    hostnames: string;
  }> {
    const [registrationEnabled, emailVerificationEnabled, turnstileEnabled, siteKey, secretKey, hostnames] = await Promise.all([
      this.getConfigByKey('REGISTRATION_ENABLED'),
      this.getConfigByKey('EMAIL_VERIFICATION_ENABLED'),
      this.getConfigByKey('TURNSTILE_ENABLED'),
      this.getConfigByKey('TURNSTILE_SITE_KEY'),
      this.getConfigByKey('TURNSTILE_SECRET_KEY'),
      this.getConfigByKey('TURNSTILE_HOSTNAMES'),
    ]);

    return {
      registrationEnabled: registrationEnabled === 'true',
      emailVerificationEnabled: emailVerificationEnabled === 'true',
      turnstileEnabled: turnstileEnabled === 'true',
      siteKey: siteKey || '',
      // 管理端只接收掩码；密钥从不回显明文，留空提交时由服务端保留原密文。
      secretKey: secretKey ? '***' : '',
      hostnames: hostnames || '',
    };
  }

  async updateAuthConfig(user: User, config: {
    registrationEnabled?: boolean;
    emailVerificationEnabled?: boolean;
    turnstileEnabled?: boolean;
    siteKey?: string;
    secretKey?: string;
    hostnames?: string;
  }): Promise<void> {
    const current = await Promise.all([
      this.getConfigByKey('TURNSTILE_SITE_KEY'),
      this.getConfigByKey('TURNSTILE_SECRET_KEY'),
      this.getConfigByKey('TURNSTILE_HOSTNAMES'),
    ]);
    const enabled = config.turnstileEnabled ?? (await this.getConfigByKey('TURNSTILE_ENABLED')) === 'true';
    const siteKey = (config.siteKey ?? current[0] ?? '').trim();
    const hostnames = (config.hostnames ?? current[2] ?? '').split(',').map((v) => v.trim().toLowerCase()).filter(Boolean);
    const secretKey = config.secretKey?.trim();
    const hasSecret = secretKey && secretKey !== '***' ? true : Boolean(current[1]);
    if (enabled && (!siteKey || !hasSecret || hostnames.length === 0)) {
      throw new BadRequestException('开启 Turnstile 时必须完整配置 Site Key、Secret Key 和可信 Hostname');
    }
    const entries = [
      { key: 'REGISTRATION_ENABLED', value: String(config.registrationEnabled ?? (await this.getConfigByKey('REGISTRATION_ENABLED'))), description: '是否允许新用户注册' },
      { key: 'EMAIL_VERIFICATION_ENABLED', value: String(config.emailVerificationEnabled ?? (await this.getConfigByKey('EMAIL_VERIFICATION_ENABLED'))), description: '是否开启邮箱验证码' },
      { key: 'TURNSTILE_ENABLED', value: String(enabled), description: '是否开启 Cloudflare Turnstile' },
      { key: 'TURNSTILE_SITE_KEY', value: siteKey, description: 'Cloudflare Turnstile Site Key' },
      { key: 'TURNSTILE_HOSTNAMES', value: hostnames.join(','), description: 'Cloudflare Turnstile 可信 Hostname 列表' },
      ...(secretKey && secretKey !== '***' ? [{ key: 'TURNSTILE_SECRET_KEY', value: encryptPassword(secretKey), description: 'Cloudflare Turnstile Secret Key（已加密）' }] : []),
    ];
    await this.configCacheService.setBatch(entries);

    this.auditService.log({
      action: 'auth_config_change',
      userId: user.id,
      resourceType: 'config',
      resourceId: 'auth',
      metadata: {
        ...config,
        secretKey: config.secretKey ? '***' : undefined,
        hostnames: hostnames.join(','),
      },
    });
  }

  async getSMTPConfig(): Promise<{
    host: string;
    port: number;
    secure: boolean;
    user: string;
    from: string;
  }> {
    const [host, port, secure, user, from] = await Promise.all([
      this.getConfigByKey('SMTP_HOST'),
      this.getConfigByKey('SMTP_PORT'),
      this.getConfigByKey('SMTP_SECURE'),
      this.getConfigByKey('SMTP_USER'),
      this.getConfigByKey('SMTP_FROM'),
    ]);

    return {
      host: host || '',
      port: parseInt(port || '587'),
      secure: secure === 'true',
      user: user || '',
      from: from || '',
    };
  }

  async updateSMTPConfig(user: User, config: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    password?: string;
    from: string;
  }): Promise<void> {
    // 密码留空/未传时保留数据库中已有密文（GET 接口不回显密码，前端二次保存不会重输）
    let passwordValue: string;
    if (config.password) {
      passwordValue = encryptPassword(config.password);
    } else {
      passwordValue = await this.configCacheService.get('SMTP_PASSWORD', '');
    }

    await this.configCacheService.setBatch([
      { key: 'SMTP_HOST', value: config.host, description: 'SMTP服务器地址' },
      { key: 'SMTP_PORT', value: config.port.toString(), description: 'SMTP服务器端口' },
      { key: 'SMTP_SECURE', value: config.secure.toString(), description: '是否使用SSL' },
      { key: 'SMTP_USER', value: config.user, description: 'SMTP用户名' },
      { key: 'SMTP_PASSWORD', value: passwordValue, description: 'SMTP密码（已加密）' },
      { key: 'SMTP_FROM', value: config.from, description: '发件人邮箱' },
    ]);

    // 审计日志：SMTP 配置变更
    this.auditService.log({
      action: 'smtp_config_change',
      userId: user.id,
      resourceType: 'config',
      resourceId: 'smtp',
    });
  }

  /** 发送 SMTP 测试邮件，使用当前生效配置（含刚保存未重启的 DB 配置） */
  async sendTestSMTPMail(user: User, recipient: string): Promise<void> {
    await this.mailerService.sendTestEmail(recipient);

    // 审计日志：SMTP 测试发送
    this.auditService.log({
      action: 'smtp_test_mail',
      userId: user.id,
      resourceType: 'config',
      resourceId: 'smtp',
      metadata: { recipient },
    });
  }

  async getUploadConfig(): Promise<{
    maxFileSize: number;
    fileTypeMode: string;
    fileTypeFilter: string;
    accessCountDefault: number;
    accessCountMax: number;
  }> {
    const [maxFileSize, fileTypeMode, fileTypeFilter, accessCountDefault, accessCountMax] = await Promise.all([
      this.getConfigByKey('MAX_FILE_SIZE'),
      this.getConfigByKey('FILE_TYPE_MODE'),
      this.getConfigByKey('FILE_TYPE_FILTER'),
      this.getConfigByKey('FILE_ACCESS_COUNT_DEFAULT'),
      this.getConfigByKey('FILE_ACCESS_COUNT_MAX'),
    ]);

    return {
      maxFileSize: parseInt(maxFileSize || '20971520'),
      fileTypeMode: fileTypeMode || 'blacklist',
      fileTypeFilter: fileTypeFilter || '',
      accessCountDefault: parseInt(accessCountDefault || '-1'),
      accessCountMax: parseInt(accessCountMax || '-1'),
    };
  }

  async updateUploadConfig(user: User, config: {
    maxFileSize?: number;
    fileTypeMode?: string;
    fileTypeFilter?: string;
    accessCountDefault?: number;
    accessCountMax?: number;
  }): Promise<void> {
    if (config.maxFileSize !== undefined) {
      await this.setConfigValue('MAX_FILE_SIZE', config.maxFileSize.toString(), '最大文件大小（字节）');
    }

    if (config.fileTypeMode !== undefined) {
      await this.setConfigValue('FILE_TYPE_MODE', config.fileTypeMode, '文件类型过滤模式（blacklist/whitelist）');
    }

    if (config.fileTypeFilter !== undefined) {
      await this.setConfigValue('FILE_TYPE_FILTER', config.fileTypeFilter, '文件类型过滤列表（逗号分隔）');
    }

    if (config.accessCountMax !== undefined && config.accessCountMax > 0) {
      if (config.accessCountDefault === undefined || config.accessCountDefault <= 0 || config.accessCountDefault > config.accessCountMax) {
        throw new BadRequestException('存在最大访问次数限制时，默认访问次数必须为 1 到最大值之间');
      }
    }

    if (config.accessCountDefault !== undefined) {
      await this.setConfigValue('FILE_ACCESS_COUNT_DEFAULT', String(config.accessCountDefault), '新上传文件默认访问次数（-1 为不限）');
    }

    if (config.accessCountMax !== undefined) {
      await this.setConfigValue('FILE_ACCESS_COUNT_MAX', String(config.accessCountMax), '用户可设置的最大访问次数（-1 为不限）');
    }

    // 审计日志：上传配置变更
    this.auditService.log({
      action: 'upload_config_change',
      userId: user.id,
      resourceType: 'config',
      resourceId: 'upload',
      metadata: config,
    });
  }

  // ==================== 缓存配置 ====================

  async getCacheConfig(): Promise<{
    maxSizeGB: number;
    minFreeDiskGB: number;
    ttlDays: number;
    noCacheMode: boolean;
  }> {
    const [maxSize, minFree, ttl, noCacheMode] = await Promise.all([
      this.getConfigByKey('FILE_CACHE_MAX_SIZE_GB'),
      this.getConfigByKey('FILE_CACHE_MIN_FREE_DISK_GB'),
      this.getConfigByKey('FILE_CACHE_TTL_DAYS'),
      this.getConfigByKey('FILE_CACHE_NO_CACHE_MODE'),
    ]);
    return {
      maxSizeGB: parseFloat(maxSize || '10'),
      minFreeDiskGB: parseFloat(minFree || '1'),
      ttlDays: parseInt(ttl || '3'),
      noCacheMode: noCacheMode === 'true',
    };
  }

  async updateCacheConfig(user: User, config: {
    maxSizeGB?: number;
    minFreeDiskGB?: number;
    ttlDays?: number;
    noCacheMode?: boolean;
  }): Promise<void> {
    if (config.maxSizeGB !== undefined) {
      if (config.maxSizeGB < 1 || config.maxSizeGB > 1000) {
        throw new BadRequestException('缓存上限应在 1-1000 GB 之间');
      }
      await this.setConfigValue('FILE_CACHE_MAX_SIZE_GB', String(config.maxSizeGB), '文件缓存总大小上限 (GB)');
    }
    if (config.minFreeDiskGB !== undefined) {
      if (config.minFreeDiskGB < 0.5 || config.minFreeDiskGB > 100) {
        throw new BadRequestException('磁盘最低剩余空间应在 0.5-100 GB 之间');
      }
      await this.setConfigValue('FILE_CACHE_MIN_FREE_DISK_GB', String(config.minFreeDiskGB), '缓存磁盘最低剩余空间 (GB)');
    }
    if (config.ttlDays !== undefined) {
      if (config.ttlDays < 1 || config.ttlDays > 365) {
        throw new BadRequestException('缓存有效期应在 1-365 天之间');
      }
      await this.setConfigValue('FILE_CACHE_TTL_DAYS', String(config.ttlDays), '文件缓存有效期 (天)');
    }
    if (config.noCacheMode !== undefined) {
      await this.setConfigValue('FILE_CACHE_NO_CACHE_MODE', String(config.noCacheMode), '无缓存模式：文件下载实时回源直通，不读写本地缓存');
    }

    this.auditService.log({
      action: 'cache_config_change',
      userId: user.id,
      resourceType: 'config',
      resourceId: 'file_cache',
      metadata: config,
    });
  }

  // ==================== 下载资源调度配置 ====================

  /**
   * 读取下载调度配置（FILE_DOWNLOAD_*）。
   *
   * 未配置的键回退**仓库默认值**（缺失不再被 `Number('')` 误判成 0），
   * 越界值按统一区间裁剪，保证展示值与运行时实际生效值一致。
   */
  async getDownloadConfig(): Promise<{
    maxReservedGB: number;
    maxConcurrentUpstreams: number;
    queueCapacity: number;
    queueTimeoutSeconds: number;
    spoolGraceSeconds: number;
    directWindowMB: number;
    directWaitSeconds: number;
    taskRetentionSeconds: number;
    upstreamQueuePolicy: UpstreamQueuePolicy;
    autoCapacityEnabled: boolean;
    preferUserAccount: boolean;
    userStreamMaxConcurrency: number;
    userFailureCooldownSeconds: number;
  }> {
    const keys = DOWNLOAD_CONFIG_KEYS;
    const values = await Promise.all([
      this.getConfigByKey(keys.MAX_RESERVED_GB),
      this.getConfigByKey(keys.MAX_CONCURRENT_UPSTREAMS),
      this.getConfigByKey(keys.QUEUE_CAPACITY),
      this.getConfigByKey(keys.QUEUE_TIMEOUT_SECONDS),
      this.getConfigByKey(keys.SPOOL_GRACE_SECONDS),
      this.getConfigByKey(keys.DIRECT_WINDOW_MB),
      this.getConfigByKey(keys.DIRECT_WAIT_SECONDS),
      this.getConfigByKey(keys.TASK_RETENTION_SECONDS),
      this.getConfigByKey(keys.UPSTREAM_QUEUE_POLICY),
      this.getConfigByKey(keys.AUTO_CAPACITY_ENABLED),
      this.getConfigByKey(keys.PREFER_USER_ACCOUNT),
      this.getConfigByKey(keys.USER_STREAM_MAX_CONCURRENCY),
      this.getConfigByKey(keys.USER_FAILURE_COOLDOWN_SECONDS),
    ]);
    const num = (raw: string | null | undefined, key: string) => normalizeDownloadConfigNumber(key, raw);
    return {
      maxReservedGB: num(values[0], keys.MAX_RESERVED_GB),
      maxConcurrentUpstreams: num(values[1], keys.MAX_CONCURRENT_UPSTREAMS),
      queueCapacity: num(values[2], keys.QUEUE_CAPACITY),
      queueTimeoutSeconds: num(values[3], keys.QUEUE_TIMEOUT_SECONDS),
      spoolGraceSeconds: num(values[4], keys.SPOOL_GRACE_SECONDS),
      directWindowMB: num(values[5], keys.DIRECT_WINDOW_MB),
      directWaitSeconds: num(values[6], keys.DIRECT_WAIT_SECONDS),
      taskRetentionSeconds: num(values[7], keys.TASK_RETENTION_SECONDS),
      upstreamQueuePolicy: normalizeUpstreamQueuePolicy(values[8]),
      autoCapacityEnabled: normalizeBooleanFlag(
        values[9],
        DOWNLOAD_CONFIG_DEFAULTS[keys.AUTO_CAPACITY_ENABLED] === 'true',
      ),
      preferUserAccount: normalizeBooleanFlag(
        values[10],
        DOWNLOAD_CONFIG_DEFAULTS[keys.PREFER_USER_ACCOUNT] === 'true',
      ),
      userStreamMaxConcurrency: num(values[11], keys.USER_STREAM_MAX_CONCURRENCY),
      userFailureCooldownSeconds: num(values[12], keys.USER_FAILURE_COOLDOWN_SECONDS),
    };
  }

  async updateDownloadConfig(user: User, config: {
    maxReservedGB?: number;
    maxConcurrentUpstreams?: number;
    queueCapacity?: number;
    queueTimeoutSeconds?: number;
    spoolGraceSeconds?: number;
    directWindowMB?: number;
    directWaitSeconds?: number;
    taskRetentionSeconds?: number;
    upstreamQueuePolicy?: UpstreamQueuePolicy;
    autoCapacityEnabled?: boolean;
    preferUserAccount?: boolean;
    userStreamMaxConcurrency?: number;
    userFailureCooldownSeconds?: number;
  }): Promise<void> {
    const keys = DOWNLOAD_CONFIG_KEYS;
    const ranges = DOWNLOAD_CONFIG_RANGES;
    /** 区间校验与运行时规范化共用同一份区间，避免两端范围不一致 */
    const assertInRange = (key: string, value: number, label: string): void => {
      const range = ranges[key];
      if (!range) return;
      if (value < range.min || value > range.max) {
        throw new BadRequestException(`${label}应在 ${range.min}-${range.max} 之间`);
      }
    };
    if (config.maxReservedGB !== undefined) {
      assertInRange(keys.MAX_RESERVED_GB, config.maxReservedGB, '下载总预约上限（0 表示不限制，单位 GB）');
      await this.setConfigValue(keys.MAX_RESERVED_GB, String(config.maxReservedGB), '下载任务未写入预约总上限 (GB，0 为不限)');
    }
    if (config.maxConcurrentUpstreams !== undefined) {
      assertInRange(keys.MAX_CONCURRENT_UPSTREAMS, config.maxConcurrentUpstreams, '上游权重预算');
      await this.setConfigValue(keys.MAX_CONCURRENT_UPSTREAMS, String(config.maxConcurrentUpstreams), '下载上游回源全局权重预算');
    }
    if (config.queueCapacity !== undefined) {
      assertInRange(keys.QUEUE_CAPACITY, config.queueCapacity, '下载队列容量');
      await this.setConfigValue(keys.QUEUE_CAPACITY, String(config.queueCapacity), '下载等待队列容量');
    }
    if (config.queueTimeoutSeconds !== undefined) {
      assertInRange(keys.QUEUE_TIMEOUT_SECONDS, config.queueTimeoutSeconds, '排队等待上限（秒）');
      await this.setConfigValue(keys.QUEUE_TIMEOUT_SECONDS, String(config.queueTimeoutSeconds), '下载排队等待上限 (秒)');
    }
    if (config.spoolGraceSeconds !== undefined) {
      assertInRange(keys.SPOOL_GRACE_SECONDS, config.spoolGraceSeconds, '临时中转宽限期（秒）');
      await this.setConfigValue(keys.SPOOL_GRACE_SECONDS, String(config.spoolGraceSeconds), '临时中转文件复用宽限期 (秒)');
    }
    if (config.directWindowMB !== undefined) {
      assertInRange(keys.DIRECT_WINDOW_MB, config.directWindowMB, '直通缓冲窗口（MB）');
      await this.setConfigValue(keys.DIRECT_WINDOW_MB, String(config.directWindowMB), '直通模式缓冲窗口 (MB)');
    }
    if (config.directWaitSeconds !== undefined) {
      assertInRange(keys.DIRECT_WAIT_SECONDS, config.directWaitSeconds, '直接下载等待上限（秒）');
      await this.setConfigValue(keys.DIRECT_WAIT_SECONDS, String(config.directWaitSeconds), '直接下载端点有限等待上限 (秒)');
    }
    if (config.taskRetentionSeconds !== undefined) {
      assertInRange(keys.TASK_RETENTION_SECONDS, config.taskRetentionSeconds, '下载任务保留时间（秒）');
      await this.setConfigValue(keys.TASK_RETENTION_SECONDS, String(config.taskRetentionSeconds), '下载任务状态保留时间 (秒)');
    }
    if (config.upstreamQueuePolicy !== undefined) {
      if (!(UPSTREAM_QUEUE_POLICIES as readonly string[]).includes(config.upstreamQueuePolicy)) {
        throw new BadRequestException(`上游队列策略只能是 ${UPSTREAM_QUEUE_POLICIES.join(' 或 ')}`);
      }
      await this.setConfigValue(
        keys.UPSTREAM_QUEUE_POLICY,
        normalizeUpstreamQueuePolicy(config.upstreamQueuePolicy),
        '上游等待项选择策略（strict_fifo=严格 FIFO，bounded_fit=适配优先）',
      );
    }
    if (config.autoCapacityEnabled !== undefined) {
      if (typeof config.autoCapacityEnabled !== 'boolean') {
        throw new BadRequestException('自动扩缩容开关必须是布尔值');
      }
      const normalized = normalizeBooleanFlag(
        String(config.autoCapacityEnabled),
        DOWNLOAD_CONFIG_DEFAULTS[keys.AUTO_CAPACITY_ENABLED] === 'true',
      );
      await this.setConfigValue(keys.AUTO_CAPACITY_ENABLED, String(normalized), '全局权重预算自动扩缩容开关');
    }
    if (config.preferUserAccount !== undefined) {
      if (typeof config.preferUserAccount !== 'boolean') {
        throw new BadRequestException('用户账号优先开关必须是布尔值');
      }
      const normalized = normalizeBooleanFlag(
        String(config.preferUserAccount),
        DOWNLOAD_CONFIG_DEFAULTS[keys.PREFER_USER_ACCOUNT] === 'true',
      );
      await this.setConfigValue(
        keys.PREFER_USER_ACCOUNT,
        String(normalized),
        '下载优先使用 Premium 用户账号（MTProto）回源；关闭即回到纯 Bot 链路（临时能力，用于一键回退）',
      );
    }
    if (config.userStreamMaxConcurrency !== undefined) {
      assertInRange(keys.USER_STREAM_MAX_CONCURRENCY, config.userStreamMaxConcurrency, 'user 账号并发上限');
      await this.setConfigValue(
        keys.USER_STREAM_MAX_CONCURRENCY,
        String(config.userStreamMaxConcurrency),
        '单 user 账号同时开出的 MTProto 回源流上限',
      );
    }
    if (config.userFailureCooldownSeconds !== undefined) {
      assertInRange(keys.USER_FAILURE_COOLDOWN_SECONDS, config.userFailureCooldownSeconds, 'user 账号瞬时失败冷却（秒）');
      await this.setConfigValue(
        keys.USER_FAILURE_COOLDOWN_SECONDS,
        String(config.userFailureCooldownSeconds),
        'user 账号瞬时失败（network / other）的冷却时长 (秒)',
      );
    }

    this.auditService.log({
      action: 'download_config_change',
      userId: user.id,
      resourceType: 'config',
      resourceId: 'download_schedule',
      metadata: config,
    });
  }

  /** 下载资源运行状态快照（磁盘余量、预约量、队列长度、活跃回源） */
  async getDownloadRuntimeStatus(): Promise<Record<string, unknown>> {
    const snapshot = this.fileCacheService?.getDownloadRuntimeSnapshot();
    const cfg = await this.getDownloadConfig();
    return {
      ...(snapshot ?? { runtimeUnavailable: true }),
      config: cfg,
    };
  }

  // ==================== 访问日志统计 ====================

  async getAccessLogs(query: {
    page?: number;
    limit?: number;
    path?: string;
    statusCode?: number;
    timeRange?: string;
    startDate?: string;
    endDate?: string;
  }): Promise<{ items: AccessLog[]; total: number }> {
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(100, Math.max(1, query.limit || 20));

    let since: Date;
    if (query.startDate) {
      since = new Date(query.startDate);
    } else {
      since = parseTimeRange(query.timeRange || '24h');
    }

    const qb = this.accessLogRepo
      .createQueryBuilder('log')
      .where('log.createdAt >= :since', { since });

    if (query.endDate) {
      qb.andWhere('log.createdAt <= :until', { until: new Date(query.endDate) });
    }

    if (query.path) {
      const escapedPath = query.path.replace(/\\/g, '\\\\').replace(/[%_]/g, '\\$&');
      qb.andWhere('LOWER(log.path) LIKE LOWER(:path) ESCAPE \'\\\'', { path: `%${escapedPath}%` });
    }

    if (query.statusCode) {
      qb.andWhere('log.statusCode = :statusCode', { statusCode: query.statusCode });
    }

    const total = await qb.getCount();

    const items = await qb
      .orderBy('log.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit)
      .getMany();

    return { items, total };
  }

  async getAccessLogStats(timeRange?: string): Promise<{
    totalRequests: number;
    totalBandwidth: number;
    uniqueVisitors: number;
    peakQPS: number;
    statusDistribution: { statusCode: number; count: number }[];
    errorRate: number;
  }> {
    const since = parseTimeRange(timeRange || '24h');

    // 基本统计
    const [raw] = await this.accessLogRepo
      .createQueryBuilder('log')
      .select([
        'COUNT(*) as "totalRequests"',
        'COALESCE(SUM(log.responseSize), 0) as "totalBandwidth"',
        'COUNT(DISTINCT log.ip) as "uniqueVisitors"',
      ])
      .where('log.createdAt >= :since', { since })
      .getRawMany();

    // 状态码分布
    const statusDistribution = await this.accessLogRepo
      .createQueryBuilder('log')
      .select('log.statusCode', 'statusCode')
      .addSelect('COUNT(*)', 'count')
      .where('log.createdAt >= :since', { since })
      .groupBy('log.statusCode')
      .orderBy('count', 'DESC')
      .getRawMany<{ statusCode: string; count: string }>();

    // 高峰期 QPS（按 1 分钟窗口统计的最大值）
    let peakQPS = 0;
    try {
      const peak = await this.accessLogRepo
        .createQueryBuilder('log')
        .select(databaseDateBucket('log.createdAt', 'minute'), 'bucket')
        .addSelect('COUNT(*)', 'count')
        .where('log.createdAt >= :since', { since })
        .groupBy('bucket')
        .orderBy('count', 'DESC')
        .limit(1)
        .getRawOne<{ count: string }>();
      if (peak) {
        peakQPS = Math.ceil(Number(peak.count) / 60);
      }
    } catch (error) {
      // DATE_TRUNC 在部分 PostgreSQL 版本不兼容时记录警告，peakQPS 保持为 0
      this.logger.warn(`peakQPS 计算失败: ${error instanceof Error ? error.message : String(error)}`);
    }

    const totalRequests = Number(raw?.totalRequests || 0);
    const errorCount = statusDistribution
      .filter((s) => Number(s.statusCode) >= 400)
      .reduce((sum, s) => sum + Number(s.count), 0);
    const errorRate = totalRequests > 0 ? parseFloat(((errorCount / totalRequests) * 100).toFixed(2)) : 0;

    return {
      totalRequests,
      totalBandwidth: Number(raw?.totalBandwidth || 0),
      uniqueVisitors: Number(raw?.uniqueVisitors || 0),
      peakQPS,
      statusDistribution: statusDistribution.map((s) => ({
        statusCode: Number(s.statusCode),
        count: Number(s.count),
      })),
      errorRate,
    };
  }

  async getAccessLogTrend(timeRange?: string): Promise<{ time: string; requests: number; bandwidth: number }[]> {
    const since = parseTimeRange(timeRange || '24h');

    // 根据时间范围选择聚合粒度
    let trunc: string;
    switch (timeRange) {
      case '1h': trunc = 'minute'; break;
      case '24h': trunc = 'hour'; break;
      case '7d': trunc = 'hour'; break;
      default: trunc = 'day';
    }

    const raw = await this.accessLogRepo
      .createQueryBuilder('log')
      .select(databaseDateBucket('log.createdAt', trunc as 'minute' | 'hour' | 'day'), 'time')
      .addSelect('COUNT(*)', 'requests')
      .addSelect('COALESCE(SUM(log.responseSize), 0)', 'bandwidth')
      .where('log.createdAt >= :since', { since })
      .groupBy('time')
      .orderBy('time', 'ASC')
      .getRawMany<{ time: string; requests: string; bandwidth: string }>();

    return raw.map((r) => ({
      time: r.time,
      requests: Number(r.requests),
      bandwidth: Number(r.bandwidth),
    }));
  }

  // ==================== 审计日志查询 ====================

  /** 验证邮件发送统计：只聚合审计结果，不读取或返回收件人、验证码等敏感数据。 */
  async getEmailVerificationStats(timeRange = '24h'): Promise<{
    total: number;
    success: number;
    failure: number;
    successRate: number;
    unknown: number;
    result: 'success' | 'failure' | 'mixed' | 'unknown' | 'none';
  }> {
    const since = parseTimeRange(timeRange);
    const [raw] = await this.auditLogRepo
      .createQueryBuilder('log')
      .select('COUNT(*)', 'total')
      .addSelect("SUM(CASE WHEN log.status = 'success' THEN 1 ELSE 0 END)", 'success')
      .addSelect("SUM(CASE WHEN log.status = 'failure' THEN 1 ELSE 0 END)", 'failure')
      .addSelect("SUM(CASE WHEN log.status IS NULL OR log.status NOT IN ('success', 'failure') THEN 1 ELSE 0 END)", 'unknown')
      .where('log.action = :action', { action: 'email_verification_send' })
      .andWhere('log.createdAt >= :since', { since })
      .getRawMany<{ total: string; success: string; failure: string; unknown: string }>();

    const total = Number(raw?.total || 0);
    const success = Number(raw?.success || 0);
    const failure = Number(raw?.failure || 0);
    const unknown = Number(raw?.unknown || 0);
    return {
      total,
      success,
      failure,
      unknown,
      successRate: total > 0 ? Number(((success / total) * 100).toFixed(2)) : 0,
      result: total === 0 ? 'none' : unknown > 0 ? 'unknown' : failure === 0 ? 'success' : success === 0 ? 'failure' : 'mixed',
    };
  }

  async getAuditLogs(query: {
    page?: number;
    limit?: number;
    action?: string;
    userId?: string;
    timeRange?: string;
    status?: string;
  }): Promise<{ items: (AuditLog & { username?: string })[]; total: number }> {
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(100, Math.max(1, query.limit || 20));
    const since = parseTimeRange(query.timeRange || '24h');

    // 基础条件查询（供 count 和 items 共用）
    const baseQb = this.auditLogRepo
      .createQueryBuilder('log')
      .where('log.createdAt >= :since', { since });

    if (query.action) {
      baseQb.andWhere('log.action = :action', { action: query.action });
    }

    if (query.userId) {
      baseQb.andWhere('log.userId = :userId', { userId: query.userId });
    }

    if (query.status && ['success', 'failure'].includes(query.status)) {
      baseQb.andWhere('log.status = :status', { status: query.status });
    }

    const total = await baseQb.getCount();

    // 带用户名联查的数据查询
    // 将 log.userId（存 UUID 的 varchar）转换为 uuid 与 users 主键关联，
    // 避免对 u.id 做 CAST 导致 users 主键索引失效全表扫描；
    // 用 UUID 正则保护转换，非法/历史脏值安全地返回 NULL 而不抛错。
    const userJoinCondition = getDatabaseType() === 'sqlite'
      ? 'u.id = log.userId'
      : `u.id = CASE
           WHEN log.userId ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
           THEN CAST(log.userId AS uuid)
           ELSE NULL
         END`;
    const items = await baseQb
      .leftJoin(User, 'u', userJoinCondition)
      .select([
        'log.id', 'log.userId', 'log.action', 'log.ip',
        'log.resourceType', 'log.resourceId', 'log.metadata',
        'log.status', 'log.createdAt',
      ])
      .addSelect('u.email', 'username')
      .orderBy('log.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit)
      .getRawMany();

    return {
      items: items.map(item => ({
        id: item.log_id,
        userId: item.log_userId,
        username: item.username || null,
        action: item.log_action,
        ip: item.log_ip,
        resourceType: item.log_resourceType,
        resourceId: item.log_resourceId,
        metadata: item.log_metadata,
        status: item.log_status,
        createdAt: item.log_createdAt,
      })),
      total,
    };
  }

  // ==================== Phase 7: 导出 & 对比 ====================

  async exportData(user: User, options: ExportOptions) {
    // G7-09：导出入口审计。记录操作人/类型/时间范围；行数在导出完成后回填。
    const result = await this.exportService.export(options);
    const rowCount = this.exportService.countRows(result.data, options.format);
    this.auditService.log({
      action: 'data_export',
      userId: user.id,
      resourceType: 'export',
      resourceId: options.type,
      metadata: {
        format: options.format,
        type: options.type,
        timeRange: options.timeRange,
        rowCount,
        filename: result.filename,
      },
    });
    return result;
  }

  async getComparison(timeRange: string = '7d') {
    const hoursMap: Record<string, number> = { '1h': 1, '24h': 24, '7d': 168, '30d': 720 };
    const hours = hoursMap[timeRange] ?? 168;
    const now = new Date();
    const periodMs = hours * 3600 * 1000;
    const currentSince = new Date(now.getTime() - periodMs);
    const previousSince = new Date(now.getTime() - 2 * periodMs);
    const previousUntil = new Date(now.getTime() - periodMs);

    const dbType = getDatabaseType();
    const comparisonSelect = `SELECT ${databaseCast('COUNT(*)', 'int')} as requests,
              ${databaseCast('COALESCE(SUM("responseSize"), 0)', 'bigint')} as bandwidth,
              ${databaseCast('COUNT(DISTINCT ip)', 'int')} as uv
       FROM access_logs`;

    // 当前周期统计
    const [currentStats] = await databaseQuery<Array<{ requests: number; bandwidth: string | number; uv: number }>>(
      this.accessLogRepo.manager,
      `${comparisonSelect} WHERE "createdAt" >= $1`,
      [currentSince],
      dbType,
    );

    // 上一周期统计
    const [previousStats] = await databaseQuery<Array<{ requests: number; bandwidth: string | number; uv: number }>>(
      this.accessLogRepo.manager,
      `${comparisonSelect} WHERE "createdAt" >= $1 AND "createdAt" < $2`,
      [previousSince, previousUntil],
      dbType,
    );

    const calcChange = (current: number, previous: number) => {
      if (previous === 0) return current > 0 ? 100 : 0;
      return parseFloat((((current - previous) / previous) * 100).toFixed(2));
    };

    return {
      period: timeRange,
      current: {
        requests: Number(currentStats?.requests || 0),
        bandwidth: currentStats?.bandwidth || '0',
        uv: Number(currentStats?.uv || 0),
      },
      previous: {
        requests: Number(previousStats?.requests || 0),
        bandwidth: previousStats?.bandwidth || '0',
        uv: Number(previousStats?.uv || 0),
      },
      changes: {
        requests: calcChange(Number(currentStats?.requests || 0), Number(previousStats?.requests || 0)),
        bandwidth: calcChange(Number(currentStats?.bandwidth || 0), Number(previousStats?.bandwidth || 0)),
        uv: calcChange(Number(currentStats?.uv || 0), Number(previousStats?.uv || 0)),
      },
    };
  }

  // ==================== 安全规则可配置化 ====================

  /**
   * 获取安全配置（含所有规则的当前值、默认值和元数据）
   */
  async getSecurityConfig() {
    const items = await Promise.all(
      SEC_CONFIG_META.map(async (meta) => {
        const current = await this.configCacheService.get(meta.key, SEC_CONFIG_DEFAULTS[meta.key] || '');
        return {
          key: meta.key,
          label: meta.label,
          description: meta.description,
          type: meta.type,
          min: meta.min,
          max: meta.max,
          step: meta.step,
          unit: meta.unit,
          category: meta.category,
          currentValue: current || SEC_CONFIG_DEFAULTS[meta.key] || '',
          defaultValue: SEC_CONFIG_DEFAULTS[meta.key] || '',
        };
      }),
    );

    return items;
  }

  /**
   * 批量更新安全配置
   */
  async updateSecurityConfig(
    user: User,
    configs: { key: string; value: string }[],
  ): Promise<void> {
    // 整批验证 key、数值类型与元数据范围；任一非法时不提交任何配置。
    for (const c of configs) {
      const meta = SEC_CONFIG_META.find(m => m.key === c.key);
      if (!meta) {
        throw new BadRequestException(`无效的安全配置键: ${c.key}`);
      }
      const value = Number(c.value);
      if (!Number.isFinite(value)) {
        throw new BadRequestException(`${meta.label} 必须为有效数值`);
      }
      if (meta.min !== undefined && value < meta.min) {
        throw new BadRequestException(`${meta.label} 不能小于 ${meta.min}`);
      }
      if (meta.max !== undefined && value > meta.max) {
        throw new BadRequestException(`${meta.label} 不能大于 ${meta.max}`);
      }
      if (meta.step !== undefined) {
        const precision = String(meta.step).split('.')[1]?.length || 0;
        const scale = 10 ** precision;
        const base = meta.min ?? 0;
        if (Math.abs(Math.round((value - base) * scale) % Math.round(meta.step * scale)) !== 0) {
          throw new BadRequestException(`${meta.label} 必须按步长 ${meta.step} 设置`);
        }
      }
    }

    // G7-06：入库前归一化数值，`String(Number(c.value))`。避免 '1e1' 等指数形式
    // 在后续 parseInt/parseFloat 解析时发生漂移（如 '1e1' 存库后按整数读取为 10 的
    // 表示不一致）。上方校验已保证 Number.isFinite，此处归一化不会改变语义。
    const entries = configs.map((c) => ({
      key: c.key,
      value: String(Number(c.value)),
      description: `安全规则 - ${SEC_CONFIG_META.find(m => m.key === c.key)?.label || c.key}`,
    }));

    const keys = configs.map((config) => config.key);
    try {
      await this.configCacheService.setBatch(entries);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`安全配置批量写入失败（userId=${user.id}, count=${keys.length}, keys=${keys.join(',')}）: ${message}`);
      throw error;
    }

    // 审计日志：仅记录变更的配置键与数量，避免把配置明文值写入审计存储
    this.auditService.log({
      action: 'config_change',
      userId: user.id,
      resourceType: 'security_config',
      resourceId: 'batch',
      metadata: { keys, count: keys.length },
    });

    this.logger.log(`安全配置已更新（userId=${user.id}, count=${keys.length}, keys=${keys.join(',')}）`);
  }

  // ==================== 存量旧路径清理 ====================

  /**
   * 固定旧根目录前缀（服务端硬编码，不接受参数，防止误配造成大面积清空）。
   * 目录已从 /data/cb/tgtc-beta/ 迁移到 /root/cb。
   */
  private static readonly STALE_PATH_PREFIX = '/data/cb/tgtc-beta/';

  /**
   * 存量旧路径清理（仅 SUPER_ADMIN）：
   * - dry-run：统计满足 isDeleted=false AND telegramFilePath LIKE '/data/cb/tgtc-beta/%' 的记录数，不修改任何记录。
   * - apply：条件更新将这些记录的 telegramFilePath 清空为 NULL（幂等），不改变文件 status。
   * 返回 { mode, matched, updated }；审计仅记录模式与数量，不记录完整路径/Token/文件信息。
   */
  async cleanupStalePaths(
    user: User,
    mode: 'dry-run' | 'apply' = 'dry-run',
  ): Promise<{ mode: 'dry-run' | 'apply'; matched: number; updated: number }> {
    const prefix = AdminService.STALE_PATH_PREFIX;
    // 精确匹配该目录下：prefix 含尾斜杠，追加 % 通配以匹配目录内任意文件
    const prefixWithWildcard = `${prefix}%`;

    // dry-run：仅统计命中数量，不修改
    const matched = await this.fileRepository
      .createQueryBuilder('file')
      .where('file.isDeleted = false')
      .andWhere('file."telegramFilePath" IS NOT NULL')
      .andWhere('file."telegramFilePath" LIKE :prefix', { prefix: prefixWithWildcard })
      .getCount();

    if (mode === 'dry-run') {
      // 审计：仅记录模式与数量，脱敏
      this.auditService.log({
        action: 'file_stale_path_cleanup',
        userId: user.id,
        resourceType: 'file',
        resourceId: 'stale-path-cleanup',
        metadata: { mode: 'dry-run', matched, updated: 0 },
      });
      this.logger.log(`存量旧路径清理 dry-run：命中 ${matched} 条旧路径（未修改）`);
      return { mode: 'dry-run', matched, updated: 0 };
    }

    // apply：条件更新清空 telegramFilePath（幂等，二次执行命中 0）
    const result = await this.fileRepository
      .createQueryBuilder()
      .update(File)
      .set({ telegramFilePath: null as unknown as string })
      .where('isDeleted = false')
      .andWhere('"telegramFilePath" IS NOT NULL')
      .andWhere('"telegramFilePath" LIKE :prefix', { prefix: prefixWithWildcard })
      .execute();
    const updated = result.affected ?? 0;

    // apply 为高敏感写操作，使用 logAwait 确保审计在响应前持久化
    await this.auditService.logAwait({
      action: 'file_stale_path_cleanup',
      userId: user.id,
      resourceType: 'file',
      resourceId: 'stale-path-cleanup',
      metadata: { mode: 'apply', matched, updated },
    });
    this.logger.log(`存量旧路径清理 apply：命中 ${matched} 条，已清空 ${updated} 条`);
    return { mode: 'apply', matched, updated };
  }
}
