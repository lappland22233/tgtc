import { HttpStatus, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Readable } from 'stream';
import { File } from '../common/entities/file.entity';
import { TelegramService } from '../telegram/telegram.service';
import { defaultBotAccountId } from './telegram-account-id';
import { DownloadResourceException, DOWNLOAD_ERROR_CODES, DOWNLOAD_RESOURCE_DEFAULTS } from './download-resource-coordinator.service';
import { maskIdentifier } from '../telegram-accounts/telegram-account-view';
import { StorageDownloadUnavailableError, isRemoteStorageBackend } from '../storage/storage.types';
import { StorageRouterService } from '../storage/storage-router.service';
import { AccountAwareDownloadService } from '../telegram-account-pool/account-aware-download.service';
import { FileCopyService } from '../telegram-account-pool/file-copy.service';
import { TelegramMirrorLazyTriggerService } from '../telegram-mirror/telegram-mirror-lazy-trigger.service';
import { UserPreferredDownloadService } from './user-preferred-download.service';

/**
 * A-04：文件回源路由（存储后端 / user 账号优先 / 账号池 / 单账号兜底）。
 * 从 FileService 拆出：只依赖注入的回源客户端与配置，不持有 FileService 的任何状态，
 * 因此 GDrive 镜像、下载取流、预览等入口可共用同一份归属与降级判定。
 */
@Injectable()
export class FileSourceRouterService {
  private readonly logger = new Logger(FileSourceRouterService.name);

  constructor(
    private readonly telegramService: TelegramService,
    private readonly configService: ConfigService,
    // 以下均为可选增强路径：未装配时逐字节等价于原单账号链路。
    // 联合类型必须显式 @Inject，否则运行时只发出 Object 并静默降级 null。
    @Optional() @Inject(StorageRouterService)
    private readonly storageRouter: StorageRouterService | null = null,
    @Optional() @Inject(AccountAwareDownloadService)
    private readonly accountAwareDownload: AccountAwareDownloadService | null = null,
    @Optional() @Inject(FileCopyService)
    private readonly fileCopies: FileCopyService | null = null,
    @Optional() @Inject(TelegramMirrorLazyTriggerService)
    private readonly lazyMirrorTrigger: TelegramMirrorLazyTriggerService | null = null,
    @Optional() @Inject(UserPreferredDownloadService)
    private readonly userPreferredDownload: UserPreferredDownloadService | null = null,
  ) {}

  /**
   * 统一的存储回源分发器（可插拔存储改造）。
   *
   * **租约契约**：当本方法作为 `fetchFn` 交给 `FileCacheService` / `CacheSessionCoordinator`
   * 调用时，调用方**已经持有**同权重的上行租约（build / spool / direct 三条路径都在
   * 取到 `lease` 之后才调用 fetchFn）。因此这些调用点必须传 `upstreamLeaseHeld: true`，
   * 否则 user 账号路径会再申请一次同权重租约：一次 4GiB 传输占 16 权重（而非 8），
   * 且多余的申请在预算耗尽后会空等到超时，把唯一 user 账号冷却掉。
   *
   * 非 TG 文件（s3/webdav/gdrive）经存储路由取流：对象引用与账号强绑定，
   * 账号不可用时 fail-closed 返回可诊断 503（绝不跨账号猜测）；
   * TG 文件原样走 openTelegramSourceStream（池化副本 + 回退矩阵逐字节不变）。
   * 缓存/Range/预览/分享层对本分发器透明，语义零改动。
   */
  async openSourceStream(
    file: File,
    expectedSize: number,
    options?: { noCache?: boolean; upstreamLeaseHeld?: boolean },
  ): Promise<{ stream: Readable; info: { file_id: string; file_path: string; file_size: number } }> {
    if (!isRemoteStorageBackend(file.storageBackend)) {
      return this.openTelegramSourceStream(file, expectedSize, options);
    }
    const accountId = (file.storageAccountId || '').trim();
    const objectRef = (file.storageObjectRef || '').trim();
    if (!this.storageRouter || !accountId || !objectRef) {
      this.logger.error(`非 TG 文件存储引用缺失或路由未装配（file=${file.id}，backend=${file.storageBackend}）`);
      throw new DownloadResourceException({
        status: HttpStatus.SERVICE_UNAVAILABLE,
        errorCode: DOWNLOAD_ERROR_CODES.SERVER_BUSY,
        message: '文件暂不可用：存储引用缺失，请联系管理员',
        scope: 'upstream',
        queueReason: 'upstream',
        retryAfterMs: DOWNLOAD_RESOURCE_DEFAULTS.RETRY_AFTER_MS,
      });
    }
    try {
      const opened = await this.storageRouter.openDownloadStream({
        backendType: file.storageBackend,
        accountId,
        objectRef,
        expectedSize,
      });
      return {
        stream: opened.stream,
        // file_path 留空：非 TG 后端无「路径恢复」概念，maybeWriteBackRecoveredPath 自然跳过
        info: { file_id: objectRef, file_path: '', file_size: opened.size || expectedSize },
      };
    } catch (error) {
      if (error instanceof StorageDownloadUnavailableError) {
        this.logger.warn(
          `存储后端回源不可用（file=${file.id}，backend=${file.storageBackend}，原因=${error.reason}）`,
        );
        throw new DownloadResourceException({
          status: HttpStatus.SERVICE_UNAVAILABLE,
          errorCode: DOWNLOAD_ERROR_CODES.SERVER_BUSY,
          message: error.message,
          scope: 'upstream',
          queueReason: 'upstream',
          retryAfterMs: DOWNLOAD_RESOURCE_DEFAULTS.RETRY_AFTER_MS,
        });
      }
      throw error;
    }
  }

