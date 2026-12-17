import { fileUploadAdmissionJobId } from './file-upload-job';
import { Injectable, Logger, Optional, Inject } from '@nestjs/common';
import { Process, Processor } from '@nestjs/bull';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Job } from 'bull';
import { QUEUE_NAMES } from './bull-queue.module';
import { File } from '../common/entities/file.entity';
import { TelegramService } from '../telegram/telegram.service';
import { FileService } from '../file/file.service';
import { FileObjectCleanupService } from '../file/file-object-cleanup.service';
import { GDriveCacheMirrorService } from '../file/gdrive-cache-mirror.service';
import { UploadDiskBudgetService } from '../file/upload-disk-budget.service';
import { AccountAwareUploadService, AccountUploadUnavailableError } from '../telegram-account-pool/account-aware-upload.service';
// 可插拔存储后端（S3 / WebDAV / GDrive）：可选依赖，未装配时非 TG 文件无法上传（诊断性失败）
import { StorageRouterService } from '../storage/storage-router.service';
import { isRemoteStorageBackend, StorageUploadUnavailableError } from '../storage/storage.types';
import { createReadStream, existsSync } from 'fs';
import { basename } from 'node:path';
import { pendingUploadName } from '../file/pending-upload';
import { readFile, rename, unlink, writeFile } from 'fs/promises';
import { databaseQuery, getDatabaseType } from '../database/database-types';

interface FileUploadJobData {
  fileId: string;
  filePath: string;
  uploadVersion: number;
  /** 会话创建时已启用严格 2S 策略；避免配置热切换改变该任务的衍生媒体行为。 */
  strictDiskLease?: boolean;
  /** 准入容量排队重试次数（延迟重新入队时递增，防止无限重试） */
  admissionAttempt?: number;
}

interface UploadReceipt {
  file_id: string;
  file_path?: string;
  file_size?: number;
  /** 主副本远端定位（镜像备份与用户账号无源复制依赖；旧版回执可能没有） */
  message_id?: string | null;
  chat_id?: string | null;
  file_unique_id?: string | null;
  uploadVersion?: number;
  /** 严格模式中必须显式为 true 后才可删除 pending 并释放磁盘租约。 */
  localCacheReleased?: boolean;
  /** 任务创建时冻结的严格磁盘策略，供重启恢复任务保持相同的空间语义。 */
  strictDiskLease?: boolean;
  /**
   * 实际产生该 `file_id` 的账号（池化上传写入）。
   * 必须随回执持久化：重启恢复提交时只有回执可依，否则会把池内账号的 `file_id`
   * 记成默认 Bot 的归属，导致后续回源/镜像取错账号。
   */
  sourceAccountId?: string | null;
  /** 非 TG 后端的存储账号 ID（storage_backends.id）；重启恢复提交的归属事实 */
  storageAccountId?: string | null;
  /** 非 TG 后端的对象引用（S3 key / WebDAV 路径 / GDrive fileId） */
  storageObjectRef?: string | null;
}

@Injectable()
@Processor(QUEUE_NAMES.FILE_UPLOAD)
export class FileUploadProcessor {
  private readonly logger = new Logger(FileUploadProcessor.name);

  constructor(
    @InjectRepository(File)
    private fileRepository: Repository<File>,
    private telegramService: TelegramService,
    private fileService: FileService,
    // A-04：远端对象回收已下沉独立服务
    private readonly objectCleanup: FileObjectCleanupService,
    // A-03：GDrive 缓存双写协议已下沉独立服务
    private readonly gdriveMirror: GDriveCacheMirrorService,
    @Optional() private readonly uploadDiskBudget?: UploadDiskBudgetService,
    /**
     * 账号池上传选号（可选依赖）：未启用账号池时逐字节等价于原单账号链路。
     * 严格无缓存任务（`strictDiskLease`）永远不走池化——它依赖 fork 的
     * `local_cache_released` / `releaseLocalFile` 语义，池化客户端不提供该契约。
     */
    @Optional() private readonly accountUpload?: AccountAwareUploadService,
    /**
     * 可插拔存储路由（可选依赖）：File.storageBackend 为非 TG 时的上传入口。
     * 会话创建时已冻结后端类型，配置热切换不影响在途任务。
     */
    @Optional() @Inject(StorageRouterService)
    private readonly storageRouter?: StorageRouterService,
  ) {}

