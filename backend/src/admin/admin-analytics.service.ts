import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, SelectQueryBuilder } from 'typeorm';
import { UAParser } from 'ua-parser-js';
import { BannedIP } from '../common/entities/banned-ip.entity';
import { File } from '../common/entities/file.entity';
import { User } from '../common/entities/user.entity';
import { FileAccessLog } from '../common/entities/file-access-log.entity';
import { AccessLog } from '../common/entities/access-log.entity';
import { AuditLog } from '../common/entities/audit-log.entity';
import { databaseCast, databaseCurrentTimestamp, databaseDateBucket, databaseQuery, databaseRawQuery, getDatabaseType } from '../database/database-types';
import { parseTimeRange } from './time-range';
import {
  TopFilesQueryDto,
  TopPathsQueryDto,
  DateRangeQueryDto,
  StatusByPathQueryDto,
  AbnormalIpsQueryDto,
  RefererAnalysisQueryDto,
  UserAgentAnalysisQueryDto,
  BandwidthQueryDto,
  FileTypeQueryDto,
} from './admin-stats.dto';

/**
 * A-12：管理端高级统计（12 个只读分析查询）从 AdminService 拆出。
 * 只依赖 5 个仓库 + 纯函数，不碰配置写入/封禁/文件删除，
 * 因此可独立演进与测试，也不再让 AdminService 同时承担读写两类职责。
 */
