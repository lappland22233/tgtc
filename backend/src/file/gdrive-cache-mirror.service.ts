import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { addAbortSignal, PassThrough, Readable } from 'stream';
import { pipeline } from 'stream/promises';
import * as fs from 'fs';
import { createReadStream } from 'fs';
import type { StorageUploadReceipt } from '../storage/storage.types';
import { isRemoteStorageBackend } from '../storage/storage.types';
import { GDRIVE_CACHE_LEASE_MS, gdriveCacheBackoffMs, startGDriveCacheLeaseRenewal } from '../common/utils/gdrive-cache-backoff';
import { File } from '../common/entities/file.entity';
import { StorageRouterService } from '../storage/storage-router.service';
import { FileSourceRouterService } from './file-source-router.service';
import { DownloadResourceCoordinatorService } from './download-resource-coordinator.service';

/**
 * A-03 / A-04：GDrive 缓存双写协议（CAS 抢占 → 租约续期 → 上传 → 尺寸校验 → 落库/回滚 → 退避）。
 *
 * 从 FileService 拆出。进程内互斥与重排队状态随协议一起迁移，
 * 回源统一走 FileSourceRouterService，因此 Bot 侧的同构实现后续可委托本服务，
 * 不必再各维护一份 inflight Map 与续期器。
 */
@Injectable()
export class GDriveCacheMirrorService {
  private readonly logger = new Logger(GDriveCacheMirrorService.name);

  constructor(
    @InjectRepository(File)
    private fileRepository: Repository<File>,
    private readonly sourceRouter: FileSourceRouterService,
    private readonly downloadResources: DownloadResourceCoordinatorService,
    @Optional() @Inject(StorageRouterService)
    private readonly storageRouter: StorageRouterService | null = null,
  ) {}

  /**
   * Google 双写（网页上传成功后的镜像，以及失败重试）。
   *
   * - 传 `localPath`：上传任务内的快路径，直接读本地临时文件，避免再从 Telegram 拉一遍；
   * - 不传：扫描任务的重试路径（本地临时文件已清理），从 Telegram 账号池回源。
   *
   * 状态机：`pending`（租约）→ `ready` / `failed`（指数退避）。
   * 并发防御分两层：
   * - 行级 CAS：租约内的重复触发直接丢弃；
   * - 上传期间**持续续期**：租约短于传输耗时时（大文件常见），不续期会让重试扫描
   *   抢到仍在跑的行，并发上传同一个文件并在完成后互相覆盖 objectRef、留下孤儿对象。
   */
  async mirrorGDriveCache(
    fileId: string,
    options: { localPath?: string; signal?: AbortSignal; knownSize?: number } = {},
  ): Promise<void> {
    if (!this.storageRouter) return;
    // 进程内互斥：同一文件在本实例内同时只允许一次双写（重试扫描与上传收尾可能并发）。
    // 但覆盖上传会用新版本再次调用；此时不能直接丢弃——旧版本的上传会因
    // uploadVersion 校验失败而删掉自己的对象、并把缓存状态重置为 none（重试扫描不扫 none），
    // 新版本就此永久失去镜像。改为排队：等在飞的那次结束后再跑一遍。
    const running = this.gdriveCacheInflight.get(fileId);
    if (running) {
      this.gdriveCacheRepending.set(fileId, { localPath: options.localPath, knownSize: options.knownSize });
      await running;
      const pending = this.gdriveCacheRepending.get(fileId);
      if (pending) {
        this.gdriveCacheRepending.delete(fileId);
        // 用排队时登记的最新参数重跑（覆盖上传的新版本）
        await this.mirrorGDriveCache(fileId, {
          localPath: pending.localPath,
          knownSize: pending.knownSize,
          signal: options.signal,
        });
      }
      return;
    }
    const task = this.runMirrorGDriveCache(fileId, options);
    this.gdriveCacheInflight.set(fileId, task);
    try {
      await task;
    } finally {
      this.gdriveCacheInflight.delete(fileId);
    }
  }