  private async removeTempFile(filePath: string): Promise<boolean> {
    try {
      await unlink(filePath);
      return true;
    } catch (err: any) {
      if (err?.code === 'ENOENT') return true;
      this.logger.warn(`临时文件删除失败 ${filePath}: ${err?.message || '未知错误'}`);
      return false;
    }
  }

  private isCommitted(file: File): boolean {
    return file.uploadStage === 'remote_committed' || file.uploadStage === 'committed';
  }

  private receiptPath(filePath: string): string {
    return `${filePath}.telegram.json`;
  }

  private async persistReceipt(
    filePath: string,
    result: UploadReceipt,
    uploadVersion: number,
  ): Promise<void> {
    const receiptPath = this.receiptPath(filePath);
    const tmpPath = `${receiptPath}.tmp`;
    // G3-12：回执必须绑定 uploadVersion，防止覆盖上传复用同路径时读到陈旧回执提交错配内容。
    await writeFile(tmpPath, JSON.stringify({ ...result, uploadVersion }), { flag: 'w' });
    await rename(tmpPath, receiptPath);
  }

  private async loadReceipt(
    filePath: string,
    expectedUploadVersion?: number,
  ): Promise<UploadReceipt | null> {
    try {
      const receipt = JSON.parse(await readFile(this.receiptPath(filePath), 'utf8'));
      // G3-12：回执版本不匹配当前任务视为无效（可能残留自旧版本上传），交由重新上传。
      if (expectedUploadVersion !== undefined && receipt.uploadVersion !== expectedUploadVersion) {
        return null;
      }
      return receipt;
    } catch {
      return null;
    }
  }

  /**
   * 严格无缓存任务只有在 TDLib 明确确认本地媒体已释放后才允许删除 pending 并归还租约。
   * 首次 sendDocument 已成功但清理失败时，回执会保持 localCacheReleased=false；此处仅重试
   * releaseLocalFile，不会再次发送 Telegram 消息。
   */
  private async ensureLocalCacheReleased(
    receipt: UploadReceipt,
    filePath: string,
    uploadVersion: number,
    strictDiskLease: boolean,
  ): Promise<UploadReceipt> {
    // 严格任务必须收到明确 true 才能认为 Bot API 媒体已不占盘。旧 fork 缺少字段或
    // releaseLocalFile 失败时会在此保守失败并保留回执、pending 与租约，绝不误放行下一文件。
    if (!strictDiskLease || receipt.localCacheReleased === true) return receipt;
    await this.telegramService.releaseLocalFile(receipt.file_id);
    const released = { ...receipt, localCacheReleased: true };
    await this.persistReceipt(filePath, released, uploadVersion);
    return released;
  }

  /**
   * 账号池上传（仅非严格任务）。
   *
   * 返回 null 表示本次未使用池化（未装配 / 未启用 / 无可用候选 / 换号耗尽 / 异常），
   * 调用方据此回退单账号链路；回执中的 `sourceAccountId` 是**实际上传账号**，
   * 提交阶段必须据此登记主副本归属。
   */
  private async tryPooledUpload(filePath: string, file: File): Promise<UploadReceipt | null> {
    if (!this.accountUpload?.isActive()) {
      // 诊断：池化未生效必须可归因（未装配 / 已装配但未启用或未解析到账号），
      // 否则生产只能看到「没有池化上传日志」而无法判断原因。仅加日志，不改回退语义。
      const reason = this.accountUpload?.inactiveReason?.() ?? null;
      this.logger.debug(
        this.accountUpload
          ? `跳过池化上传：账号池未启用（或未解析到账号）${reason ? `（${reason}）` : ''}`
          : '跳过池化上传：账号池上传未装配',
      );
      return null;
    }
    try {
      const pooled = await this.accountUpload.upload({
        filename: file.originalName,
        knownLength: file.size,
        // 换号重试必须新开流：流只能被消费一次
        openStream: () => createReadStream(filePath),
      });
      if (!pooled) return null;
      return {
        file_id: pooled.fileId,
        // 池化上传不调用普通 getFile（会触发完整回源下载），路径留空
        file_path: '',
        file_size: pooled.fileSize,
        message_id: pooled.messageId || null,
        chat_id: pooled.chatId || null,
        file_unique_id: pooled.fileUniqueId,
        sourceAccountId: pooled.accountId,
      };
    } catch (error) {
      if (error instanceof AccountUploadUnavailableError) throw error;
      this.logger.warn(`账号池上传异常，回退单账号链路: ${(error as Error).message}`);
      return null;
    }
  }

