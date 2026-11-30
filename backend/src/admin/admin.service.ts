import { Injectable, NotFoundException, BadRequestException, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, LessThan, IsNull, In } from 'typeorm';
import { BannedIP } from '../common/entities/banned-ip.entity';
import { File } from '../common/entities/file.entity';
import { User } from '../common/entities/user.entity';
import { FileAccessLog } from '../common/entities/file-access-log.entity';
import { AccessLog } from '../common/entities/access-log.entity';
import { AuditLog } from '../common/entities/audit-log.entity';
import { FileQueryService } from '../file/file-query.service';
import { FileRecycleService } from '../file/file-recycle.service';
import { AuditService } from '../common/services/audit.service';
import { FILE_DELETE_GRACE_MS, FILE_DELETE_COOLDOWN_MS } from '../common/constants/durations';
import { databaseCast, databaseCurrentTimestamp, databaseDateBucket, databaseQuery, getDatabaseType } from '../database/database-types';
import { ExportService, ExportOptions } from './export.service';
import { parseTimeRange } from './time-range';

/** getStats 仪表盘短 TTL 缓存（毫秒）：30 秒。避免每次刷新都对 users/files/access_logs
 *  全表 COUNT，造成慢查询；可接受秒级延迟的仪表盘指标。 */
const STATS_CACHE_TTL_MS = 30 * 1000;

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  /** G7-04：getStats 结果缓存（短 TTL），避免全表 COUNT 慢查询 */
  private statsCache: { expiresAt: number; value: Awaited<ReturnType<AdminService['computeStats']>> } | null = null;

  constructor(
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
    private auditService: AuditService,
    private exportService: ExportService,
    private fileQuery: FileQueryService,
    private recycle: FileRecycleService,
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
    return this.fileQuery.findAll(page, limit, userId, keyword, true, sortBy, sortOrder, cursor);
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
      await this.recycle.forceDelete(id, user);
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
