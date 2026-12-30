import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { SystemConfig } from '../common/entities/system-config.entity';
import { User } from '../common/entities/user.entity';
import { ConfigCacheService } from '../common/services/config-cache.service';
import { AuditService } from '../common/services/audit.service';
import { MailerService } from '../mailer/mailer.service';
import { FileCacheService } from '../file/file-cache.service';
import { encryptPassword } from '../common/utils/crypto.util';
import { DOWNLOAD_CONFIG_DEFAULTS, DOWNLOAD_CONFIG_KEYS, DOWNLOAD_CONFIG_RANGES, normalizeBooleanFlag, normalizeDownloadConfigNumber, normalizeUpstreamQueuePolicy, UPSTREAM_QUEUE_POLICIES, type UpstreamQueuePolicy } from '../common/constants/download-config';
import { SEC_CONFIG_META, SEC_CONFIG_DEFAULTS } from './security-config.defaults';

/**
 * A-12：管理端配置域（通用键值 + 认证/SMTP/上传/缓存/下载/安全六套配置）
 * 从 AdminService 拆出。写配置只依赖系统配置表与配置缓存，
 * 与统计查询、IP 封禁、文件删除彼此独立，可分别演进与测试。
 */
@Injectable()
export class AdminConfigService {
  private readonly logger = new Logger(AdminConfigService.name);

  constructor(
    @InjectRepository(SystemConfig)
    private systemConfigRepository: Repository<SystemConfig>,
    private configCacheService: ConfigCacheService,
    private auditService: AuditService,
    private mailerService: MailerService,
    // 可选注入：仅用于下载资源运行状态观测；缺失时状态接口降级返回 config
    @Optional() private fileCacheService?: FileCacheService,
  ) {}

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
    if (AdminConfigService.GENERIC_CONFIG_FORBIDDEN_KEYS.has(key)) {
      throw new BadRequestException(`敏感配置键 ${key} 必须通过专用端点更新`);
    }
    if (!AdminConfigService.GENERIC_CONFIG_KEY_WHITELIST.has(key)) {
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
    maxBatchFiles: number;
    maxActiveStreams: number;
    maxActiveStreamsPerUser: number;
    maxActiveStreamsPerIp: number;
    maxActiveTasksPerUser: number;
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
      this.getConfigByKey(keys.MAX_BATCH_FILES),
      this.getConfigByKey(keys.MAX_ACTIVE_STREAMS),
      this.getConfigByKey(keys.MAX_ACTIVE_STREAMS_PER_USER),
      this.getConfigByKey(keys.MAX_ACTIVE_STREAMS_PER_IP),
      this.getConfigByKey(keys.MAX_ACTIVE_TASKS_PER_USER),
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
      maxBatchFiles: num(values[13], keys.MAX_BATCH_FILES),
      maxActiveStreams: num(values[14], keys.MAX_ACTIVE_STREAMS),
      maxActiveStreamsPerUser: num(values[15], keys.MAX_ACTIVE_STREAMS_PER_USER),
      maxActiveStreamsPerIp: num(values[16], keys.MAX_ACTIVE_STREAMS_PER_IP),
      maxActiveTasksPerUser: num(values[17], keys.MAX_ACTIVE_TASKS_PER_USER),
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
    maxBatchFiles?: number;
    maxActiveStreams?: number;
    maxActiveStreamsPerUser?: number;
    maxActiveStreamsPerIp?: number;
    maxActiveTasksPerUser?: number;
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
    if (config.maxBatchFiles !== undefined) {
      assertInRange(keys.MAX_BATCH_FILES, config.maxBatchFiles, '单次批量下载文件数');
      await this.setConfigValue(keys.MAX_BATCH_FILES, String(config.maxBatchFiles), '单次批量下载允许的文件数');
    }
    if (config.maxActiveStreams !== undefined) {
      assertInRange(keys.MAX_ACTIVE_STREAMS, config.maxActiveStreams, '全局活跃下载流上限');
      await this.setConfigValue(keys.MAX_ACTIVE_STREAMS, String(config.maxActiveStreams), '全进程流式下载响应硬上限');
    }
    if (config.maxActiveStreamsPerUser !== undefined) {
      assertInRange(keys.MAX_ACTIVE_STREAMS_PER_USER, config.maxActiveStreamsPerUser, '单用户活跃下载流上限');
      await this.setConfigValue(keys.MAX_ACTIVE_STREAMS_PER_USER, String(config.maxActiveStreamsPerUser), '单个登录用户同时活跃的下载响应上限');
    }
    if (config.maxActiveStreamsPerIp !== undefined) {
      assertInRange(keys.MAX_ACTIVE_STREAMS_PER_IP, config.maxActiveStreamsPerIp, '单 IP 活跃下载流上限');
      await this.setConfigValue(keys.MAX_ACTIVE_STREAMS_PER_IP, String(config.maxActiveStreamsPerIp), '单个匿名 IP 同时活跃的下载响应上限');
    }
    if (config.maxActiveTasksPerUser !== undefined) {
      assertInRange(keys.MAX_ACTIVE_TASKS_PER_USER, config.maxActiveTasksPerUser, '单用户未交接下载任务上限');
      await this.setConfigValue(keys.MAX_ACTIVE_TASKS_PER_USER, String(config.maxActiveTasksPerUser), '单用户未交接的 queued/streamable 下载任务上限');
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
}