  /**
   * 非 TG 后端上传（S3 / WebDAV / GDrive，按 File.storageBackend 冻结值路由）。
   *
   * 回执/版本 CAS/recoverable 恢复语义与 TG 链路完全复用；admissionOnly 任务
   * 放入 Bull 延迟队列后释放处理槽，不消耗失败次数。返回 null 表示任务已失效
   * （版本变更/已删除），调用方直接放弃本轮。
   */
  private async uploadViaStorageBackend(
    filePath: string,
    file: File,
    job: Job<FileUploadJobData>,
  ): Promise<UploadReceipt | null> {
    if (!this.storageRouter || !isRemoteStorageBackend(file.storageBackend)) {
      throw new Error('存储后端未装配，无法上传非 TG 文件');
    }
    const backendType = file.storageBackend;
    const knownLength = Number(file.size);
    if (!Number.isSafeInteger(knownLength) || knownLength < 0) {
      throw new Error('文件大小无效，无法上传存储后端');
    }
    try {
      const receipt = await this.storageRouter.upload({
        backendType,
        objectName: file.originalName,
        knownLength,
        // 换号重试必须新开流：流只能被消费一次
        openStream: () => createReadStream(filePath, { highWaterMark: 1024 * 1024 }),
      });
      return {
        file_id: '',
        file_path: '',
        file_size: receipt.size,
        message_id: null,
        chat_id: null,
        file_unique_id: null,
        storageAccountId: receipt.accountId,
        storageObjectRef: receipt.objectRef,
        // 非 TG 后端无 fork 本地媒体缓存，严格任务同样视为已释放
        localCacheReleased: true,
      };
    } catch (error) {
      // 尚未发出远端请求时（如账号额度不足/冷却中），把任务延迟重试并退出 processor，释放并发工作槽位
      if (!(error instanceof StorageUploadUnavailableError) || !error.admissionOnly) throw error;
      await this.deferAdmission(file, job, error.retryAfterMs);
      return null;
    }
  }

  private async deferAdmission(file: File, job: Job<FileUploadJobData>, retryAfterMs: number): Promise<void> {
    const current = await this.fileRepository.findOne({ where: { id: file.id } });
    if (!current || current.uploadVersion !== job.data.uploadVersion || current.isDeleted) return;
    const admissionAttempt = (job.data.admissionAttempt ?? 0) + 1;
    if (admissionAttempt > 120) throw new Error('存储账号容量持续不足，已达到等待上限');
    // 准入排队最长 120 次 × 60s ≈ 2 小时，而僵尸恢复按 updatedAt 超过 60 分钟判死。
    // 每次延后都刷新 updatedAt，否则排队中的文件会被误标「上传失败」，
    // 用户重传产生重复文件，而原任务随后又可能自愈置 ready。
    await this.fileRepository.update(
      { id: file.id, uploadVersion: job.data.uploadVersion, status: 'processing' },
      { updatedAt: new Date() },
    );
    await job.queue.add('upload', { ...job.data, admissionAttempt }, {
      jobId: fileUploadAdmissionJobId(file.id, job.data.uploadVersion, admissionAttempt),
      delay: Math.min(60_000, Math.max(1000, retryAfterMs)),
      attempts: Math.max(1, (job.opts?.attempts ?? 3) - job.attemptsMade),
      backoff: { type: 'exponential', delay: 10000 },
      removeOnComplete: 100,
      removeOnFail: 50,
    });
  }