@Injectable()
export class AdminAnalyticsService {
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
  ) {}

  async getTopFiles(query: TopFilesQueryDto) {
    let since: Date;
    if (query.startDate) {
      since = new Date(query.startDate);
    } else {
      since = parseTimeRange(query.timeRange || '24h');
    }

    const limit = query.limit || 10;
    const sortBy = query.sortBy || 'accessCount';
    // 白名单校验
    if (!['accessCount', 'bandwidth'].includes(sortBy)) {
      throw new BadRequestException(`不支持的排序字段: ${sortBy}`);
    }

    const qb = this.accessLogRepository
      .createQueryBuilder('fal')
      .leftJoin(File, 'f', 'f.id = fal.fileId')
      .select('f.id', 'fileId')
      .addSelect('f."originalName"', 'fileName')
      .addSelect('f."mimeType"', 'mimeType')
      .addSelect('f.size', 'fileSize')
      .addSelect(databaseCast('COUNT(*)', 'int'), 'accessCount')
      .addSelect(databaseCast('SUM(COALESCE(NULLIF(fal."responseSize", 0), f.size))', 'bigint'), 'totalBandwidth')
      .where('fal.createdAt >= :since', { since })
      .andWhere('f."isDeleted" = false');

    if (query.endDate) {
      qb.andWhere('fal.createdAt <= :until', { until: new Date(query.endDate) });
    }

    if (query.action) {
      qb.andWhere('fal.action = :action', { action: query.action });
    }

    qb.groupBy('f.id, f."originalName", f."mimeType", f.size');

    if (sortBy === 'bandwidth') {
      qb.orderBy('"totalBandwidth"', 'DESC');
    } else {
      qb.orderBy('"accessCount"', 'DESC');
    }
    qb.addOrderBy('f.id', 'ASC');

    qb.limit(limit);

    const raw = await qb.getRawMany<{
      fileId: string;
      fileName: string;
      mimeType: string;
      fileSize: string;
      accessCount: string;
      totalBandwidth: string;
    }>();

    return raw.map((r) => ({
      fileId: r.fileId,
      fileName: r.fileName,
      mimeType: r.mimeType,
      fileSize: Number(r.fileSize),
      accessCount: Number(r.accessCount),
      totalBandwidth: r.totalBandwidth,
    }));
  }

  async getTopPaths(query: TopPathsQueryDto) {
    const since = parseTimeRange(query.timeRange || '24h');
    const limit = query.limit || 20;

    const qb = this.accessLogRepo
      .createQueryBuilder('log')
      .select('log.path', 'path')
      .addSelect(databaseCast('COUNT(*)', 'int'), 'requestCount')
      .addSelect(databaseCast('SUM(log."responseSize")', 'bigint'), 'totalBandwidth')
      .addSelect(databaseCast('AVG(log.duration)', 'numeric'), 'avgDuration')
      .where('log.createdAt >= :since', { since });

    if (query.excludePaths) {
      const patterns = query.excludePaths.split(',').map((p) => p.trim());
      patterns.forEach((pattern, i) => {
        qb.andWhere(`log.path NOT LIKE :exclude${i} ESCAPE '\\'`, { [`exclude${i}`]: `%${pattern.replace(/[\\%_]/g, '\\$&')}%` });
      });
    }

    qb.groupBy('log.path')
      .orderBy('"requestCount"', 'DESC')
      .limit(limit);

    const raw = await qb.getRawMany<{
      path: string;
      requestCount: string;
      totalBandwidth: string;
      avgDuration: string;
    }>();

    return raw.map((r) => ({
      path: r.path,
      requestCount: Number(r.requestCount),
      totalBandwidth: r.totalBandwidth,
      avgDuration: Number(r.avgDuration),
    }));
  }

  async getLatencyStats(query: DateRangeQueryDto) {
    let since: Date;
    if (query.startDate) {
      since = new Date(query.startDate);
    } else {
      since = parseTimeRange(query.timeRange || '24h');
    }

    // 先获取总数，判断是否需要采样
    // G7-05：count 查询与下方数据查询同步追加 endDate 条件，保证区间统计口径一致。
    const countQb = this.accessLogRepo
      .createQueryBuilder('log')
      .where('log.createdAt >= :since', { since });
    if (query.endDate) {
      countQb.andWhere('log.createdAt <= :until', { until: new Date(query.endDate) });
    }
    const totalCount = await countQb.getCount();

    const samplingThreshold = 1_000_000;
    const sampled = totalCount > samplingThreshold;

    let stats: { avgDuration: string | number; p50Duration: string | number; p95Duration: string | number; p99Duration: string | number } | undefined;
    if (getDatabaseType() === 'sqlite') {
      // SQLite 无 hashtext/PERCENTILE_CONT。超大区间按稳定排序每 10 行取 1 行，
      // 再在应用层以 percentile_cont 的线性插值语义计算百分位。
      const parameters: unknown[] = [since];
      let endPredicate = '';
      if (query.endDate) {
        parameters.push(new Date(query.endDate));
        endPredicate = ` AND "createdAt" <= $${parameters.length}`;
      }
      const sourceSql = `SELECT duration FROM "access_logs" WHERE "createdAt" >= $1${endPredicate}`;
      const durationRows = await databaseQuery<Array<{ duration: number }>>(
        this.accessLogRepo.manager,
        sampled
          ? `SELECT duration FROM (SELECT duration, ROW_NUMBER() OVER (ORDER BY id) AS rn FROM (${sourceSql})) WHERE (rn - 1) % 10 = 0 ORDER BY duration`
          : `${sourceSql} ORDER BY duration`,
        parameters,
        'sqlite',
      );
      const values = durationRows.map((row) => Number(row.duration)).filter(Number.isFinite);
      const percentile = (fraction: number): number => {
        if (values.length === 0) return 0;
        const position = (values.length - 1) * fraction;
        const lower = Math.floor(position);
        const upper = Math.ceil(position);
        return values[lower] + (values[upper] - values[lower]) * (position - lower);
      };
      stats = {
        avgDuration: values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : 0,
        p50Duration: percentile(0.5),
        p95Duration: percentile(0.95),
        p99Duration: percentile(0.99),
      };
    } else {
      let baseQb: SelectQueryBuilder<AccessLog>;
      if (sampled) {
        baseQb = this.accessLogRepo
          .createQueryBuilder('log')
          .where('log.createdAt >= :since', { since })
          .andWhere("(MOD(hashtext(log.id::text), 100)) < 10");
      } else {
        baseQb = this.accessLogRepo
          .createQueryBuilder('log')
          .where('log.createdAt >= :since', { since });
      }
      if (query.endDate) {
        baseQb.andWhere('log.createdAt <= :until', { until: new Date(query.endDate) });
      }
      stats = await baseQb
        .select([
          'AVG(log.duration)::numeric(10,2) as "avgDuration"',
          'PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY log.duration)::numeric(10,2) as "p50Duration"',
          'PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY log.duration)::numeric(10,2) as "p95Duration"',
          'PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY log.duration)::numeric(10,2) as "p99Duration"',
        ])
        .getRawOne();
    }

    return {
      avgDuration: Number(stats?.avgDuration || 0),
      p50Duration: Number(stats?.p50Duration || 0),
      p95Duration: Number(stats?.p95Duration || 0),
      p99Duration: Number(stats?.p99Duration || 0),
      totalRequests: totalCount,
      ...(sampled ? { sampled: true } : {}),
    };
  }

  async getStatusByPath(query: StatusByPathQueryDto) {
    const since = parseTimeRange(query.timeRange || '24h');
    const limit = query.limit || 50;
    const minCount = query.minCount || 5;

    const qb = this.accessLogRepo
      .createQueryBuilder('log')
      .select('log.path', 'path')
      .addSelect(
        databaseCast('SUM(CASE WHEN log."statusCode" >= 200 AND log."statusCode" < 300 THEN 1 ELSE 0 END)', 'int'),
        'count2xx',
      )
      .addSelect(
        databaseCast('SUM(CASE WHEN log."statusCode" >= 300 AND log."statusCode" < 400 THEN 1 ELSE 0 END)', 'int'),
        'count3xx',
      )
      .addSelect(
        databaseCast('SUM(CASE WHEN log."statusCode" >= 400 AND log."statusCode" < 500 THEN 1 ELSE 0 END)', 'int'),
        'count4xx',
      )
      .addSelect(
        databaseCast('SUM(CASE WHEN log."statusCode" >= 500 AND log."statusCode" < 600 THEN 1 ELSE 0 END)', 'int'),
        'count5xx',
      )
      .addSelect(databaseCast('COUNT(*)', 'int'), 'totalCount')
      .where('log.createdAt >= :since', { since });

    if (query.statusCode !== undefined) {
      qb.andWhere('log."statusCode" = :statusCode', { statusCode: query.statusCode });
    }

    qb.groupBy('log.path')
      .having('COUNT(*) >= :minCount', { minCount })
      .orderBy('"totalCount"', 'DESC')
      .limit(limit);

    const raw = await qb.getRawMany<{
      path: string;
      count2xx: string;
      count3xx: string;
      count4xx: string;
      count5xx: string;
      totalCount: string;
    }>();

    return raw.map((r) => {
      const total = Number(r.totalCount);
      const errorCount = Number(r.count4xx || 0) + Number(r.count5xx || 0);
      return {
        path: r.path,
        count2xx: Number(r.count2xx),
        count3xx: Number(r.count3xx),
        count4xx: Number(r.count4xx),
        count5xx: Number(r.count5xx),
        totalCount: total,
        errorRate: total > 0 ? parseFloat(((errorCount / total) * 100).toFixed(2)) : 0,
      };
    });
  }

  async getDownloadStats(query: DateRangeQueryDto) {
    let since: Date;
    if (query.startDate) {
      since = new Date(query.startDate);
    } else {
      since = parseTimeRange(query.timeRange || '24h');
    }

    // 下载总量
    const [downloadStats] = await this.accessLogRepository
      .createQueryBuilder('fal')
      .select([
        `${databaseCast('COUNT(*)', 'int')} as "totalDownloads"`,
        `${databaseCast('COALESCE(SUM(fal."responseSize"), 0)', 'bigint')} as "totalBandwidth"`,
      ])
      .where('fal.action = :action', { action: 'download' })
      .andWhere('fal.createdAt >= :since', { since })
      .getRawMany<{ totalDownloads: string; totalBandwidth: string }>();

    // 下载趋势（按小时聚合）
    const trendRaw = await this.accessLogRepository
      .createQueryBuilder('fal')
      .select(databaseDateBucket('fal.createdAt', 'hour'), 'time')
      .addSelect(databaseCast('COUNT(*)', 'int'), 'count')
      .where('fal.action = :action', { action: 'download' })
      .andWhere('fal.createdAt >= :since', { since })
      .groupBy('time')
      .orderBy('time', 'ASC')
      .getRawMany<{ time: string; count: string }>();

    // Top 下载者（按 IP）
    const topDownloadersRaw = await this.accessLogRepository
      .createQueryBuilder('fal')
      .select('fal.ip', 'ip')
      .addSelect(databaseCast('COUNT(*)', 'int'), 'count')
      .addSelect(databaseCast('COALESCE(SUM(fal."responseSize"), 0)', 'bigint'), 'bandwidth')
      .where('fal.action = :action', { action: 'download' })
      .andWhere('fal.createdAt >= :since', { since })
      .groupBy('fal.ip')
      .orderBy('count', 'DESC')
      .limit(20)
      .getRawMany<{ ip: string; count: string; bandwidth: string }>();

    return {
      totalDownloads: Number(downloadStats?.totalDownloads || 0),
      totalBandwidth: downloadStats?.totalBandwidth || '0',
      trend: trendRaw.map((r) => ({
        time: r.time,
        count: Number(r.count),
      })),
      topDownloaders: topDownloadersRaw.map((r) => ({
        ip: r.ip,
        count: Number(r.count),
        bandwidth: r.bandwidth,
      })),
    };
  }

  async getAbnormalIps(query: AbnormalIpsQueryDto) {
    const since = parseTimeRange(query.timeRange || '24h');
    const limit = query.limit || 20;
    const minRequests = query.minRequests || 100;
    const sortBy = query.sortBy || 'requestCount';

    const raw = await this.accessLogRepo
      .createQueryBuilder('log')
      .select('log.ip', 'ip')
      .addSelect(databaseCast('COUNT(*)', 'int'), 'requestCount')
      .addSelect(
        databaseCast('SUM(CASE WHEN log."statusCode" >= 400 THEN 1 ELSE 0 END)', 'int'),
        'errorCount',
      )
      .addSelect(databaseCast('COALESCE(SUM(log."responseSize"), 0)', 'bigint'), 'bandwidth')
      .addSelect(databaseCast('COUNT(DISTINCT log.path)', 'int'), 'uniquePaths')
      .where('log.createdAt >= :since', { since })
      .groupBy('log.ip')
      .having('COUNT(*) >= :minCount', { minCount: minRequests })
      .orderBy(sortBy === 'errorRate'
        ? 'SUM(CASE WHEN log."statusCode" >= 400 THEN 1 ELSE 0 END) * 1.0 / COUNT(*)'
        : sortBy === 'bandwidth' ? '"bandwidth"' : '"requestCount"',
        'DESC')
      .limit(limit)
      .getRawMany<{
        ip: string;
        requestCount: string;
        errorCount: string;
        bandwidth: string;
        uniquePaths: string;
      }>();

    return raw.map((r) => {
      const requestCount = Number(r.requestCount);
      const errorCount = Number(r.errorCount);
      const errorRate = requestCount > 0
        ? parseFloat(((errorCount / requestCount) * 100).toFixed(2))
        : 0;
      const uniquePaths = Number(r.uniquePaths);

      let riskLevel: string;
      if (errorRate >= 50 || requestCount >= 10000) {
        riskLevel = 'critical';
      } else if (errorRate >= 30 || requestCount >= 5000) {
        riskLevel = 'high';
      } else if (errorRate >= 10 || requestCount >= 1000) {
        riskLevel = 'medium';
      } else {
        riskLevel = 'low';
      }

      return {
        ip: r.ip,
        requestCount,
        errorRate,
        bandwidth: r.bandwidth,
        uniquePaths,
        riskLevel,
      };
    });
  }

  async getBanStats() {
    const [
      [banCounts],
      recentBans,
      banHistory,
      unbanCount,
    ] = await Promise.all([
      this.bannedIPRepository
        .createQueryBuilder('b')
        .select([
          `${databaseCast('COUNT(*)', 'int')} as "totalBanned"`,
          `${databaseCast('SUM(CASE WHEN b.unbannedAt IS NOT NULL THEN 1 ELSE 0 END)', 'int')} as "historicalBans"`,
          `${databaseCast(`SUM(CASE WHEN b.unbannedAt IS NULL AND (b.isPermanent = true OR b.expiresAt > ${databaseCurrentTimestamp()}) THEN 1 ELSE 0 END)`, 'int')} as "activeBans"`,
          `${databaseCast('SUM(CASE WHEN b.unbannedAt IS NULL AND b.isPermanent = true THEN 1 ELSE 0 END)', 'int')} as "permanentBans"`,
        ])
        .getRawMany<{ totalBanned: string; historicalBans: string; activeBans: string; permanentBans: string }>(),
      this.bannedIPRepository
        .createQueryBuilder('b')
        .select(['b.ip', 'b.reason', 'b.isPermanent', 'b.createdAt', 'b.expiresAt'])
        .where('b.unbannedAt IS NULL')
        .orderBy('b.createdAt', 'DESC')
        .limit(20)
        .getRawMany<{ b_ip: string; b_reason: string | null; b_isPermanent: boolean; b_createdAt: Date; b_expiresAt: Date | null }>(),
      this.bannedIPRepository
        .createQueryBuilder('b')
        .select(['b.ip', 'b.reason', 'b.isPermanent', 'b.createdAt', 'b.unbannedAt'])
        .where('b.unbannedAt IS NOT NULL')
        .orderBy('b.unbannedAt', 'DESC')
        .limit(20)
        .getRawMany<{ b_ip: string; b_reason: string | null; b_isPermanent: boolean; b_createdAt: Date; b_unbannedAt: Date }>(),
      this.auditLogRepo
        .createQueryBuilder('a')
        .where('a.action = :action', { action: 'ip_unban' })
        .getCount(),
    ]);

    const permanentBans = Number(banCounts?.permanentBans || 0);
    const activeBans = Number(banCounts?.activeBans || 0);
    const totalBanned = Number(banCounts?.totalBanned || 0);
    const historicalBans = Number(banCounts?.historicalBans || 0);
    const unbanTotal = totalBanned + unbanCount;
    const unbanRatio = unbanTotal > 0
      ? parseFloat(((unbanCount / unbanTotal) * 100).toFixed(2))
      : 0;

    return {
      totalBanned,
      activeBans,
      permanentBans,
      temporaryBans: activeBans - permanentBans,
      historicalBans,
      recentBans: recentBans.map((r) => ({
        ip: r.b_ip,
        reason: r.b_reason || null,
        isPermanent: r.b_isPermanent,
        createdAt: r.b_createdAt,
        expiresAt: r.b_expiresAt,
      })),
      banHistory: banHistory.map((r) => ({
        ip: r.b_ip,
        reason: r.b_reason || null,
        isPermanent: r.b_isPermanent,
        createdAt: r.b_createdAt,
        unbannedAt: r.b_unbannedAt,
      })),
      unbanRatio,
    };
  }

  // ==================== Phase 2: 来源分析 ====================

  async getRefererAnalysis(query: RefererAnalysisQueryDto) {
    const since = parseTimeRange(query.timeRange || '7d');

    const raw = await databaseRawQuery(this.accessLogRepo.manager,
      `SELECT referer, ${databaseCast('COUNT(*)', 'int')} as count
       FROM access_logs
       WHERE "createdAt" >= $1 AND referer IS NOT NULL AND referer != ''
       GROUP BY referer
       ORDER BY count DESC
       LIMIT 200`,
      [since],
    ) as { referer: string; count: number }[];

    const total = raw.reduce((sum, r) => sum + r.count, 0);

    // 分类规则
    const searchDomains = ['google.com', 'bing.com', 'baidu.com', 'sogou.com', 'yandex.com', 'duckduckgo.com'];
    const socialDomains = ['facebook.com', 'twitter.com', 'x.com', 'linkedin.com', 't.me', 'reddit.com', 'weibo.com', 'zhihu.com'];
    const siteDomain = process.env.APP_URL ? new URL(process.env.APP_URL).hostname : '';

    const categories = new Map<string, number>();
    categories.set('搜索引擎', 0);
    categories.set('社交媒体', 0);
    categories.set('直接访问', 0);
    categories.set('本站内链', 0);
    categories.set('外部网站', 0);

    // Add direct access count
    const directResult = await databaseRawQuery(this.accessLogRepo.manager,
      `SELECT ${databaseCast('COUNT(*)', 'int')} as count FROM access_logs
       WHERE "createdAt" >= $1 AND (referer IS NULL OR referer = '')`,
      [since],
    );
    const directCount = directResult[0]?.count || 0;
    categories.set('直接访问', directCount);

    const totalWithDirect = total + directCount;

    // Categorize referers
    for (const r of raw) {
      let hostname = '';
      try { hostname = new URL(r.referer).hostname.replace(/^www\./, '').toLowerCase(); } catch { continue; }

      if (searchDomains.some((d) => hostname.includes(d))) {
        categories.set('搜索引擎', (categories.get('搜索引擎') || 0) + r.count);
      } else if (socialDomains.some((d) => hostname.includes(d))) {
        categories.set('社交媒体', (categories.get('社交媒体') || 0) + r.count);
      } else if (siteDomain && hostname.includes(siteDomain)) {
        categories.set('本站内链', (categories.get('本站内链') || 0) + r.count);
      } else {
        categories.set('外部网站', (categories.get('外部网站') || 0) + r.count);
      }
    }

    // Extract search keywords
    const keywords = new Map<string, number>();
    for (const r of raw) {
      try {
        const url = new URL(r.referer);
        let keyword = '';
        const host = url.hostname.replace(/^www\./, '').toLowerCase();
        if (host.includes('google.com')) {
          keyword = url.searchParams.get('q') || '';
        } else if (host.includes('baidu.com')) {
          keyword = url.searchParams.get('wd') || '';
        } else if (host.includes('bing.com')) {
          keyword = url.searchParams.get('q') || '';
        }
        if (keyword) {
          keywords.set(keyword, (keywords.get(keyword) || 0) + r.count);
        }
      } catch { /* ignore parse errors */ }
    }

    const topKeywords = Array.from(keywords.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([keyword, count]) => ({ keyword, count }));

    return {
      categories: Array.from(categories.entries()).map(([name, count]) => ({
        name,
        count,
        percentage: totalWithDirect > 0
          ? parseFloat(((count / totalWithDirect) * 100).toFixed(2))
          : 0,
      })),
      topReferers: raw.slice(0, 20).map((r) => ({
        referer: r.referer,
        count: r.count,
      })),
      topKeywords: topKeywords.length > 0 ? topKeywords : undefined,
    };
  }

  async getUserAgentAnalysis(query: UserAgentAnalysisQueryDto) {
    const since = parseTimeRange(query.timeRange || '7d');
    const topN = query.topN || 500;

    const raw = await databaseRawQuery(this.accessLogRepo.manager,
      `SELECT "userAgent", ${databaseCast('COUNT(*)', 'int')} as count
       FROM access_logs
       WHERE "createdAt" >= $1 AND "userAgent" IS NOT NULL AND "userAgent" != ''
       GROUP BY "userAgent"
       ORDER BY count DESC
       LIMIT $2`,
      [since, topN],
    ) as { userAgent: string; count: number }[];

    const parser = new UAParser();
    const total = raw.reduce((sum, r) => sum + r.count, 0);

    // Aggregate browsers
    const browserMap = new Map<string, { count: number; versions: Map<string, number> }>();
    const osMap = new Map<string, { count: number; versions: Map<string, number> }>();
    const deviceMap = new Map<string, number>();

    for (const r of raw) {
      try {
        parser.setUA(r.userAgent);
        const ua = parser.getResult();

        // Browser
        const browserName = ua.browser.name || 'Other';
        const browserVersion = ua.browser.version || 'Unknown';
        const browserKey = `${browserName}|${browserVersion}`;
        if (!browserMap.has(browserKey)) {
          browserMap.set(browserKey, { count: 0, versions: new Map() });
        }
        const b = browserMap.get(browserKey)!;
        b.count += r.count;
        b.versions.set(browserVersion, (b.versions.get(browserVersion) || 0) + r.count);

        // OS
        const osName = ua.os.name || 'Other';
        const osVersion = ua.os.version || 'Unknown';
        const osKey = `${osName}|${osVersion}`;
        if (!osMap.has(osKey)) {
          osMap.set(osKey, { count: 0, versions: new Map() });
        }
        const o = osMap.get(osKey)!;
        o.count += r.count;
        o.versions.set(osVersion, (o.versions.get(osVersion) || 0) + r.count);

        // Device
        const deviceType = ua.device.type || (r.userAgent.toLowerCase().includes('bot') ? 'bot' : 'desktop');
        deviceMap.set(deviceType, (deviceMap.get(deviceType) || 0) + r.count);
      } catch { /* ignore parse errors */ }
    }

    const browsers = Array.from(browserMap.entries())
      .map(([key, v]) => {
        const [name, version] = key.split('|');
        return { name, version, count: v.count, percentage: parseFloat(((v.count / total) * 100).toFixed(2)) };
      })
      .sort((a, b) => b.count - a.count)
      .slice(0, 20);

    const os = Array.from(osMap.entries())
      .map(([key, v]) => {
        const [name, version] = key.split('|');
        return { name, version, count: v.count, percentage: parseFloat(((v.count / total) * 100).toFixed(2)) };
      })
      .sort((a, b) => b.count - a.count)
      .slice(0, 20);

    const devices = Array.from(deviceMap.entries())
      .map(([type, count]) => ({ type, count, percentage: parseFloat(((count / total) * 100).toFixed(2)) }))
      .sort((a, b) => b.count - a.count);

    return {
      browsers,
      os,
      devices,
      topUserAgents: raw.slice(0, 30).map((r) => ({
        userAgent: r.userAgent.substring(0, 200),
        count: r.count,
      })),
    };
  }

  // ==================== Phase 3: 活动与消耗分析 ====================

  async getBandwidthAnalysis(query: BandwidthQueryDto) {
    const since = parseTimeRange(query.timeRange || '24h');
    const limit = query.limit || 20;

    const [topFilesRaw, topIpsRaw, trendRaw] = await Promise.all([
      // Top files by bandwidth
      this.accessLogRepository
        .createQueryBuilder('fal')
        .leftJoin(File, 'f', 'f.id = fal.fileId')
        .select('f.id', 'fileId')
        .addSelect('f."originalName"', 'fileName')
        .addSelect('f."mimeType"', 'mimeType')
        .addSelect(databaseCast('SUM(COALESCE(NULLIF(fal."responseSize", 0), f."size"))', 'bigint'), 'totalBandwidth')
        .addSelect(databaseCast('COUNT(*)', 'int'), 'accessCount')
        .where('fal.createdAt >= :since', { since })
        .andWhere('f."isDeleted" = false')
        .groupBy('f.id, f."originalName", f."mimeType"')
        .orderBy('"totalBandwidth"', 'DESC')
        .addOrderBy('f.id', 'ASC')
        .limit(limit)
        .getRawMany<{
          fileId: string;
          fileName: string;
          mimeType: string;
          totalBandwidth: string;
          accessCount: string;
        }>(),
      // Top IPs by bandwidth
      this.accessLogRepository
        .createQueryBuilder('fal')
        .leftJoin(File, 'f', 'f.id = fal.fileId')
        .select('fal.ip', 'ip')
        .addSelect(databaseCast('SUM(COALESCE(NULLIF(fal."responseSize", 0), f.size))', 'bigint'), 'bandwidth')
        .addSelect(databaseCast('COUNT(*)', 'int'), 'requestCount')
        .where('fal.createdAt >= :since', { since })
        .groupBy('fal.ip')
        .orderBy('"bandwidth"', 'DESC')
        .limit(20)
        .getRawMany<{ ip: string; bandwidth: string; requestCount: string }>(),
      // Bandwidth trend (hourly)
      this.accessLogRepository
        .createQueryBuilder('fal')
        .leftJoin(File, 'f', 'f.id = fal.fileId')
        .select(databaseDateBucket('fal.createdAt', 'hour'), 'time')
        .addSelect(databaseCast('SUM(COALESCE(NULLIF(fal."responseSize", 0), f.size))', 'bigint'), 'bandwidth')
        .where('fal.createdAt >= :since', { since })
        .groupBy('time')
        .orderBy('time', 'ASC')
        .getRawMany<{ time: string; bandwidth: string }>(),
    ]);

    return {
      topFiles: topFilesRaw.map((r) => ({
        fileId: r.fileId,
        fileName: r.fileName,
        mimeType: r.mimeType,
        totalBandwidth: r.totalBandwidth,
        accessCount: Number(r.accessCount),
      })),
      topIps: topIpsRaw.map((r) => ({
        ip: r.ip,
        bandwidth: r.bandwidth,
        requestCount: Number(r.requestCount),
      })),
      trend: trendRaw.map((r) => ({
        time: r.time,
        bandwidth: r.bandwidth,
      })),
    };
  }

  async getFileTypeStats(_query: FileTypeQueryDto) {
    // 使用 SQL GROUP BY 在数据库侧完成分类与聚合，避免将全部文件加载进内存
    // （原实现 getRawMany 全量加载后逐条分类，数十万文件易 OOM）
    const mimeType = `LOWER(COALESCE(f."mimeType", ''))`;
    const documentPredicate = getDatabaseType() === 'sqlite'
      ? `(${mimeType} LIKE '%pdf%' OR ${mimeType} LIKE '%document%' OR ${mimeType} LIKE '%spreadsheet%' OR ${mimeType} LIKE '%presentation%' OR ${mimeType} LIKE '%text%' OR ${mimeType} LIKE '%msword%' OR ${mimeType} LIKE '%officedocument%' OR ${mimeType} LIKE '%opendocument%')`
      : `${mimeType} ~ '(pdf|document|spreadsheet|presentation|text|msword|officedocument|opendocument)'`;
    const archivePredicate = getDatabaseType() === 'sqlite'
      ? `(${mimeType} LIKE '%zip%' OR ${mimeType} LIKE '%rar%' OR ${mimeType} LIKE '%7z%' OR ${mimeType} LIKE '%tar%' OR ${mimeType} LIKE '%gz%' OR ${mimeType} LIKE '%compress%' OR ${mimeType} LIKE '%archive%')`
      : `${mimeType} ~ '(zip|rar|7z|tar|gz|compress|archive)'`;
    const rows = await this.fileRepository
      .createQueryBuilder('f')
      .select(
        `CASE
           WHEN ${mimeType} LIKE 'image/%' THEN '图片'
           WHEN ${mimeType} LIKE 'video/%' THEN '视频'
           WHEN ${mimeType} LIKE 'audio/%' THEN '音频'
           WHEN ${documentPredicate} THEN '文档'
           WHEN ${archivePredicate} THEN '压缩包'
           ELSE '其他'
         END`,
        'category',
      )
      .addSelect('COUNT(*)', 'fileCount')
      .addSelect('COALESCE(SUM(f.size), 0)', 'totalSize')
      .where('f."isDeleted" = false')
      .groupBy('category')
      .getRawMany<{ category: string; fileCount: string; totalSize: string }>();

    // 固定分类顺序（含零计数分类），与原实现的输出结构保持一致
    const categoryOrder = ['图片', '视频', '音频', '文档', '压缩包', '其他'];
    const byCategory = new Map<string, { fileCount: number; totalSize: bigint }>();
    let totalSize = BigInt(0);

    for (const r of rows) {
      const size = BigInt(r.totalSize || '0');
      byCategory.set(r.category, {
        fileCount: Number(r.fileCount) || 0,
        totalSize: size,
      });
      totalSize += size;
    }

    const categories = categoryOrder.map((name) => {
      const c = byCategory.get(name) || { fileCount: 0, totalSize: BigInt(0) };
      return {
        name,
        fileCount: c.fileCount,
        totalSize: c.totalSize.toString(),
        percentage: totalSize > BigInt(0)
          ? parseFloat(((Number(c.totalSize) / Number(totalSize)) * 100).toFixed(2))
          : 0,
      };
    });

    return { categories };
  }

  async getUserActivityStats(query: DateRangeQueryDto) {
    let since: Date;
    if (query.startDate) {
      since = new Date(query.startDate);
    } else {
      since = parseTimeRange(query.timeRange || '24h');
    }

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000);
    const monthAgo = new Date(Date.now() - 30 * 24 * 3600 * 1000);

    const [dauResult, wauResult, mauResult, newUsersResult, topUsersRaw] = await Promise.all([
      this.accessLogRepo
        .createQueryBuilder('log')
        .select('COUNT(DISTINCT log.ip)', 'count')
        .where('log.createdAt >= :today', { today: todayStart })
        .getRawOne<{ count: string }>(),
      this.accessLogRepo
        .createQueryBuilder('log')
        .select('COUNT(DISTINCT log.ip)', 'count')
        .where('log.createdAt >= :weekAgo', { weekAgo })
        .getRawOne<{ count: string }>(),
      this.accessLogRepo
        .createQueryBuilder('log')
        .select('COUNT(DISTINCT log.ip)', 'count')
        .where('log.createdAt >= :monthAgo', { monthAgo })
        .getRawOne<{ count: string }>(),
      this.userRepository
        .createQueryBuilder('u')
        .select('COUNT(*)', 'count')
        .where('u.createdAt >= :since', { since })
        .getRawOne<{ count: string }>(),
      this.accessLogRepo
        .createQueryBuilder('log')
        .select('log.userId', 'userId')
        .addSelect('log.ip', 'ip')
        .addSelect(databaseCast('COUNT(*)', 'int'), 'requestCount')
        .addSelect('MAX(log.createdAt)', 'lastSeen')
        .where('log.createdAt >= :since', { since })
        .andWhere('log.userId IS NOT NULL')
        .groupBy('log.userId, log.ip')
        .orderBy('"requestCount"', 'DESC')
        .limit(20)
        .getRawMany<{ userId: string; ip: string; requestCount: string; lastSeen: string }>(),
    ]);

    return {
      dau: Number(dauResult?.count || 0),
      wau: Number(wauResult?.count || 0),
      mau: Number(mauResult?.count || 0),
      newUsers: Number(newUsersResult?.count || 0),
      topActiveUsers: topUsersRaw.map((r) => ({
        userId: r.userId,
        ip: r.ip,
        requestCount: Number(r.requestCount),
        lastSeen: r.lastSeen,
      })),
    };
  }
}
