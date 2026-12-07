import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { SharePreviewSession } from '../common/entities/share-preview-session.entity';
import { ShareLink, ShareLinkStatus } from '../common/entities/share-link.entity';
import { databaseQuery, getDatabaseType } from '../database/database-types';

/** 预览会话窗口：与 access JWT 5 分钟有效期对齐 */
const PREVIEW_SESSION_WINDOW_MS = 5 * 60 * 1000;
/** 每次消费尝试时触发的过期清理概率（1/50），限制请求路径开销 */
const PRUNE_CHANCE = 50;
/** 单次批量清理条数上限 */
const PRUNE_BATCH_LIMIT = 200;

/**
 * 服务端分享预览会话（C-03 修复核心）。
 *
 * 替代 ShareService 内进程级 `previewSessions` Map：
 * - 会话外置到 PostgreSQL，唯一约束 (shareLinkId, fileId, visitorHash) 保证多实例原子性；
 * - 分享行锁与事务串行化「会话确认 + 额度消费」：
 *   并发首访在同一分享行上排队，后续请求读取已提交会话后幂等免扣；
 * - 首次成功返回文件字节前必须完成会话确认，同会话后续 Range / 重连幂等免扣；
 * - 会话过期后再次预览视为新会话，重新扣次。
 */
@Injectable()
export class SharePreviewSessionService {
  private readonly logger = new Logger(SharePreviewSessionService.name);
  private sinceLastPrune = 0;
  private sqliteChain: Promise<void> = Promise.resolve();