  /**
   * 统一的 Telegram 回源入口（阶段 4：Web 上传文件接入账号池）。
   *
   * 行为约定：
   * - 账号池可用且该文件已有副本记录 → 按负载选号回源（失败自动换号，账号级冷却）；
   * - 池化失败但来源账号可确认（非默认 Bot 的池内账号）→ 先用该账号自己的 `file_id` 兜底；
   * - 来源账号兜底也失败且来源是**非默认 Bot** → fail-closed：拒绝跨账号回退，返回可诊断
   *   503（`file_id` 按账号隔离，用默认 Bot 去取是跨账号误用）；
   * - 其他任何情况（未装配 / 未启用 / 无副本 / 来源为空或即默认 Bot）→ **原单账号链路**，
   *   不改变返回结构与 Range/缓存语义。
   *
   * 老文件补扩散（受控懒触发）：进入账号池分支时向懒触发服务「问一声」——副本不足则
   * 补建镜像任务（零字节，执行仍由镜像任务队列承担）。该调用 fire-and-forget、
   * **不参与本次取流决策**，也不改变 Range/缓存/准入语义。
   *
   * 安全：这里只做「取流」选择，绝不把 A 账号的 `file_id` 交给 B 账号——
   * 每个候选副本都带有它自己的 `file_id`（副本表事实）。
   */
  /**
   * 尝试用 user 账号回源站内文件；返回 null 表示未命中（调用方继续 Bot 链路）。
   *
   * 锚点归属依次尝试 `file:<id>` 与 `fileUnique:<内容标识>`：镜像任务按这两种归属建锚点，
   * 老文件可能只有其中之一。
   */
  private async tryUserPreferredStream(
    file: File,
    expectedSize: number,
    _noCache: boolean,
    upstreamLeaseHeld = false,
  ): Promise<{ stream: Readable; info: { file_id: string; file_path: string; file_size: number } } | null> {
    const preferred = this.userPreferredDownload;
    if (!preferred) return null;
    const owners: Array<{ ownerType: 'file' | 'fileUnique'; ownerId: string }> = [
      { ownerType: 'file', ownerId: file.id },
    ];
    const uniqueId = (file.telegramFileUniqueId || '').trim();
    if (uniqueId) owners.push({ ownerType: 'fileUnique', ownerId: uniqueId });

    for (const owner of owners) {
      const opened = await preferred.tryOpen({
        ownerType: owner.ownerType,
        ownerId: owner.ownerId,
        expectedSize,
        upstreamLeaseHeld,
        // `file` 归属要核对版本：覆盖上传后该锚点仍指向旧内容，直接用会返回过期字节
        expectedSourceMessageId: owner.ownerType === 'file' ? file.telegramMessageId : null,
      });
      if (opened) {
        return {
          stream: opened.stream,
          // user 流没有 Bot API 的 file_path 概念，不回写路径
          info: { file_id: opened.info.file_id, file_path: '', file_size: opened.info.file_size || expectedSize },
        };
      }
    }
    return null;
  }