  private async runMirrorGDriveCache(
    fileId: string,
    options: { localPath?: string; signal?: AbortSignal; knownSize?: number } = {},
  ): Promise<void> {
    const storageRouter = this.storageRouter;
    if (!storageRouter) return;
    let leaseTimer: NodeJS.Timeout | null = null;
    let receipt: StorageUploadReceipt | null = null;
    let file: File | null = null;
    try {
      file = await this.fileRepository.findOne({ where: { id: fileId } });
      if (!file || file.isDeleted) return;
      if (isRemoteStorageBackend(file.storageBackend)) return;
      const size = options.knownSize ?? Number(file.size);
      if (!Number.isSafeInteger(size) || size <= 0) {
        this.logger.debug(`文件 ${fileId} 大小未知，跳过 Google 双写`);
        return;
      }
      if (!(await storageRouter.isGDriveCacheModeEnabled().catch(() => false))) return;

      // 抢占失败（其它执行者持有租约）不是错误，直接退出即可
      if (!(await this.claimGDriveCacheMirror(file))) return;

      // 上传可能远超租约时长：定期续期，避免被重试扫描重复领取
      const targetFile = file; // 供闭包捕获（file 在下方可能被重新赋值）
      leaseTimer = startGDriveCacheLeaseRenewal(() => this.renewGDriveCacheLease(targetFile.id));
      const localPath = options.localPath && fs.existsSync(options.localPath) ? options.localPath : undefined;
      receipt = await storageRouter.upload({
        backendType: 'gdrive',
        objectName: targetFile.originalName,
        mimeType: targetFile.mimeType || undefined,
        knownLength: size,
        signal: options.signal,
        openStream: localPath
          ? () => createReadStream(localPath, { highWaterMark: 1024 * 1024 })
          : () => this.openPooledMirrorStream(targetFile, size, options.signal),
      });
      const uploadedAccountId = receipt.accountId;
      const updated = await this.fileRepository.update(
        { id: file.id, uploadVersion: file.uploadVersion },
        {
          gdriveCacheStatus: 'ready',
          gdriveCacheAccountId: receipt.accountId,
          gdriveCacheObjectRef: receipt.objectRef,
          gdriveCacheAttempts: 0,
          gdriveCacheLastError: null,
          gdriveCacheNextRetryAt: null,
        } as Partial<File>,
      );
      if (updated.affected === 0) {
        this.logger.warn(`文件 ${file.id} 版本已变更或记录已删除，清理孤立的 Google 副本`);
        if (receipt.accountId) {
          await storageRouter.deleteRemoteObject('gdrive', receipt.accountId, receipt.objectRef).catch(() => {});
        }
        return;
      }
      receipt = null;
      this.logger.log(`文件 ${file.id} 已同步至 Google 存储（账号: ${uploadedAccountId ?? 'unknown'}）`);
    } catch (error) {
      if (receipt?.accountId) {
        await storageRouter.deleteRemoteObject('gdrive', receipt.accountId, receipt.objectRef).catch(() => {});
      }
      // 抢占阶段就可能抛错（DB 抖动）：必须落成 failed 才能进入重试扫描。
      // 若让它冒泡出去，processor 的收尾（含临时文件清理）会被跳过，而文件已 ready，
      // 重试只会走提交分支、不再经过双写，最终永久停在 none。
      if (file) {
        await this.markGDriveCacheMirrorFailed(file.id, error);
        this.logger.warn(
          `文件 ${file.id} Google 双写失败（将按退避重试）：${error instanceof Error ? error.message : String(error)}`,
        );
      } else {
        this.logger.warn(
          `文件 ${fileId} Google 双写失败（获取记录阶段）：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } finally {
      if (leaseTimer) clearInterval(leaseTimer);
    }
  }

  /** 进程内在飞的双写（同一实例内不会并发上传同一文件） */
  private readonly gdriveCacheInflight = new Map<string, Promise<void>>();
  /** 在飞期间又被触发的文件（覆盖上传的新版本）→ 结束后补跑一次 */
  private readonly gdriveCacheRepending = new Map<string, { localPath?: string; knownSize?: number }>();

  /** 上传期间持续续期，避免长传输被重试扫描重复领取 */

  /** 仅当仍处于 pending 时把租约推到下一个完整窗口（不复活已 ready/failed 的行） */
  private async renewGDriveCacheLease(fileId: string): Promise<void> {
    await this.fileRepository
      .createQueryBuilder()
      .update(File)
      .set({ gdriveCacheNextRetryAt: new Date(Date.now() + GDRIVE_CACHE_LEASE_MS) })
      .where('id = :id', { id: fileId })
      .andWhere('"gdriveCacheStatus" = :status', { status: 'pending' })
      .execute();
  }

  /**
   * 到期待重试的网页文件（仅 pending/failed；不回填历史 none）。
   * 同时带出 `size`：重试方需要按真实体量申请上行权重，缺省会让大文件按权重 1 计入预算。
   */
  async findDueGDriveCacheMirrors(limit = 3): Promise<Array<{ id: string; size: number }>> {
    const now = new Date();
    const rows = await this.fileRepository
      .createQueryBuilder('file')
      .select('file.id', 'id')
      .addSelect('file.size', 'size')
      .where('file.isDeleted = :notDeleted', { notDeleted: false })
      .andWhere('file.storageBackend = :backend', { backend: 'telegram' })
      .andWhere('file.gdriveCacheStatus IN (:...statuses)', { statuses: ['pending', 'failed'] })
      .andWhere('(file.gdriveCacheNextRetryAt IS NULL OR file.gdriveCacheNextRetryAt <= :now)', { now })
      .andWhere('file.telegramFileId <> :empty', { empty: '' })
      .orderBy('file.gdriveCacheNextRetryAt', 'ASC')
      .limit(limit)
      .getRawMany<{ id: string; size: string | number | null }>();
    return rows.map((row) => ({ id: row.id, size: Number(row.size) }));
  }

  /** 到期重试积压量（供告警判定） */
  async countDueGDriveCacheMirrors(): Promise<number> {
    const now = new Date();
    return this.fileRepository
      .createQueryBuilder('file')
      .where('file.isDeleted = :notDeleted', { notDeleted: false })
      .andWhere('file.storageBackend = :backend', { backend: 'telegram' })
      .andWhere('file.gdriveCacheStatus IN (:...statuses)', { statuses: ['pending', 'failed'] })
      .andWhere('(file.gdriveCacheNextRetryAt IS NULL OR file.gdriveCacheNextRetryAt <= :now)', { now })
      .andWhere('file.telegramFileId <> :empty', { empty: '' })
      .getCount();
  }

  /** CAS 抢占一次双写：租约内不会重复执行 */
  private async claimGDriveCacheMirror(file: File): Promise<boolean> {
    const now = new Date();
    const result = await this.fileRepository
      .createQueryBuilder()
      .update(File)
      .set({
        gdriveCacheStatus: 'pending',
        gdriveCacheNextRetryAt: new Date(now.getTime() + GDRIVE_CACHE_LEASE_MS),
      })
      .where('id = :id', { id: file.id })
      .andWhere('"uploadVersion" = :version', { version: file.uploadVersion })
      .andWhere('"isDeleted" = :notDeleted', { notDeleted: false })
      .andWhere('("gdriveCacheStatus" IS NULL OR "gdriveCacheStatus" IN (:...statuses))', {
        statuses: ['none', 'pending', 'failed'],
      })
      .andWhere('("gdriveCacheNextRetryAt" IS NULL OR "gdriveCacheNextRetryAt" <= :now)', { now })
      .execute();
    return (result.affected ?? 0) > 0;
  }

  /** 记录一次双写失败：次数自增（原子）+ 原因 + 指数退避 */
  private async markGDriveCacheMirrorFailed(fileId: string, error: unknown): Promise<void> {
    const detail = error instanceof Error ? error.message : String(error);
    try {
      // 先读当前次数只为算退避；自增本身交给 SQL，避免并发两条失败路径互相覆盖计数
      const row = await this.fileRepository.findOne({
        where: { id: fileId },
        select: { id: true, gdriveCacheAttempts: true },
      });
      const attempts = (row?.gdriveCacheAttempts ?? 0) + 1;
      await this.fileRepository
        .createQueryBuilder()
        .update(File)
        .set({
          gdriveCacheStatus: 'failed',
          gdriveCacheLastError: (detail || 'unknown').slice(0, 500),
          gdriveCacheNextRetryAt: new Date(Date.now() + gdriveCacheBackoffMs(attempts)),
          gdriveCacheAttempts: () => '"gdriveCacheAttempts" + 1',
        })
        .where('id = :id', { id: fileId })
        .execute();
    } catch (err) {
      this.logger.warn(
        `记录 Google 双写失败状态时出错（忽略）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** 重试取源：从 Telegram 账号池开一条新流（每次 openStream 调用都重新回源） */
  private openPooledMirrorStream(file: File, size: number, signal?: AbortSignal): Readable {
    const buffered = new PassThrough({ readableHighWaterMark: 1024 * 1024, writableHighWaterMark: 64 * 1024 });
    void pipeline(
      (options) => this.readPooledMirrorSource(file, size, options?.signal),
      buffered,
      { signal },
    ).catch(() => {
      // pipeline 已销毁 buffered，读取方会收到同一错误
    });
    return buffered;
  }

  private async *readPooledMirrorSource(file: File, size: number, signal?: AbortSignal): AsyncGenerator<Buffer> {
    // 扫描重试与上传 worker 的回源共用这里的上行预算，每个回源流按实际大小申请一次。
    const lease = await this.downloadResources.acquireUpstreamSlot({ bytes: size, waitTimeoutMs: 30_000, signal });
    try {
      signal?.throwIfAborted();
      const { stream } = await this.sourceRouter.openSourceStream(file, size, { noCache: true, upstreamLeaseHeld: true });
      for await (const chunk of signal ? addAbortSignal(signal, stream) : stream) {
        yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Buffer);
      }
    } finally {
      lease.release();
    }
  }

}