  constructor(
    @InjectRepository(SharePreviewSession)
    private readonly sessionRepo: Repository<SharePreviewSession>,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * 消费一次分享预览访问：
   * - 返回 'consumed' 与窗口的 expiresAt：本次为首访（创建或续期会话并扣次）。
   * - 返回 'idempotent'：同访客同窗口内已有有效会话，幂等免扣。
   * - 返回 'exhausted'：额度已耗尽（会话已回滚，不落库）。
   *
   * 首次返回文件字节之前调用；调用失败/耗尽时上层必须拒绝输出任何字节。
   *
   * @param link 已通过可用性/密码/归属校验的分享链接
   * @param fileId 目标文件 ID
   * @param visitorHash 访客会话标识（高熵 Cookie）的 sha256 摘要
   */
  async consumePreviewAccess(
    link: ShareLink,
    fileId: string,
    visitorHash: string,
  ): Promise<{ status: 'consumed'; expiresAt: Date } | { status: 'idempotent' | 'exhausted' }> {
    // 低频触发过期清理（走 expiresAt 索引，分批删除，禁止请求路径全表扫描）
    if (++this.sinceLastPrune >= PRUNE_CHANCE) {
      this.sinceLastPrune = 0;
      this.pruneExpired().catch((err) =>
        this.logger.warn(`预览会话过期清理失败: ${(err as Error).message}`),
      );
    }

    const consume = () => this.dataSource.transaction(async (manager) => {
      const links = manager.getRepository(ShareLink);
      // 锁住分享行后，再确认会话与扣次。并发重试不得看到“会话已建但尚未扣次”。
      const current = await links.findOne({
        where: { id: link.id, isDeleted: false },
        ...(this.dataSource.options.type === 'postgres'
          ? { lock: { mode: 'pessimistic_write' as const } } : {}),
      });
      const now = Date.now();
      const expiresAt = new Date(now + PREVIEW_SESSION_WINDOW_MS);
      if (!current || current.status === ShareLinkStatus.DISABLED) {
        throw new NotFoundException('分享已取消或不可用');
      }
      if (current.expiresIn && current.expiresStartAt
        && current.expiresStartAt.getTime() + current.expiresIn * 3600000 <= now) {
        throw new NotFoundException('分享已过期');
      }
      const sessions = manager.getRepository(SharePreviewSession);
      const identity = { shareLinkId: link.id, fileId, visitorHash };
      const existing = await sessions.findOne({ where: identity });
      if (existing?.consumed && existing.expiresAt.getTime() > now) {
        // 命中即登记：leader 取流失败退款时据此放弃退款，否则会抹掉本次已消费的额度。
        await sessions.increment(identity, 'hitCount', 1);
        return { status: 'idempotent' } as const;
      }

      const updated = await links.createQueryBuilder()
        .update(ShareLink)
        .set({ currentAccessCount: () => '"currentAccessCount" + 1' })
        .where('id = :id', { id: link.id })
        .andWhere('"isDeleted" = false')
        .andWhere('("maxAccessCount" < 0 OR "currentAccessCount" < "maxAccessCount")')
        .execute();
      if (!updated.affected) return { status: 'exhausted' } as const;

      // save 不依赖驱动特定的 QueryBuilder.returning；失败时额度与会话一并回滚。
      // 续期沿用会话行，幂等命中次数从本次新扣次开始统计。
      await sessions.save(sessions.create({ ...existing, ...identity, consumed: true, expiresAt, hitCount: 0 }));
      return { status: 'consumed', expiresAt } as const;
    });
    if (this.dataSource.options.type !== 'better-sqlite3') return consume();
    return this.serialized(consume);
  }

  /** sqlite3 共用单连接，禁止本服务并发开启嵌套事务；跨进程仍由 SQLite 写锁保护。 */
  private async serialized<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.sqliteChain;
    let release!: () => void;
    this.sqliteChain = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * 取流失败时退还一次额度：**删会话与退计数同事务**，仅退回本次扣次且未被幂等命中的窗口。
   *
   * 两条不变量：
   * - 会话落库即代表「该访客已消费过」，后续同指纹请求命中 idempotent 免扣。只退计数不删会话
   *   ＝「退钱但保留已消费凭证」，攻击者用一次必然失败的请求骗退款，之后整个窗口零计数无限下载。
   * - leader 扣次后会话即已提交，并发 follower 可能已凭该会话取流成功；此时退款会抹掉 follower
   *   已消费的额度（hitCount > 0），同样构成零计数绕过。
   *
   * 会话删除失败时整个事务回滚，**绝不退计数**。会话不存在（并发退款/已过期清理）时不退，
   * 避免重复退款。两种情况都宁可少退，不可多退。
   *
   * @returns 是否真的退还了一次额度
   */
  async refundConsumedSession(
    shareLinkId: string,
    fileId: string,
    visitorHash: string,
    expiresAt: Date,
  ): Promise<boolean> {
    const refund = () => this.dataSource.transaction(async (manager) => {
      const links = manager.getRepository(ShareLink);
      // 与 consumePreviewAccess 同一把分享行锁：退款与幂等命中串行化，不存在免费窗口。
      const current = await links.findOne({
        where: { id: shareLinkId },
        ...(this.dataSource.options.type === 'postgres'
          ? { lock: { mode: 'pessimistic_write' as const } } : {}),
      });
      if (!current) return false;

      const sessions = manager.getRepository(SharePreviewSession);
      // 迟到的失败可能与续期交错。expiresAt 标识当初扣次的窗口。
      const identity = { shareLinkId, fileId, visitorHash, expiresAt };
      const existing = await sessions.findOne({ where: identity });
      if (!existing || existing.hitCount > 0) return false;

      const removed = await sessions.delete(identity);
      if (!removed.affected) return false;

      await links.createQueryBuilder()
        .update(ShareLink)
        .set({ currentAccessCount: () => '"currentAccessCount" - 1' })
        .where('id = :id', { id: shareLinkId })
        .andWhere('"currentAccessCount" > 0')
        .execute();
      return true;
    });
    if (this.dataSource.options.type !== 'better-sqlite3') return refund();
    return this.serialized(refund);
  }

  /**
   * 分批清理过期会话（按 expiresAt 索引，上限 PRUNE_BATCH_LIMIT）。
   * 供请求路径低频触发与运维脚本共用；不做全表扫描。
   */
  async pruneExpired(limit = PRUNE_BATCH_LIMIT): Promise<number> {
    const now = new Date();
    const [sub, parameters] = this.sessionRepo
      .createQueryBuilder()
      .select('id')
      .where('"expiresAt" < :now', { now })
      .orderBy('"expiresAt"', 'ASC')
      .limit(limit)
      .getQueryAndParameters();
    // G5-05：sub 查询含 $1 占位符，必须把参数一并传入，
    // 否则 PostgreSQL 会因参数缺失报错，被 catch 吞掉后过期会话永不清理。
    // PERF-B-102：删除计数必须经 databaseQuery + RETURNING 按返回行数统计——
    // PG 的 DELETE 返回 [rows, count] 元组，affected 归一化后被丢弃；SQLite 下原
    // result[1] 恒为 undefined → 清理计数恒为 0（不可观测）。两方言统一按返回行数统计。
    const prunedRows = await databaseQuery<Array<{ id: string }>>(
      this.sessionRepo.manager,
      `DELETE FROM "share_preview_sessions" WHERE "id" IN (${sub}) RETURNING "id"`,
      parameters,
      getDatabaseType(),
    );
    return Array.isArray(prunedRows) ? prunedRows.length : 0;
  }
}
