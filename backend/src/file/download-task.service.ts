import { BadRequestException, Injectable, Logger, NotFoundException, OnApplicationShutdown, OnModuleInit, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { FileCacheService } from './file-cache.service';
import { DownloadTask } from '../common/entities/download-task.entity';
import {
  DOWNLOAD_ERROR_CODES,
  DownloadResourceException,
  type DownloadQueueReason,
  type DownloadReservation,
} from './download-resource-coordinator.service';
import { PeriodicTaskRegistry } from '../jobs/periodic-task.registry';

/**
 * 下载任务服务（两阶段下载的第一阶段）
 *
 * 目的：把"能不能立刻下载"从原始下载 GET 上剥离出来，让前端在点击后立刻拿到
 * 真实的排队原因、近似队列位置与建议重试间隔，而不是让浏览器干等首字节。
 *
 * 设计说明：
 * - 任务**持有真实资源**：可立即准入时同步持有磁盘预约（`tryReserveDownloadNow`），
 *   需要等待时以异步 `reserve()` 进入真实 FIFO 队列；不再只做只读探测，
 *   否则"已排队"并不保证正文请求能拿到资源（历史上会出现排到队首后正文仍被抢占）。
 * - 任务仍**不持有流**：最终传输由既有下载端点（cookie 鉴权的同源 URL）完成，
 *   因此不引入第二套取流路径，也不影响访问计数与 Range 语义。
 * - **短时票据 + 原子消费**：资源就绪时签发一次性票据（追加在 `downloadUrl` 上），
 *   正文 GET 携带 `?taskTicket=` 时消费票据并把预约交接给该请求（`handOffToSession`），
 *   使正文请求的 `reserve()` 直接采用已持有的预约、不再重新排队。
 * - 结构性不可行（完整暂存放不下）时任务**立即变为可下载**并标记 `mode: 'direct'`：
 *   真实下载会降级为有界直通；历史缺陷是此时仍停在 `queued`，前端会一直轮询到过期。
 * - 任务状态以内存为权威（与仓库"只支持单后端实例"的约束一致），同时落库一份最终状态：
 *   重启时把遗留的非终态任务标记为过期，避免前端拿旧 taskId 无限轮询；过期记录定时清理。
 */
export type DownloadTaskStatus = 'pending' | 'queued' | 'streamable' | 'cancelled' | 'expired';

/** 传输模式：走正式缓存/临时暂存，或结构性不可行时的有界直通 */
export type DownloadTaskMode = 'cache' | 'direct';

export interface DownloadTaskView {
  taskId: string;
  status: DownloadTaskStatus;
  /** 排队原因：磁盘 / 上游回源 / 服务器负载（含缓存容量饱和） */
  queueReason?: DownloadQueueReason;
  /** 近似队列位置（1 = 队首） */
  queuePosition?: number;
  /** 建议的重试间隔（毫秒） */
  retryAfterMs?: number;
  expectedSize: number;
  /**
   * 可以开始下载时给出的目标地址（同一授权域、同源 cookie 鉴权）。
   * 资源就绪时会带上一次性 `taskTicket`，正文请求凭它原子采用已持有的预约。
   */
  downloadUrl?: string;
  /** 一次性票据（仅资源就绪时给出；正文请求消费后失效） */
  ticket?: string;
  /** 票据过期时间（ISO 字符串） */
  ticketExpiresAt?: string;
  /** 传输模式：cache（缓存/临时暂存）或 direct（有界直通，不占本地缓存） */
  mode?: DownloadTaskMode;
  expiresAt: string;
  errorCode?: string;
  message?: string;
}

export interface CreateDownloadTaskInput {
  /** 归属键：`user:<id>` / `share:<摘要>`；用于防止跨用户读取任务状态 */
  ownerKey: string;
  /** 业务文件 id（同时作为缓存键） */
  fileId: string;
  contentVersion?: string | number;
  expectedSize: number;
  /** 最终下载地址（由调用方在完成权限校验后给出） */
  downloadUrl: string;
  /** 该任务是否会计入正式缓存逻辑容量 */
  countsTowardCache: boolean;
}

interface DownloadTaskRecord {
  id: string;
  ownerKey: string;
  fileId: string;
  contentVersion?: string | number;
  expectedSize: number;
  downloadUrl: string;
  countsTowardCache: boolean;
  status: DownloadTaskStatus;
  queueReason?: DownloadQueueReason;
  queuePosition?: number;
  retryAfterMs?: number;
  errorCode?: string;
  message?: string;
  mode?: DownloadTaskMode;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  /** 已落库的状态快照（`status:queueReason:errorCode`），避免轮询期间反复写库 */
  persisted?: string;
  /** 任务真实持有的磁盘预约（资源就绪后由票据交接给正文请求） */
  reservation?: DownloadReservation;
  /** 等待预约时用于取消（任务取消 / 过期 / 服务关闭） */
  abortController?: AbortController;
  /** 一次性票据；正文请求消费后清空 */
  ticket?: string;
  ticketExpiresAt?: number;
  /** 预约是否已交接给正文请求（交接后不再撤销，取消也不再影响该次传输） */
  handedOff?: boolean;
  /** 异步排队申请预约进行中，避免创建/轮询重复入队 */
  reservationPending?: boolean;
  /** 所属延迟批次（仅进程内调度，不落库） */
  batchId?: string;
}

interface DeferredBatchRecord {
  id: string;
  ownerKey: string;
  taskIds: Set<string>;
  createdAt: number;
  expiresAt: number;
}

export interface DeferredBatchCreateResult {
  batchId: string;
  views: DownloadTaskView[];
}

/** 任务状态过期检查间隔（同时回收过期记录） */
const SWEEP_INTERVAL_MS = 60_000;
/** 票据有效期：也是正文请求采用交接预约的上限（与协调器 HANDOFF_TTL_MS 对齐） */
const TASK_TICKET_TTL_MS = 120_000;

@Injectable()
export class DownloadTaskService implements OnApplicationShutdown, OnModuleInit {
  private readonly logger = new Logger(DownloadTaskService.name);
  private readonly tasks = new Map<string, DownloadTaskRecord>();
  /** 票据索引：ticket → taskId（原子消费时立即删除） */
  private readonly ticketIndex = new Map<string, string>();
  /** pending 批次：同一 owner 仅允许一个仍有未激活任务的批次 */
  private readonly pendingBatches = new Map<string, DeferredBatchRecord>();
  /** 正在执行“限流校验 + 激活”的 taskId：阻止同一任务并发激活重复计费 */
  private readonly activationClaims = new Set<string>();
  private stopPeriodic: (() => void) | null = null;

  constructor(
    private readonly fileCacheService: FileCacheService,
    private readonly periodic: PeriodicTaskRegistry,
    // 可选注入：持久化仅用于「重启后把未完成任务标记过期」与记录清理，
    // 缺失（单测/未启用数据库）时任务仍以内存态正常工作。
    @Optional()
    @InjectRepository(DownloadTask)
    private readonly taskRepository?: Repository<DownloadTask>,
  ) {
    this.stopPeriodic = this.periodic.register('download-task-sweep', SWEEP_INTERVAL_MS, () => this.sweep());
  }

  /**
   * 重启恢复：内存中的排队状态无法跨进程存活（预约、临时文件都随进程消失），
   * 因此把上一次进程遗留的非终态任务标记为过期，避免前端拿着旧 taskId 无限轮询。
   */
  async onModuleInit(): Promise<void> {
    if (!this.taskRepository) return;
    try {
      const result = await this.taskRepository.update(
        { status: In(['pending', 'queued', 'streamable']) },
        { status: 'expired', errorCode: 'DOWNLOAD_TASK_EXPIRED' },
      );
      const stale = result.affected ?? 0;
      if (stale > 0) {
        this.logger.log(`重启恢复：已将 ${stale} 个遗留下载任务标记为过期`);
      }
    } catch (error) {
      this.logger.warn(`重启恢复下载任务失败（不影响下载功能）: ${(error as Error).message}`);
    }
  }

  /** 过期记录清理：删除保留期已过的任务行，避免表无界增长（每 30 分钟） */
  @Cron('*/30 * * * *')
  async cleanupExpiredTaskRecords(): Promise<void> {
    if (!this.taskRepository) return;
    try {
      const result = await this.taskRepository.delete({ expiresAt: LessThan(new Date()) });
      if ((result.affected ?? 0) > 0) {
        this.logger.debug(`清理下载任务记录 ${result.affected} 条`);
      }
    } catch (error) {
      this.logger.warn(`清理下载任务记录失败: ${(error as Error).message}`);
    }
  }

  /**
   * 创建下载任务：立即给出可否下载 / 排队原因与位置。
   *
   * - 缓存命中或探测确认可立即准入 → 同步持有真实磁盘预约并签发票据（保持同步返回 streamable）；
   * - 结构性不可行 → 立即 `streamable` + `mode: 'direct'`（真实下载走有界直通）；
   * - 其余 → 进入真实 FIFO 队列等待预约（异步），状态查询仍走只读探测。
   */
  create(input: CreateDownloadTaskInput): DownloadTaskView {
    const reusable = this.findReusableActiveTask(input.ownerKey, input.fileId, input.contentVersion);
    if (reusable) return this.toView(reusable);
    this.assertActiveTaskCapacity(input.ownerKey);
    const now = Date.now();
    const record = this.newRecord(input, 'queued', now + this.fileCacheService.downloadTaskRetentionMs);
    this.tasks.set(record.id, record);
    this.beginActivation(record);
    this.logger.debug(
      `下载任务创建: ${record.id} file=${record.fileId} status=${record.status}` +
      `${record.queueReason ? ` reason=${record.queueReason}` : ''}`,
    );
    return this.toView(record);
  }

  /**
   * 批量创建延迟任务：pending 不占资源、不探测队列，只有 activate 才推进。
   * 同一 owner 只允许一个仍有 pending 项的批次，避免用无成本空任务耗尽内存。
   */
  createDeferredBatch(inputs: CreateDownloadTaskInput[], expiresAt?: number): DeferredBatchCreateResult {
    const ownerKey = inputs[0]?.ownerKey;
    if (!ownerKey) throw new BadRequestException('批量下载至少需要一个文件');
    if (inputs.some(input => input.ownerKey !== ownerKey)) {
      throw new BadRequestException('批量下载任务归属不一致');
    }
    if (this.hasPendingBatch(ownerKey)) {
      throw new DownloadResourceException({
        status: 429,
        errorCode: DOWNLOAD_ERROR_CODES.SERVER_BUSY,
        message: '已有一个批量下载正在准备，请等待其全部开始或取消后再发起新批次',
        scope: 'global',
        retryAfterMs: 5_000,
      });
    }
    const maxFiles = this.fileCacheService.downloadMaxBatchFiles;
    if (inputs.length > maxFiles) {
      throw new BadRequestException(`单次批量下载最多 ${maxFiles} 个文件`);
    }
    const now = Date.now();
    const retention = this.fileCacheService.downloadTaskRetentionMs;
    const batchExpiresAt = Math.max(now + retention, expiresAt ?? 0);
    const batchId = randomUUID();
    const batch: DeferredBatchRecord = {
      id: batchId,
      ownerKey,
      taskIds: new Set(),
      createdAt: now,
      expiresAt: batchExpiresAt,
    };
    const views: DownloadTaskView[] = [];
    for (const input of inputs) {
      const record = this.newRecord(input, 'pending', batchExpiresAt);
      record.batchId = batchId;
      batch.taskIds.add(record.id);
      this.tasks.set(record.id, record);
      this.persistIfChanged(record);
      views.push(this.toView(record));
    }
    this.pendingBatches.set(batchId, batch);
    return { batchId, views };
  }

  /** 显式激活前查询是否真的有待激活任务（兼容保留；并发控制使用 claimPendingActivation）。 */
  isPendingTask(taskId: string, ownerKey: string): boolean {
    return this.requireOwned(taskId, ownerKey).status === 'pending';
  }

  /**
   * 原子预占 pending 激活流程，必须在计入口限流之前调用，并在 activate 完成后 release。
   * - claimed：当前请求获得激活权，可计数并激活；
   * - busy：另一请求正在处理同一任务，调用方应返回当前状态而非再计一次费；
   * - not-pending：任务已激活或已过期，直接走幂等 activate/refresh，不计费。
   */
  claimPendingActivation(taskId: string, ownerKey: string): 'claimed' | 'busy' | 'not-pending' {
    const record = this.requireOwned(taskId, ownerKey);
    if (record.status !== 'pending' || Date.now() > record.expiresAt) return 'not-pending';
    if (this.activationClaims.has(taskId)) return 'busy';
    this.activationClaims.add(taskId);
    return 'claimed';
  }

  releaseActivationClaim(taskId: string): void {
    this.activationClaims.delete(taskId);
  }

  /** 分享域激活/查询前需重新校验文件仍属于该分享；只暴露必要的文件绑定信息。 */
  getTaskFileInfo(taskId: string, ownerKey: string): { fileId: string; contentVersion?: string | number } {
    const record = this.requireOwned(taskId, ownerKey);
    return { fileId: record.fileId, contentVersion: record.contentVersion };
  }

  /** 显式激活 pending 任务；已激活/终态幂等返回现状，不重复计费。 */
  activate(taskId: string, ownerKey: string): DownloadTaskView {
    const record = this.requireOwned(taskId, ownerKey);
    if (record.status !== 'pending') return this.toView(record);
    if (Date.now() > record.expiresAt) {
      this.evaluate(record);
      this.persistIfChanged(record);
      return this.toView(record);
    }
    this.assertActiveTaskCapacity(ownerKey, record.id);
    this.beginActivation(record);
    return this.toView(record);
  }

  private newRecord(input: CreateDownloadTaskInput, status: DownloadTaskStatus, expiresAt: number): DownloadTaskRecord {
    const now = Date.now();
    return {
      id: randomUUID(),
      ownerKey: input.ownerKey,
      fileId: input.fileId,
      contentVersion: input.contentVersion,
      expectedSize: input.expectedSize,
      downloadUrl: input.downloadUrl,
      countsTowardCache: input.countsTowardCache,
      status,
      createdAt: now,
      updatedAt: now,
      expiresAt,
      abortController: new AbortController(),
    };
  }

  private beginActivation(record: DownloadTaskRecord): void {
    if (record.status === 'pending') {
      record.status = 'queued';
      this.removePendingFromBatch(record);
    }
    this.evaluate(record);
    if (record.status === 'queued') this.startAcquire(record);
    this.persistIfChanged(record);
  }

  private findReusableActiveTask(
    ownerKey: string,
    fileId: string,
    contentVersion?: string | number,
  ): DownloadTaskRecord | undefined {
    for (const record of this.tasks.values()) {
      if (
        record.ownerKey === ownerKey
        && record.fileId === fileId
        && record.contentVersion === contentVersion
        && (record.status === 'queued' || record.status === 'streamable')
        && !record.handedOff
      ) {
        return record;
      }
    }
    return undefined;
  }

  private assertActiveTaskCapacity(ownerKey: string, allowTaskId?: string): void {
    const limit = this.fileCacheService.downloadMaxActiveTasksPerUser;
    let active = 0;
    for (const record of this.tasks.values()) {
      if (
        record.id !== allowTaskId
        && record.ownerKey === ownerKey
        && (record.status === 'queued' || record.status === 'streamable')
        && !record.handedOff
      ) {
        active += 1;
      }
    }
    if (active >= limit) {
      throw new DownloadResourceException({
        status: 429,
        errorCode: DOWNLOAD_ERROR_CODES.STREAM_CAPACITY_EXCEEDED,
        message: `当前账号同时准备的下载任务过多（上限 ${limit}），请稍后重试`,
        scope: 'global',
        retryAfterMs: 5_000,
      });
    }
  }

  private hasPendingBatch(ownerKey: string): boolean {
    const now = Date.now();
    for (const [batchId, batch] of this.pendingBatches) {
      // 清理尚未被周期任务回收的过期批次，避免误拒新批次。
      if (batch.expiresAt <= now) {
        this.pendingBatches.delete(batchId);
        continue;
      }
      if (batch.ownerKey === ownerKey && batch.taskIds.size > 0) return true;
    }
    return false;
  }

  private removePendingFromBatch(record: DownloadTaskRecord): void {
    if (!record.batchId) return;
    const batch = this.pendingBatches.get(record.batchId);
    if (!batch) return;
    batch.taskIds.delete(record.id);
    if (batch.taskIds.size === 0) this.pendingBatches.delete(batch.id);
  }

  /** 查询任务状态（pending 不自动激活；其余每次查询都重新评估队列情况） */
  refresh(taskId: string, ownerKey: string): DownloadTaskView {
    const record = this.requireOwned(taskId, ownerKey);
    this.evaluate(record);
    this.persistIfChanged(record);
    return this.toView(record);
  }

  /** 取消排队中的任务（已完成/已取消的任务幂等返回当前状态） */
  cancel(taskId: string, ownerKey: string): DownloadTaskView {
    const record = this.requireOwned(taskId, ownerKey);
    // 预约已交接给正文请求：该次传输已开始，取消不再生效（避免中途砍掉下载）
    if (record.handedOff) return this.toView(record);
    if (record.status === 'pending' || record.status === 'queued' || record.status === 'streamable') {
      this.releaseResources(record, '用户取消');
      if (record.status === 'pending') this.removePendingFromBatch(record);
      record.status = 'cancelled';
      record.message = '下载任务已取消';
      record.queueReason = undefined;
      record.queuePosition = undefined;
      record.retryAfterMs = undefined;
      record.updatedAt = Date.now();
    }
    this.persistIfChanged(record);
    return this.toView(record);
  }

  /**
   * 原子消费一次性票据（正文 GET 携带 `?taskTicket=` 时调用）。
   *
   * 票据同时代表“已结算的一次正文授权”和可选的预约交接：缓存命中/direct 没有预约
   * 也必须验票成功并标记 handedOff；有预约时沿用原 handOffToSession。单次有效。
   */
  consumeTicket(ticket: string, ownerKey: string, fileId: string): boolean {
    if (!ticket) return false;
    const taskId = this.ticketIndex.get(ticket);
    if (!taskId) return false;
    this.ticketIndex.delete(ticket);
    const record = this.tasks.get(taskId);
    if (!record) return false;
    const matches = record.ticket === ticket;
    const ticketExpiresAt = record.ticketExpiresAt;
    record.ticket = undefined;
    record.ticketExpiresAt = undefined;
    if (!matches || record.ownerKey !== ownerKey || record.fileId !== fileId) return false;
    if (ticketExpiresAt !== undefined && Date.now() > ticketExpiresAt) {
      if (!record.handedOff && !record.reservation) {
        record.status = 'expired';
        record.errorCode = 'DOWNLOAD_TASK_EXPIRED';
        record.message = '下载授权已过期，请重新发起下载';
        record.updatedAt = Date.now();
        this.persistIfChanged(record);
      }
      return false;
    }
    if (record.handedOff || record.status !== 'streamable') return false;

    const reservation = record.reservation;
    record.reservation = undefined;
    record.handedOff = true;
    record.updatedAt = Date.now();
    record.message = '资源已交给下载请求，正在传输';
    if (reservation?.active) {
      this.fileCacheService.handOffDownloadReservation(record.fileId, record.contentVersion, reservation);
    }
    this.persistIfChanged(record);
    this.logger.debug(`下载任务票据已消费: ${record.id} file=${record.fileId} reservation=${Boolean(reservation)}`);
    return true;
  }

  /** 当前活跃任务数（观测/测试） */
  get activeTaskCount(): number {
    return this.tasks.size;
  }

  /** 当前持有的预约数（观测：应只包含尚未交接的自有预约） */
  get heldReservationCount(): number {
    let count = 0;
    for (const record of this.tasks.values()) {
      if (record.reservation) count++;
    }
    return count;
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopPeriodic?.();
    this.stopPeriodic = null;
    // 关闭时释放全部持有的预约（含等待中的排队项），避免预约与上游租约残留
    for (const record of this.tasks.values()) {
      if (record.status === 'queued' || record.status === 'pending') {
        record.message = '服务正在重启，下载任务已取消，请稍后重试';
      }
      this.releaseResources(record, '服务关闭');
      if (record.status === 'queued' || record.status === 'pending') record.status = 'cancelled';
    }
    this.tasks.clear();
    this.pendingBatches.clear();
    this.activationClaims.clear();
    this.ticketIndex.clear();
    // 回收交接池中尚未被采用的预约
    this.fileCacheService.purgeExpiredDownloadReservations();
  }

  // ---------- 内部 ----------

  private requireOwned(taskId: string, ownerKey: string): DownloadTaskRecord {
    const record = this.tasks.get(taskId);
    // 归属不符也按不存在处理，避免通过 taskId 探测他人任务
    if (!record || record.ownerKey !== ownerKey) {
      throw new NotFoundException('下载任务不存在或已过期');
    }
    return record;
  }

  /** 同步尝试立即持有预约；不可立即满足时返回 null */
  private tryHoldReservationNow(record: DownloadTaskRecord): DownloadReservation | null {
    try {
      return this.fileCacheService.tryReserveDownloadNow(record.fileId, record.expectedSize, {
        contentVersion: record.contentVersion,
        countsTowardCache: record.countsTowardCache,
      });
    } catch (error) {
      // 探测与同步授予之间存在竞态（例如磁盘刚好被占满）：交由异步路径处理
      this.logger.debug(`同步持有下载预约失败（转异步排队）: ${(error as Error).message}`);
      return null;
    }
  }

  /** 启动异步排队；同一任务同时只允许一条等待链路 */
  private startAcquire(record: DownloadTaskRecord): void {
    if (record.reservationPending || record.reservation || record.handedOff) return;
    if (record.status !== 'queued') return;
    record.reservationPending = true;
    void this.acquireReservation(record).finally(() => {
      record.reservationPending = false;
    });
  }

  /** 异步真实排队等待预约；等待期间可被取消、过期或服务关闭打断 */
  private async acquireReservation(record: DownloadTaskRecord): Promise<void> {
    if (record.reservation || record.handedOff) return;
    if (record.status !== 'queued') return;
    try {
      const reservation = await this.fileCacheService.reserveDownload(record.fileId, record.expectedSize, {
        contentVersion: record.contentVersion,
        countsTowardCache: record.countsTowardCache,
        signal: record.abortController?.signal,
      });
      // 等待期间已被取消/过期/交接：立即归还，避免预约泄漏
      if (record.status !== 'queued' || Date.now() > record.expiresAt) {
        reservation.release();
        return;
      }
      record.reservation = reservation;
      this.issueTicket(record);
      this.markStreamable(record, '已为该任务预留磁盘空间，正在开始下载');
      this.persistIfChanged(record);
      this.logger.debug(`下载任务取得预约: ${record.id} file=${record.fileId}`);
    } catch (error) {
      if (record.status !== 'queued') return;
      // 结构性不可行（完整暂存放不下）→ 真实下载会降级直通，任务应立即可下载
      if (this.isStructuralRejection(error)) {
        record.mode = 'direct';
        this.markStreamable(record, '文件较大，将以直通方式下载（不占用本地缓存）');
        this.ensureTicket(record);
        this.persistIfChanged(record);
        return;
      }
      const resourceError = error instanceof DownloadResourceException ? error : undefined;
      record.status = 'queued';
      record.errorCode = resourceError?.errorCode ?? DOWNLOAD_ERROR_CODES.SERVER_BUSY;
      record.queueReason = (resourceError?.queueReason as DownloadQueueReason | undefined) ?? 'server_load';
      record.retryAfterMs = resourceError?.retryAfterMs;
      record.queuePosition = undefined;
      record.message = resourceError?.message ?? '服务器繁忙，任务仍在排队，请稍后重试';
      this.persistIfChanged(record);
      this.logger.debug(`下载任务预约失败（保持排队）: ${record.id} ${(error as Error).message}`);
    }
  }

  private isStructuralRejection(error: unknown): boolean {
    return error instanceof DownloadResourceException
      && error.errorCode === DOWNLOAD_ERROR_CODES.INSUFFICIENT_STORAGE;
  }

  /** 签发一次性票据（覆盖旧票据时先失效，避免多条有效票据指向同一预约） */
  private issueTicket(record: DownloadTaskRecord): void {
    if (record.ticket) this.ticketIndex.delete(record.ticket);
    const ticket = `${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}`;
    record.ticket = ticket;
    record.ticketExpiresAt = Date.now() + TASK_TICKET_TTL_MS;
    this.ticketIndex.set(ticket, record.id);
  }

  /** 释放任务持有的资源：作废票据、取消等待中的排队项、归还预约（幂等） */
  private releaseResources(record: DownloadTaskRecord, reason: string): void {
    if (record.ticket) {
      this.ticketIndex.delete(record.ticket);
      record.ticket = undefined;
      record.ticketExpiresAt = undefined;
    }
    record.abortController?.abort();
    if (record.reservation) {
      record.reservation.release();
      record.reservation = undefined;
      this.logger.debug(`下载任务释放预约: ${record.id}（${reason}）`);
    }
  }

  /** 依据缓存命中与只读资源探测推导任务状态 */
  private evaluate(record: DownloadTaskRecord): void {
    if (record.status === 'cancelled') return;
    record.updatedAt = Date.now();
    if (Date.now() > record.expiresAt) {
      const wasPending = record.status === 'pending';
      this.releaseResources(record, '任务过期');
      if (wasPending) this.removePendingFromBatch(record);
      record.status = 'expired';
      record.errorCode = 'DOWNLOAD_TASK_EXPIRED';
      record.message = '下载任务已过期，请重新发起下载';
      record.queueReason = undefined;
      record.queuePosition = undefined;
      record.retryAfterMs = undefined;
      return;
    }
    // pending 只能由显式 activate 推进，查询状态绝不能偷偷预占资源。
    if (record.status === 'pending') return;

    // 票据过期但客户端始终未发起正文请求：有预约时释放并重新排队，避免大文件预约被占死。
    const ticketExpired = record.ticketExpiresAt !== undefined && Date.now() > record.ticketExpiresAt;
    if (ticketExpired) {
      if (record.reservation) {
        this.releaseResources(record, '票据超时未使用');
        record.abortController = new AbortController();
        record.status = 'queued';
        record.message = '下载准备已超时，正在重新准备';
        this.startAcquire(record);
        return;
      }
      if (record.status === 'streamable' && !record.handedOff) {
        // 缓存命中/direct 的票据只授权一次下载；过期后重新发起才能重新计费，绝不免费重签。
        this.releaseResources(record, '票据超时未使用');
        record.status = 'expired';
        record.errorCode = 'DOWNLOAD_TASK_EXPIRED';
        record.message = '下载授权已过期，请重新发起下载';
        return;
      }
    }

    // 结构性直通：不占本地缓存，但仍需一次性授权票据。
    if (record.mode === 'direct') {
      if (record.status !== 'streamable' || (!record.ticket && !record.handedOff)) {
        this.markStreamable(record, '文件较大，将以直通方式下载（不占用本地缓存）');
        if (!record.handedOff) this.ensureTicket(record);
      }
      return;
    }

    // 已持有预约或已交接给正文请求：资源确定可用，保持 streamable
    if (record.reservation || record.handedOff) {
      if (record.status !== 'streamable') {
        this.markStreamable(record, record.handedOff
          ? '资源已交给下载请求，正在传输'
          : '已为该任务预留磁盘空间，正在开始下载');
        if (record.reservation && !record.handedOff) this.ensureTicket(record);
      }
      return;
    }

    // 已发布缓存命中：无需任何新增磁盘占用，直接签发一次性票据。
    if (this.fileCacheService.getCachedPathSync(record.fileId)) {
      this.markStreamable(record, '文件已就绪，正在开始下载');
      this.ensureTicket(record);
      return;
    }

    const probe = this.fileCacheService.probeDownloadAdmission(record.expectedSize, {
      countsTowardCache: record.countsTowardCache,
    });
    if (probe.admitted) {
      const granted = this.tryHoldReservationNow(record);
      if (granted) {
        record.reservation = granted;
        this.issueTicket(record);
        this.markStreamable(record, '已为该任务预留磁盘空间，正在开始下载');
        return;
      }
      record.status = 'queued';
      record.queueReason = 'server_load';
      record.message = '正在排队等待磁盘资源，请稍候';
      this.startAcquire(record);
      return;
    }

    record.status = 'queued';
    record.errorCode = undefined;
    if (probe.structural) {
      record.mode = 'direct';
      this.markStreamable(record, '文件较大，将以直通方式下载（不占用本地缓存）');
      this.ensureTicket(record);
      return;
    }
    record.queueReason = probe.reason as DownloadQueueReason;
    record.queuePosition = probe.queuePosition;
    record.retryAfterMs = probe.retryAfterMs;
    record.message = this.queueMessage(record.queueReason, probe.queuePosition);
  }

  private ensureTicket(record: DownloadTaskRecord): void {
    if (!record.ticket && !record.handedOff) this.issueTicket(record);
  }

  private markStreamable(record: DownloadTaskRecord, message: string): void {
    record.status = 'streamable';
    record.queueReason = undefined;
    record.queuePosition = undefined;
    record.retryAfterMs = undefined;
    record.errorCode = undefined;
    record.message = message;
  }

  private queueMessage(reason: DownloadQueueReason, position: number): string {
    if (reason === 'upstream') return '服务器下载连接繁忙，任务已排队';
    if (reason === 'server_load') return '服务器当前下载负载较高，任务已排队，请稍后重试';
    const ahead = Math.max(0, position - 1);
    return ahead > 0
      ? `正在等待服务器释放磁盘空间，前面还有 ${ahead} 个任务`
      : '正在等待服务器释放磁盘空间';
  }

  private toView(record: DownloadTaskRecord): DownloadTaskView {
    const deliverable = !record.handedOff && (record.status === 'streamable' || record.status === 'queued');
    return {
      taskId: record.id,
      status: record.status,
      expectedSize: record.expectedSize,
      expiresAt: new Date(record.expiresAt).toISOString(),
      ...(deliverable ? { downloadUrl: this.deliverableUrl(record) } : {}),
      // 票据只在下发状态且尚未交接时给出
      ...(deliverable && record.ticket && record.ticketExpiresAt
        ? { ticket: record.ticket, ticketExpiresAt: new Date(record.ticketExpiresAt).toISOString() }
        : {}),
      ...(record.mode ? { mode: record.mode } : {}),
      ...(record.queueReason ? { queueReason: record.queueReason } : {}),
      ...(record.queuePosition !== undefined ? { queuePosition: record.queuePosition } : {}),
      ...(record.retryAfterMs !== undefined ? { retryAfterMs: record.retryAfterMs } : {}),
      ...(record.errorCode ? { errorCode: record.errorCode } : {}),
      ...(record.message ? { message: record.message } : {}),
    };
  }

  /** 目标地址：资源就绪时追加一次性票据，正文请求凭它原子采用预约 */
  private deliverableUrl(record: DownloadTaskRecord): string {
    if (!record.ticket) return record.downloadUrl;
    const separator = record.downloadUrl.includes('?') ? '&' : '?';
    return `${record.downloadUrl}${separator}taskTicket=${record.ticket}`;
  }

  // ---------- 持久化（fail-soft：写库失败绝不影响下载本身） ----------

  /** 状态快照有变化时才写库，避免轮询期间的写放大 */
  private persistIfChanged(record: DownloadTaskRecord): void {
    const snapshot = `${record.status}:${record.queueReason ?? ''}:${record.errorCode ?? ''}`;
    if (record.persisted === snapshot) return;
    record.persisted = snapshot;
    void this.persist(record);
  }

  private async persist(record: DownloadTaskRecord): Promise<void> {
    if (!this.taskRepository) return;
    try {
      await this.taskRepository.save({
        id: record.id,
        ownerKey: record.ownerKey,
        fileId: record.fileId,
        status: record.status,
        queueReason: record.queueReason ?? null,
        errorCode: record.errorCode ?? null,
        expectedSize: String(record.expectedSize),
        expiresAt: new Date(record.expiresAt),
      });
    } catch (error) {
      // 持久化是辅助能力（重启恢复 + 观测），失败只记录，不影响下载准入
      this.logger.debug(`下载任务持久化失败 ${record.id}: ${(error as Error).message}`);
    }
  }

  /** 回收过期任务记录并归还其资源，避免内存/预约无界增长 */
  private sweep(): void {
    const now = Date.now();
    const retentionMs = this.fileCacheService.downloadTaskRetentionMs;
    let removed = 0;
    for (const [id, record] of this.tasks) {
      // 无条件回收：仍在 reserveDownload 队列里等待的任务没有 reservation/ticket，
      // 只按 `reservation || ticket` 判断会让它继续占住协调器 FIFO 队列并推高他人的 queuePosition。
      // releaseResources 会 abort 该任务自己的 signal，等待中的排队项随之取消（幂等）。
      if (now > record.expiresAt && record.status !== 'cancelled') {
        const wasPending = record.status === 'pending';
        const wasStreamable = record.status === 'streamable';
        this.releaseResources(record, '任务过期回收');
        if (wasPending) this.removePendingFromBatch(record);
        if (wasPending || wasStreamable) {
          record.status = 'expired';
          record.errorCode = 'DOWNLOAD_TASK_EXPIRED';
          record.message = '下载任务已过期，请重新发起下载';
          this.persistIfChanged(record);
        }
      }
      if (now > record.expiresAt + retentionMs) {
        this.tasks.delete(id);
        removed++;
      }
    }
    // 交接池中未被采用的预约同样需要回收（客户端拿到票据后没发起正文请求）
    this.fileCacheService.purgeExpiredDownloadReservations();
    if (removed > 0) {
      this.logger.debug(`回收过期下载任务 ${removed} 个（剩余 ${this.tasks.size}）`);
    }
  }
}