  async openTelegramSourceStream(
    file: File,
    expectedSize: number,
    options?: { noCache?: boolean; upstreamLeaseHeld?: boolean },
  ): Promise<{ stream: Readable; info: { file_id: string; file_path: string; file_size: number } }> {
    const noCache = options?.noCache === true;
    const poolDownload = this.accountAwareDownload;
    const defaultAccountId = defaultBotAccountId(this.configService);

    // 临时能力：优先用 Premium 用户账号（MTProto）回源。开关关闭时该方法直接返回 null，
    // 后续链路与改造前逐字节一致（fail-open：任何失败都继续走 Bot）。
    if (this.userPreferredDownload?.isEnabled()) {
      const userIdOpened = await this.tryUserPreferredStream(
        file,
        expectedSize,
        noCache,
        options?.upstreamLeaseHeld === true,
      )
        .catch((error: unknown) => {
          this.logger.debug(
            `user 优先回源异常，回退 Bot（file=${file.id}）：`
            + `${error instanceof Error ? error.message : String(error)}`,
          );
          return null;
        });
      if (userIdOpened) return userIdOpened;
    }

    if (poolDownload?.isActive() && this.fileCopies) {
      // 下载冷路径上的老文件补扩散：是否建单由懒触发服务按「冷却窗口 + 副本缺口 + 源锚点」
      // 自行判定。这里再兜一层 try/catch：补扩散的任何失败都不得改变下载行为（fail-open）。
      try {
        this.lazyMirrorTrigger?.maybeTrigger('file', file.id);
      } catch (error) {
        this.logger.warn(
          `老文件补扩散懒触发失败（file=${file.id}，不影响下载）：`
          + `${error instanceof Error ? error.message : String(error)}`,
        );
      }
      try {
        // 按不可变的 Telegram 内容标识选号；file.id 在覆盖上传时不变，旧副本不能按它分流。
        const uniqueId = (file.telegramFileUniqueId || '').trim();
        const copies = uniqueId ? await this.fileCopies.listReady('fileUnique', uniqueId) : [];
        if (copies.length > 0) {
          const opened = await poolDownload.openStream({
            ownerType: 'fileUnique',
            ownerId: uniqueId,
            expectedSize,
            noCache,
            fileName: file.originalName || file.filename,
            defaultAccountId,
            openDefault: (fileId: string) => this.telegramService.getRealtimeFileStream(fileId, expectedSize, { noCache }),
          });
          if (opened) {
            return {
              stream: opened.stream,
              // 池化副本的 file_path 属于该账号的 Bot API 实例，不回写主副本路径
              info: { file_id: opened.info.file_id, file_path: '', file_size: opened.info.file_size },
            };
          }
          this.logger.warn(`账号池回源未取得流，回退单账号链路（file=${file.id}）`);
        }
      } catch (error) {
        this.logger.warn(
          `账号池回源异常，回退单账号链路（file=${file.id}）：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    // 单账号兜底必须**归属正确**：池化上传产生的 `file_id` 只属于当时的上传账号，
    // 用默认 Bot 去取会得到 502/无效 file_id。记录来源账号且它不是默认 Bot 时，
    // 先用该账号自己的 `file_id` 回源（这正是「不把 A 的 file_id 交给 B」的落点）。
    const sourceAccountId = (file.telegramSourceAccountId || '').trim();
    const fallbackAccountId = sourceAccountId || defaultAccountId;
    const requiresSourceAccount = Boolean(sourceAccountId && sourceAccountId !== defaultAccountId);
    const usePoolFallback = Boolean(poolDownload?.isActive() && fallbackAccountId &&
      (requiresSourceAccount || poolDownload.hasAccount?.(fallbackAccountId)));
    if (usePoolFallback && poolDownload && fallbackAccountId) {
      try {
        const opened = await poolDownload.openSourceStream({
          accountId: fallbackAccountId,
          fileId: file.telegramFileId || file.filename,
          expectedSize,
          noCache,
          ...(fallbackAccountId === defaultAccountId ? {
            openStandard: () => this.telegramService.getRealtimeFileStream(
              file.telegramFileId || file.filename, expectedSize, { noCache },
            ),
          } : {}),
        });
        if (opened) {
          return {
            stream: opened.stream,
            info: { file_id: opened.info.file_id, file_path: '', file_size: opened.info.file_size },
          };
        }
        this.logger.warn(
          `来源账号 ${maskIdentifier(fallbackAccountId)} 回源未取得流（file=${file.id}）：账号可能已禁用或不在池内`,
        );
      } catch (error) {
        this.logger.warn(
          `来源账号 ${sourceAccountId} 回源异常（file=${file.id}）：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    // 5a fail-closed（安全对齐 Bot 直链路径的回退矩阵）：池化取流与源账号兜底都已失败。
    // 为什么不能无条件落入默认链路：`file_id` 按账号隔离——来源账号是**非默认 Bot 的
    // 池内账号**时，它的 `file_id` 只对该账号有效，用默认 Bot 去取会得到上游错误/无效引用
    // （归属可确认 ≠ 身份一致）。这里宁可返回可诊断 503，也绝不跨账号误用；与
    // telegram-bot-public.controller 的 acquireUpstreamStream 同一安全矩阵与计数口径。
    if (usePoolFallback || requiresSourceAccount) {
      // 脱敏输出：只保留账号 id 末 4 位，不打印 file_id（与账号池日志规范一致）
      this.logger.error(
        `来源账号 ${maskIdentifier(fallbackAccountId || '')} 回源不可用，按安全策略拒绝跨账号回退默认 Bot（file=${file.id}）`,
      );
      // 与直链路径同口径计数（unresolved）：供告警识别「归属不可确认」的影响面
      poolDownload?.bumpCounter('unresolved');
      throw new DownloadResourceException({
        status: HttpStatus.SERVICE_UNAVAILABLE,
        errorCode: DOWNLOAD_ERROR_CODES.SERVER_BUSY,
        message: '文件暂不可用：来源账号当前不可用（限流或满载），请稍后重试',
        scope: 'upstream',
        queueReason: 'upstream',
        retryAfterMs: DOWNLOAD_RESOURCE_DEFAULTS.RETRY_AFTER_MS,
      });
    }

    // 其余情况（来源账号为空 = 历史单账号数据；来源账号即默认 Bot = 身份一致）回退安全，
    // 保持既有默认链路不变。
    return this.telegramService.getRealtimeFileStream(
      file.telegramFileId || file.filename,
      expectedSize,
      { noCache },
    );
  }

}