  private async removeUploadArtifacts(
    filePath: string,
    fileId?: string,
    uploadVersion?: number,
  ): Promise<boolean> {
    // Older jobs can share the same unversioned source path.
    if (fileId && basename(filePath) === fileId) {
      const current = await this.fileRepository.findOne({ where: { id: fileId } });
      if (current && current.uploadVersion !== uploadVersion) return false;
    }
    const [sourceRemoved] = await Promise.all([
      this.removeTempFile(filePath),
      unlink(this.receiptPath(filePath)).catch(() => {}),
    ]);
    if (sourceRemoved && fileId && uploadVersion !== undefined) {
      this.uploadDiskBudget?.releaseJob(fileId, uploadVersion);
    }
    return sourceRemoved;
  }

  /**
   * 将最终失败原因安全化为可持久化的诊断摘要：
   * 不保存本地路径、控制字符、Token 或冗长堆栈，长度受限后写入 DB。
   */
  private safeFailureReason(message: string, filePath?: string): string {
    const raw = filePath ? message.split(filePath).join('临时文件') : message;
    return raw
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 1000);
  }

  @Process({ name: 'upload', concurrency: 2 })
  async uploadToTelegram(job: Job<FileUploadJobData>): Promise<void> {
    const release = this.uploadDiskBudget?.retainWorkerSource?.(job.data.filePath);
    try {
      await this.processUpload(job);
    } finally {
      release?.();
    }
  }

  private async processUpload(job: Job<FileUploadJobData>): Promise<void> {
    const { fileId, filePath, uploadVersion } = job.data;
    let strictDiskLease = job.data.strictDiskLease === true;
    const attempt = job.attemptsMade + 1;
    let file = await this.fileRepository.findOne({ where: { id: fileId } });
    if (!file) {
      this.logger.warn(`文件 ${fileId} 不存在，跳过上传`);
      await this.removeUploadArtifacts(filePath, fileId, uploadVersion);
      return;
    }
    if (file.uploadVersion !== uploadVersion) {
      if (basename(filePath) === pendingUploadName(fileId, uploadVersion)) {
        await this.removeUploadArtifacts(filePath, fileId, uploadVersion);
      }
      this.logger.warn(`忽略文件 ${fileId} 的陈旧上传任务 version=${uploadVersion}`);
      return;
    }
    // 存储后端判别（会话创建时冻结）：非 TG 走存储路由，TG 链路逐字节不变
    const isNonTelegram = isRemoteStorageBackend(file.storageBackend);

    const savedReceipt = await this.loadReceipt(filePath, uploadVersion);
    strictDiskLease ||= savedReceipt?.strictDiskLease === true;
    if (!this.isCommitted(file)) {
      if (!savedReceipt && !existsSync(filePath)) {
        if (attempt < (job.opts?.attempts ?? 3)) throw new Error(`临时文件暂不可用: ${filePath}`);
        // 覆盖上传失败先回滚原内容引用，避免原文件永久失联（B-02）
        const restoredMissing = await this.fileService.rollbackOverwriteIfSnapshot(fileId, uploadVersion);
        if (!restoredMissing) {
          await this.fileRepository.update(
            { id: fileId, uploadVersion },
            {
              status: 'error',
              uploadStage: 'failed',
              // 固定原因，不包含本地路径，避免泄露服务器目录结构
              uploadFailureReason: '临时文件缺失，上传已放弃',
            } as Partial<File>,
          );
        }
        this.logger.warn(
          `文件上传最终失败${restoredMissing ? '并回滚原内容引用' : '并标记 error'}: fileId=${fileId} uploadVersion=${uploadVersion} 原因=临时文件缺失 (第 ${attempt} 次尝试后放弃)`,
        );
        // 文件已不存在，不再占用严格模式的上传源预算。
        this.uploadDiskBudget?.releaseJob(fileId, uploadVersion);
        return;
      }

      // G3-13：CAS 升 uploading 必须校验 affected。若 0 行命中（并发覆盖/状态已变化/版本不匹配），
      // 说明本次条件不再成立，继续往下走会用陈旧假设提交，必须放弃本轮处理交给后续任务。
      const uploadUpdate = await this.fileRepository.update(
        { id: fileId, uploadVersion, uploadStage: file.uploadStage },
        { uploadStage: 'uploading' } as Partial<File>,
      );
      if (uploadUpdate.affected === 0) {
        this.logger.warn(`文件 ${fileId} 升 uploading 条件未命中（并发变更），放弃本轮`);
        return;
      }
      file = await this.fileRepository.findOneOrFail({ where: { id: fileId } });

      if (file.uploadVersion !== uploadVersion) return;
      if (file.isDeleted) {
        // 软删发生在处理途中：不再提交内容，但**必须**清掉临时文件与严格磁盘租约，
        // 否则 pending 目录与 uploadDiskBudget 会在严格模式下永久卡住后续上传（持续 429）。
        await this.removeUploadArtifacts(filePath, fileId, uploadVersion);
        return;
      }
      try {
        // 提交前捕获旧存储引用（异步覆盖场景仍指向旧对象），提交成功后共享安全清理
        const oldStorageRef = {
          storageBackend: file.storageBackend,
          storageAccountId: file.storageAccountId,
          storageObjectRef: file.storageObjectRef,
        };
        let result = savedReceipt;
        if (!result) {
          if (isNonTelegram) {
            // 非 TG 后端：按冻结的 storageBackend 选号上传（配额/健康/带宽感知）
            result = await this.uploadViaStorageBackend(filePath, file, job);
            if (!result) return;
          } else {
            // 池化优先（仅非严格任务）：按权重/健康/容量选号上传，并记录**实际上传账号**；
            // 严格任务保留单账号链路，以维持 noCache/localCacheReleased/releaseLocalFile 契约。
            if (strictDiskLease) {
              // 诊断：严格任务跳过池化是**按设计**（非池化失效），明确记录避免生产误判。
              this.logger.debug('严格磁盘租约任务按设计跳过池化上传（保留 fork 本地媒体释放契约）');
            }
            let pooled: UploadReceipt | null;
            try {
              pooled = strictDiskLease ? null : await this.tryPooledUpload(filePath, file);
            } catch (error) {
              if (!(error instanceof AccountUploadUnavailableError) || !error.admissionOnly) throw error;
              await this.deferAdmission(file, job, error.retryAfterMs);
              return;
            }
            result = pooled ?? await this.telegramService.uploadFile(
              createReadStream(filePath),
              file.originalName,
              undefined,
              file.size,
              { noCache: strictDiskLease },
            );
          }
          // DB 提交失败前先原子保存回执，Bull 重试/进程重启可直接恢复提交。
          // 严格策略一并冻结，避免重启后配置热切换让旧任务重新生成缓存或漏做本地媒体释放。
          await this.persistReceipt(filePath, { ...result, strictDiskLease }, uploadVersion);
        }
        // 严格磁盘租约的本地媒体释放是 TG fork 专属契约，非 TG 后端跳过
        if (!isNonTelegram) {
          result = await this.ensureLocalCacheReleased(result, filePath, uploadVersion, strictDiskLease);
        }
        // 回执（含历史/陈旧回执）必须包含有效远端引用，否则视为提交失败，
        // 避免把空引用写入 DB 造成“假成功”。TG 校验 file_id；非 TG 校验对象引用。
        if (isNonTelegram) {
          if (!result?.storageObjectRef || !String(result.storageObjectRef).trim()) {
            throw new Error('存储远端回执缺少有效对象引用，无法完成提交');
          }
        } else if (!result?.file_id || !String(result.file_id).trim()) {
          throw new Error('Telegram 远端回执缺少有效 file_id，无法完成提交');
        }
        // 远端结果是幂等提交点：一次原子更新同时写入远端引用、清空历史失败原因并置 remote_committed。
        // G3-13：校验 affected，若 0 行命中（并发覆盖导致 uploadVersion 已变），不得把旧版本内容覆盖到新记录上。
        const commitUpdate = await this.fileRepository.update(
          { id: fileId, uploadVersion },
          (isNonTelegram ? {
            filename: file.originalName,
            telegramFileId: '',
            telegramFilePath: '',
            telegramSourceAccountId: null,
            telegramChatId: null,
            telegramMessageId: null,
            telegramFileUniqueId: null,
            storageBackend: file.storageBackend,
            storageAccountId: result.storageAccountId ?? null,
            storageObjectRef: result.storageObjectRef ?? null,
            uploadStage: 'remote_committed',
            uploadFailureReason: null,
          } : {
            filename: result.file_id,
            telegramFileId: result.file_id,
            telegramFilePath: result.file_path || '',
            telegramSourceAccountId: result.sourceAccountId ?? null,
            telegramChatId: result.chat_id ?? null,
            telegramMessageId: result.message_id ?? null,
            telegramFileUniqueId: result.file_unique_id ?? null,
            // 跨后端覆盖（S3/WebDAV/GDrive → Telegram）：必须把存储判别字段切回 telegram
            // 并清空旧远端引用，否则下载链路仍会按旧后端去取一个已被本次覆盖作废的对象。
            // 非 TG 分支已对称清空 telegram* 字段，这里补齐反方向。
            storageBackend: 'telegram',
            storageAccountId: null,
            storageObjectRef: null,
            uploadStage: 'remote_committed',
            uploadFailureReason: null,
          }) as Partial<File>,
        );
        if (commitUpdate.affected === 0) {
          this.logger.warn(`文件 ${fileId} 远端提交条件未命中（版本已变更），放弃本轮提交`);
          throw new Error('远端提交条件未命中（uploadVersion 已变更）');
        }
        // 非 TG 覆盖：新引用已提交，旧对象经共享检查 best-effort 清理（绝不影响提交结论）
        if (
          isNonTelegram
          && oldStorageRef.storageObjectRef
          && (oldStorageRef.storageObjectRef !== result.storageObjectRef
            || oldStorageRef.storageAccountId !== result.storageAccountId)
        ) {
          void this.objectCleanup.cleanupNonTelegramObject(oldStorageRef);
        }
        // TG 覆盖：旧引用若是非 TG 后端（S3/WebDAV/GDrive），同样要清掉那个远端对象，
        // 否则切换后端后旧对象永久残留（用户已改用 Telegram，不会再有路径去清理它）。
        if (
          !isNonTelegram
          && oldStorageRef.storageBackend
          && oldStorageRef.storageBackend !== 'telegram'
          && oldStorageRef.storageObjectRef
        ) {
          void this.objectCleanup.cleanupNonTelegramObject(oldStorageRef);
        }
      } catch (error) {
        this.logger.warn(`文件远端上传或提交失败 (fileId=${fileId}, 第 ${attempt} 次): ${(error as Error).message}`);
        const remoteReceipt = await this.loadReceipt(filePath, uploadVersion);
        if (attempt >= (job.opts?.attempts ?? 3) && !remoteReceipt) {
          // 覆盖上传失败先回滚原内容引用，避免原文件永久失联（B-02）
          const restoredExhausted = await this.fileService.rollbackOverwriteIfSnapshot(fileId, uploadVersion);
          if (!restoredExhausted) {
            await this.fileRepository.update(
              { id: fileId, uploadVersion },
              {
                status: 'error',
                uploadStage: 'failed',
                uploadFailureReason: this.safeFailureReason((error as Error).message || '远端上传/提交失败', filePath),
              } as Partial<File>,
            );
          }
          this.logger.warn(
            `文件上传最终失败${restoredExhausted ? '并回滚原内容引用' : '并标记 error'}: fileId=${fileId} uploadVersion=${uploadVersion} 原因=远端上传/提交重试耗尽，无远端回执`,
          );
          await this.removeUploadArtifacts(filePath, fileId, uploadVersion);
        } else if (attempt >= (job.opts?.attempts ?? 3) && remoteReceipt) {
          // G3-14：远端已成功（有回执）但 DB 提交失败且重试耗尽。回执无人消费会导致内容已上传、
          // 引用却写不进 DB。标记 recoverable 状态并保留本地文件/回执，由恢复任务凭回执提交，
          // 避免逼用户整文件重传。
          await this.fileRepository.update(
            { id: fileId, uploadVersion },
            {
              uploadStage: 'recoverable',
              uploadFailureReason: this.safeFailureReason((error as Error).message || '远端已提交但 DB 写入失败，等待恢复', filePath),
            } as Partial<File>,
          );
          this.logger.warn(
            `文件上传标记 recoverable（有远端回执但提交失败）: fileId=${fileId} uploadVersion=${uploadVersion}，交由恢复任务凭回执提交`,
          );
        }
        // 已有远端回执时必须保留本地文件/回执，后续以相同确定性 jobId 恢复 DB 提交。
        throw error;
      }
    }

    // 重新读取提交点，进程在 Telegram 成功后重启时会直接从这里恢复，绝不再次上传原文件。
    file = await this.fileRepository.findOneOrFail({ where: { id: fileId } });
    if (file.uploadVersion !== uploadVersion || !this.isCommitted(file)) return;

    // 收紧 ready 置位：必须有有效远端引用，防止“假成功”死链进入 ready。
    // TG 校验 telegramFileId；非 TG 校验 storageObjectRef。
    // 缺少有效远端引用时不得置 ready，而是条件更新标记 error（不覆盖并发新上传）。
    const remoteFileId = isNonTelegram
      ? file.storageObjectRef?.trim?.()
      : file.telegramFileId?.trim?.();
    if (!remoteFileId) {
      // 新内容无有效远端引用＝不可用；覆盖场景回滚原内容而不是把原文件标 error（B-02）
      const restoredNoRef = await this.fileService.rollbackOverwriteIfSnapshot(fileId, uploadVersion);
      if (!restoredNoRef) {
        await this.fileRepository.update(
          { id: fileId, uploadVersion },
          {
            status: 'error',
            uploadStage: 'failed',
            uploadFailureReason: isNonTelegram
              ? '存储远端提交缺少有效对象引用，已标记上传失败'
              : 'Telegram 远端提交缺少有效 file_id，已标记上传失败',
          } as Partial<File>,
        );
      }
      this.logger.warn(
        `文件 ${fileId} 置 ready 前缺少有效远端引用（backend=${file.storageBackend}），${restoredNoRef ? '已回滚原内容引用' : '已标记 error（禁止假成功）'}`,
      );
      await this.removeUploadArtifacts(filePath, fileId, uploadVersion);
      return;
    }

    try {
      if (file.uploadStage !== 'committed') {
        // 严格小盘模式不让衍生媒体与 pending 上传源重叠写盘；后续按需缩略图请求
        // 会在原文件临时源已清理后处理。普通模式仍复用本地源，避免上传后完整回源下载。
        if (!strictDiskLease) {
          if (file.mimeType?.startsWith('video/')) {
            await this.fileService.generateAndSaveVideoCover(file, { sourcePath: filePath });
          } else if (file.mimeType?.startsWith('image/')) {
            await this.fileService.generateAndSaveThumbnail(file, {
              sourcePath: filePath,
              allowRemoteSource: false,
            });
          }
        }
        await this.fileRepository.update(
          { id: fileId, uploadVersion },
          { uploadStage: 'committed' } as Partial<File>,
        );
      }
    } catch (error) {
      // 衍生媒体失败不回滚远端提交点，也不触发 Bull 原文件重试。
      this.logger.warn(`文件 ${fileId} 衍生媒体生成失败，原文件已提交: ${(error as Error).message}`);
    }

    // 收尾最后一步才置 ready，避免 ThumbnailService 使用旧实体状态覆盖 ready。
    // 条件更新同时保护 uploadVersion 和当前状态，防止并发覆盖写入。
    // 预热（FileService.startCachePrewarm）不置状态，因此这里的条件更新是唯一置 ready 入口，
    // 命中后来源登记与镜像触发必然执行。
    //
    // 必须经 `databaseQuery()` + `RETURNING id`：PG 的 UPDATE 返回 `[rows, rowCount]` 元组，
    // 直接读 `rowCount/affected` 在 PG 下两个字段均为 undefined（判断恒假），
    // 0 行命中时不会跳过收尾——这正是团队历史上两起静默失效的同一根因。
    // 置 ready 之前先把双写状态落成 pending：否则「已置 ready、尚未进入双写」之间
    // 进程退出时，文件会永久停在 none——Bull 重试读到已 ready 就被状态守卫挡回，
    // 而重试扫描只扫 pending/failed，两条恢复路径都不会再尝试镜像。
    //
    // 但**必须先确认缓存模式已开启**：`mirrorGDriveCache` 在模式关闭时会直接返回、
    // 不改状态；若这里无条件置 pending，模式关闭期间上传的文件会一直挂在 pending 上，
    // 等缓存模式以后被打开时，重试扫描会把它们当作「待补镜像」全部上传，
    // 白白消耗 GDrive 空间与带宽（这些文件创建时本就没打算缓存）。
    if (!isNonTelegram) {
      const cacheModeEnabled = await this.storageRouter
        ?.isGDriveCacheModeEnabled()
        .catch(() => false) ?? false;
      if (cacheModeEnabled) {
        await this.fileRepository.update(
          { id: fileId, uploadVersion, gdriveCacheStatus: 'none' },
          { gdriveCacheStatus: 'pending' } as Partial<File>,
        ).catch((error: unknown) => {
          this.logger.warn(`文件 ${fileId} 预置双写 pending 失败（不影响上传）：${(error as Error).message}`);
        });
      }
    }

    const readyRows = await databaseQuery<Array<{ id: string }>>(
      this.fileRepository.manager,
      'UPDATE files SET status = $1, "uploadFailureReason" = NULL, "overwriteSnapshot" = NULL WHERE id = $2 AND status IN ($3, $4) AND "uploadVersion" = $5 AND "isDeleted" = false RETURNING id',
      ['ready', fileId, 'processing', 'error', uploadVersion],
      getDatabaseType(),
    );
    if (!Array.isArray(readyRows) || readyRows.length === 0) {
      // 条件未命中分两种：版本已变（本轮内容作废，交给新版本任务）与**同版本已 ready**
      // （上一轮在置 ready 之后、清理产物之前崩溃）。后者必须做幂等收尾——
      // 否则 pending 临时文件与严格磁盘租约将永久不释放，后续上传持续 429。
      const current = await this.fileRepository.findOne({ where: { id: fileId } });
      if (current && current.uploadVersion === uploadVersion && current.status === 'ready') {
        this.logger.warn(`文件 ${fileId} 已是同版本 ready 态（上次收尾中断），执行幂等收尾`);
        await this.removeUploadArtifacts(filePath, fileId, uploadVersion);
        return;
      }
      this.logger.warn(`文件 ${fileId} 置 ready 条件未命中（状态或版本已变化），跳过本轮收尾`);
      await this.removeUploadArtifacts(filePath, fileId, uploadVersion);
      return;
    }

    // 主副本远端定位登记 + 镜像触发（best-effort；失败只告警，不影响上传结论）。
    // 回执在远端提交时已原子落盘，重启恢复路径同样能取到定位信息。
    // 非 TG 后端无主副本定位/镜像扩散概念，显式跳过。
    try {
      const receipt = await this.loadReceipt(filePath, uploadVersion);
      if (!isNonTelegram && receipt?.chat_id && receipt.message_id) {
        await this.fileService.registerPrimaryTelegramSource(file, {
          file_id: receipt.file_id,
          chat_id: receipt.chat_id,
          message_id: receipt.message_id,
          file_unique_id: receipt.file_unique_id ?? null,
        }, receipt.sourceAccountId ?? null);
        void this.fileService.triggerMirrorForFile(file, {
          chat_id: receipt.chat_id,
          message_id: receipt.message_id,
        }, receipt.sourceAccountId ?? null);
      }
    } catch (error) {
      this.logger.warn(
        `文件 ${fileId} 主副本定位登记/镜像触发失败（不影响上传结果）：${(error as Error).message}`,
      );
    }

    // Google 双写（主存储为 Telegram 时镜像一份至 GDrive 账号池）。
    // 状态机、失败退避与重试取源统一收口在 FileService：失败会标记 failed，
    // 由扫描任务从 Telegram 回源重试（本地临时文件随后即被清理）。
    if (!isNonTelegram) {
      await this.gdriveMirror.mirrorGDriveCache(fileId, { localPath: filePath });
    }

    await this.removeUploadArtifacts(filePath, fileId, uploadVersion);
    this.logger.log(`文件上传完成: ${fileId}`);
  }
}
