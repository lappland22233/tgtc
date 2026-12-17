import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { Readable } from 'stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { constants, promises as fs } from 'fs';
import type { FileHandle } from 'fs/promises';
import * as path from 'path';
import FormData from 'form-data';
import { classifyDegradableFields, readTelegramErrorBody, readTelegramRetryAfter, TelegramFileNotFoundError, TelegramRateLimitError, TelegramRequestRejectedError, TelegramStreamPathError } from './telegram.errors';
import type { TelegramSendMessageResult, TelegramTextSendOptions, TelegramUpdate } from './telegram.types';

interface TelegramMedia {
  file_id?: string;
  file_unique_id?: string;
  file_size?: number;
}

interface TelegramMediaResult {
  document?: TelegramMedia;
  animation?: TelegramMedia;
  video?: TelegramMedia;
  audio?: TelegramMedia;
  voice?: TelegramMedia;
  /** 上传产生的消息 ID 与所在 chat（用户账号无源复制需要用它定位源消息）。 */
  message_id?: number;
  chat?: { id?: number };
  /** 自建 Bot API 严格无缓存扩展：false 表示远端消息成功但 TDLib 本地副本待释放。 */
  local_cache_released?: boolean;
}

interface TelegramStreamRequestOptions {
  signal?: AbortSignal;
  deferRateLimit?: boolean;
}

class LocalPathDeniedError extends Error {}

function isChildPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

@Injectable()
export class TelegramService {
  private readonly logger = new Logger(TelegramService.name);
  private readonly botToken: string;
  private readonly chatId: string;
  private readonly apiBase: string;
  private readonly fileBase: string;
  private readonly fileStreamingEnabled: boolean;
  private readonly fileStreamingBase: string;
  private readonly fileStreamingTimeoutMs: number;

  /**
   * 首字节前可安全重试的瞬时 HTTP 状态码（仅在 `retryTransient` 显式启用时生效）。
   * 注意：流式端点的 502/504 会先被归类为「流上下文不可用」并走单次强制回源，
   * 不会走到这里的盲目重试——TDLib 本地路径陈旧时重试同一端点只会浪费一个超时周期。
   */
  private static readonly TRANSIENT_RETRY_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);
  /** 瞬时重试退避（毫秒）：1s / 3s，附加抖动避免并发请求同时重试形成风暴 */
  private static readonly TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [1000, 3000];
  /** 首字节前可重试的网络层错误码（不含超时：超时由首字节/空闲超时兜底，重试只会翻倍等待） */
  private static readonly RETRYABLE_TRANSPORT_CODES: ReadonlySet<string> = new Set([
    'ECONNRESET',
    'ECONNREFUSED',
    'EPIPE',
    'EAI_AGAIN',
    'ENETUNREACH',
    'EHOSTUNREACH',
    'ENETDOWN',
  ]);
  /**
   * 本地 Bot API 文件存储的允许根目录（白名单）。
   * 自建 telegram-bot-api 时 getFile 可能返回本地绝对路径，
   * 仅允许读取此目录内的文件；未配置时本地读取将被拒绝（fail-closed）。
   */
  private readonly localFileBase: string;
  private localRoot?: Promise<string>;
  /**
   * 进程内恢复去重表（R9）：按 fileId 合并单次强制回源 Promise，
   * 避免共享同一 file_id 的复制记录并发触发重复回源。完成后立即删除。
   */
  private readonly recoveryInFlight = new Map<string, Promise<{ file_id: string; file_path: string; file_size: number }>>();

  constructor(private configService: ConfigService) {
    // 注意：botToken 在构造函数中一次性读取，不支持热更新
    // 如需更换 Token 需重启服务
    this.botToken = this.configService.get<string>('TELEGRAM_BOT_TOKEN') || '';
    this.chatId = this.configService.get<string>('TELEGRAM_CHAT_ID') || '';
    // 支持自建 API 代理绕过官方限流: 设置 TELEGRAM_API_BASE 即可
    // 默认 https://api.telegram.org，自建代理如 http://localhost:8081
    const base = this.configService.get<string>('TELEGRAM_API_BASE') || 'https://api.telegram.org';
    this.apiBase = `${base}/bot`;
    this.fileBase = `${base}/file/bot`;
    const streamingBaseConfig = this.configService.get<string>('TELEGRAM_FILE_STREAM_BASE')?.trim();
    // 显式配置二改 API 流式端口即视为启用，避免只设置新端口后仍静默走标准
    // /file/bot/<file_path> 下载；TELEGRAM_FILE_STREAMING_ENABLED=false 仍可强制关闭。
    const streamingEnabledConfig = this.configService.get<string>('TELEGRAM_FILE_STREAMING_ENABLED')?.trim().toLowerCase();
    this.fileStreamingEnabled = streamingEnabledConfig === 'false'
      ? false
      : streamingEnabledConfig === 'true' || Boolean(streamingBaseConfig);
    const streamingBase = streamingBaseConfig || base;
    this.fileStreamingBase = streamingBase.replace(/\/$/, '');
    const streamingTimeoutSeconds = Number(this.configService.get<string>('TELEGRAM_FILE_STREAM_TIMEOUT_SECONDS'));
    // 默认 180s：必须大于 Bot API 的首字节超时（默认 120s），否则外层 HTTP 会先断开，
    // 让冷启动失败表现为无法分类的网络错误而不是可恢复的 504。
    this.fileStreamingTimeoutMs = Number.isFinite(streamingTimeoutSeconds) && streamingTimeoutSeconds > 0
      ? streamingTimeoutSeconds * 1000
      : 180_000;
    // 本地文件白名单根目录，如 /var/lib/telegram-bot-api 或容器内 tmp 目录
    this.localFileBase = this.configService.get<string>('TELEGRAM_LOCAL_FILE_DIR') || '';

    if (!this.botToken || this.botToken.startsWith('0000000000') || this.botToken === 'your-telegram-bot-token') {
      this.logger.warn('TELEGRAM_BOT_TOKEN 未配置或为占位符，文件上传将不可用。请在 .env 中设置有效的 Bot Token。');
    }
    if (!this.chatId) {
      this.logger.warn('TELEGRAM_CHAT_ID 未配置，文件上传将不可用。请在 .env 中设置 TELEGRAM_CHAT_ID。');
    }
  }

  /**
   * 从字符串中移除 Bot Token，防止泄露到错误日志。
   * G4-11：除 URL 形态（/bot<token>/）外，用 token 字面值全局替换，
   * 覆盖网络层错误 config.url 原样携带 token 的场景。
   */
  private redactToken(str: string): string {
    let out = str.replace(/\/bot[^/]+\//g, '/bot[REDACTED]/');
    if (this.botToken) {
      out = out.split(this.botToken).join('[REDACTED]');
    }
    return out;
  }

  /**
   * 对任意错误对象脱敏其中可能携带 Bot Token 的 message / config.url。
   * 必须在响应分支之外对所有错误执行（G4-11），网络层错误（无 response）
   * 同样可能把 token 原样带出。
   */
  private redactError(error: unknown): void {
    if (!error || typeof error !== 'object') return;
    const e = error as { message?: string; config?: { url?: string } };
    if (typeof e.message === 'string') {
      e.message = this.redactToken(e.message);
    }
    if (e.config && typeof e.config.url === 'string') {
      e.config.url = this.redactToken(e.config.url);
    }
  }

  /**
   * 安全化 Telegram 400 错误描述：脱敏 Bot Token、清理控制字符、
   * 规范化空白并限制长度，避免敏感信息或冗长响应进入日志与持久化字段。
   */
  /**
   * 把 400 的 description 归因到「可剥离的可选项」。
   *
   * 返回空数组表示无法精确归因。注意这里**不**用于判定"是否该降级"——永久性错误
   * （拉黑、无写权限）由 {@link isPermanentRejection} 单独识别，因为它们的特征是
   * "换什么格式都会失败"，而不是"归因不到具体字段"。
   */
  private safeTelegramDescription(description: string): string {
    const cleaned = this.redactToken(description)
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return 'Telegram API 请求参数错误，请检查相关配置';
    return cleaned.slice(0, 500);
  }

  /**
   * 判断 Telegram 描述是否为“文件永久不存在”类错误。
   * 本地 Bot API / 官方 API 对失效 file_id 的描述格式不统一，
   * 常见变体：invalid file_id、file not found、FILE_ID_INVALID、file is too big 除外。
   */
  private isTelegramFileNotFoundError(description: string): boolean {
    const lower = description.toLowerCase();
    return (
      lower.includes('invalid file_id')
      || lower.includes('file not found')
      || lower.includes('file_id_invalid')
      || lower.includes('file does not exist')
      ||       lower.includes('file is not exist')
    );
  }

  /**
   * 判断 Telegram 描述是否为"本地路径失效 / 流式 size 不可用"型 502。
   * 仅匹配**确证**的路径失效特征（Bot API 自托管流式端点在旧路径失效、
   * 无法从 TDLib 获取精确文件大小时返回），避免把普通 502/网关错误误判。
   */
  private isTelegramStreamPathError(description: string): boolean {
    const safe = this.safeTelegramDescription(description).toLowerCase();
    // 不同 bot-api 构建版本的描述略有差异，但都明确表示流式端点无法取得
    // Telegram 文件大小；仅在这些确证特征下进入单次回源，普通 502 仍原样抛出。
    return (
      safe.includes('exact file size is unavailable from telegram')
      || safe.includes('file size is unavailable from telegram')
      || safe.includes('exact file size unavailable from telegram')
    );
  }

  /**
   * 判断 Telegram 描述是否为"TDLib 本地副本不可用"型错误（二改 Bot API 流式端点上报）。
   *
   * 仅匹配**确证**的本地副本特征（本地文件打不开/读不到、TDLib 找不到真实文件路径），
   * 供 R10 把这类 500/504 视同"路径失效型 502"进入既有的一次回源：workdir 副本被清理后，
   * TDLib 只在重新发起下载时才重新校验本地路径，因此冷文件的第一个请求可能先拿到该错误，
   * 而紧接着的下一次请求已经可用（2026-09-17 线上 500 即此形态）。
   */
  private isTelegramStreamLocalFileError(description: string): boolean {
    const safe = this.safeTelegramDescription(description).toLowerCase();
    return (
      safe.includes('failed to open tdlib local file')
      || safe.includes('failed to read tdlib local file')
      || safe.includes('tdlib local file returned an incomplete part')
      || safe.includes("can't find real file path")
    );
  }

  /**
   * 包装 axios 请求，统一处理 Telegram API 错误，提供更友好的错误消息。
   *
   * - 429 限流：按 Telegram 返回的 retry_after 退避重试，或交给持久化队列。
   * - `retryTransient=true`（仅供幂等 GET 调用方）：首字节前的 502/503/504 与网络层
   *   错误（ECONNRESET/ECONNREFUSED/EPIPE 等）追加最多 2 次 1s/3s 退避重试。
   *   超时不重试：超时由首字节/空闲超时兜底，重试只会把等待时间翻倍。
   */
  private async telegramRequest<T>(
    fn: () => Promise<T>,
    label: string,
    retries = 3,
    options?: TelegramStreamRequestOptions & { retryTransient?: boolean },
  ): Promise<T> {
    for (let attempt = 1; attempt <= retries; attempt++) {
      options?.signal?.throwIfAborted();
      const startedAt = Date.now();
      try {
        return await fn();
      } catch (error: unknown) {
        options?.signal?.throwIfAborted();
        // 网络层错误通常没有 response，原先会直接静默上抛，导致只能看到“上传失败”。
        // 在所有分支前记录安全摘要，便于区分 ECONNREFUSED、超时、连接重置和 HTTP 错误。
        this.redactError(error);
        const axiosError = error && typeof error === 'object'
          ? error as { response?: { status?: number; data?: { description?: string; parameters?: { retry_after?: number } }; headers?: Record<string, unknown> }; message?: string; code?: string; config?: { url?: string } }
          : undefined;
        const status = axiosError?.response?.status;
        // 流式端点的错误体是 Readable：先按字节上限/超时解析一次，供下方全部状态分支
        // 使用同一份 JSON；流本体在解析函数内无条件 destroy，避免 socket/缓冲区泄漏。
        let errorBody: Record<string, unknown> | null = null;
        if (axiosError?.response) {
          const rawBody = axiosError.response.data;
          errorBody = await readTelegramErrorBody(axiosError.response);
          if (rawBody instanceof Readable) {
            (axiosError.response as { data?: unknown }).data = errorBody ?? {};
          }
        }
        const description = typeof errorBody?.description === 'string' ? errorBody.description : '';
        const errorCode = axiosError?.code || 'UNKNOWN';
        const errorErrno = axiosError && 'errno' in axiosError ? String((axiosError as { errno?: unknown }).errno ?? '') : '';
        const errorSyscall = axiosError && 'syscall' in axiosError ? String((axiosError as { syscall?: unknown }).syscall ?? '') : '';
        const transport = [errorCode, errorErrno, errorSyscall].filter(Boolean).join('/') || 'UNKNOWN';
        const detail = this.safeTelegramDescription(description || axiosError?.message || '未知错误');
        this.logger.warn(
          `Telegram 请求失败 label=${label} attempt=${attempt}/${retries} elapsed=${Date.now() - startedAt}ms `
          + `status=${status ?? 'none'} transport=${transport} response=${status === undefined ? 'none' : 'present'} reason=${detail}`,
        );

        if (error && typeof error === 'object' && 'response' in error) {
          const responseError = error as { response?: { status?: number; headers?: Record<string, unknown>; data?: { description?: string } } };
          const status = responseError.response?.status;
          const description = responseError.response?.data?.description || '';

          // 429 限流 — 使用 Telegram 返回的 retry_after 秒数等待后重试
          if (status === 429 && responseError.response) {
            const retryAfter = await readTelegramRetryAfter(responseError.response);
            options?.signal?.throwIfAborted();
            if (options?.deferRateLimit || attempt === retries) throw new TelegramRateLimitError(retryAfter);
            const delay = retryAfter * 1000;
            this.logger.warn(`${label} 触发限流 (429)，${attempt}/${retries} 次重试，等待 ${delay}ms...`);
            await sleep(delay, undefined, { signal: options?.signal });
            continue;
          }
          if (status === 401) {
            throw new Error('Telegram Bot Token 无效，请联系管理员检查 TELEGRAM_BOT_TOKEN 配置');
          }
          if (status === 400) {
            if (this.isTelegramFileNotFoundError(description)) {
              // file_id 失效属于“文件永久不存在”类错误，抛类型化异常供调用方精确降级，
              // 不再让用户误以为 TELEGRAM_CHAT_ID 配置有误。
              throw new TelegramFileNotFoundError(
                `Telegram 文件不存在或已失效：${this.safeTelegramDescription(description)}`,
              );
            }
            if (description.includes('IMAGE_PROCESS_FAILED')) {
              throw new Error('图片处理失败，请确认文件为有效的图片格式');
            }
            if (description.includes('chat not found') || description.includes('PEER_ID_INVALID')) {
              throw new Error('Telegram 群组未找到，请检查 TELEGRAM_CHAT_ID 配置或确认 Bot 已加入群组');
            }
            // 保留 Telegram 原始 description（安全化后），不再统一归因为 chat_id 配置错误。
            // 只把**可归因于载荷格式或可选项**的 400 标记为可降级：拉黑、无写权限这类
            // 与格式无关的永久错误，换个格式重发只会再失败一次，还多打一次接口。
            throw new TelegramRequestRejectedError(
              this.safeTelegramDescription(description),
              classifyDegradableFields(description),
            );
          }
          if (status === 404) {
            if (this.isTelegramFileNotFoundError(description)) {
              throw new TelegramFileNotFoundError(
                `Telegram 文件不存在或已失效：${this.safeTelegramDescription(description)}`,
              );
            }
            throw new Error('Telegram Bot 未找到，请检查 Bot Token 是否正确');
          }
          // R1：二改流式端点的任意 HTTP 502 都进入一次受控回源。
          // 该端点在不同构建版本/代理下可能返回不同 description；对于专用
          // /stream/file 请求，502 本身已足以说明当前 TDLib 流上下文不可用。
          // 回源仍有严格的一次边界，且回源中的超时/429/普通 5xx 不会被转成永久错误。
          if (status === 502 && label === 'getRealtimeFileStream') {
            const reason = this.isTelegramStreamPathError(description)
              ? this.safeTelegramDescription(description)
              : '二改流式端点返回 502';
            throw new TelegramStreamPathError(`Telegram 文件流上下文不可用：${reason}`);
          }
          // R10：流式端点的 504 只可能在首字节写出前产生（已经开始的传输只会中断连接、
          // 不会返回 504），因此它与 R1 的 502 同属"流上下文不可用"，进入同一条单次回源链路。
          if (status === 504 && label === 'getRealtimeFileStream') {
            throw new TelegramStreamPathError(
              `Telegram 文件流首字节失败：${this.safeTelegramDescription(description)}`,
            );
          }
          // R10：TDLib 本地副本缺失/不可读时流式端点以 500 上报（非 502 形态），
          // 仅在确证特征下同样视为可恢复；其余 500 保持瞬时错误语义，避免反复回源。
          if (status === 500 && label === 'getRealtimeFileStream'
            && this.isTelegramStreamLocalFileError(description)) {
            throw new TelegramStreamPathError(
              `Telegram 文件流本地副本不可用：${this.safeTelegramDescription(description)}`,
            );
          }
          // 首字节前的瞬时网关错误有限重试（仅幂等 GET 调用方启用）。
          // 流式端点的 502/504/本地副本型 500 已在上面归类为「流上下文不可用」，
          // 走单次强制回源；能走到这里的只有其它标签的 502/503/504。
          if (
            options?.retryTransient
            && attempt < retries
            && typeof status === 'number'
            && TelegramService.TRANSIENT_RETRY_STATUSES.has(status)
          ) {
            await this.sleepBeforeTransientRetry(label, attempt, `HTTP ${status}`, options.signal);
            continue;
          }
        }
        // 首字节前的网络层错误有限重试（仅幂等 GET 调用方启用）：
        // 连接被重置/拒绝、DNS 暂时失败都属于可自愈的瞬时故障。
        if (
          options?.retryTransient
          && attempt < retries
          && TelegramService.RETRYABLE_TRANSPORT_CODES.has(errorCode)
        ) {
          await this.sleepBeforeTransientRetry(label, attempt, `transport ${transport}`, options.signal);
          continue;
        }
        // G4-11：脱敏移到 response 分支之外——网络层错误（无 response，
        // 如 ECONNREFUSED/DNS）的 config.url 同样可能原样携带 Bot Token。
        this.redactError(error);
        throw error;
      }
    }
    throw new Error(`Telegram API 请求失败: ${label}（已重试 ${retries} 次）`);
  }

  /**
   * 瞬时错误的有界退避等待（1s / 3s + 抖动）。
   * 抖动用于打散同一时刻并发发起的重试，避免多客户端同时重试形成重试风暴。
   */
  private async sleepBeforeTransientRetry(label: string, attempt: number, reason: string, signal?: AbortSignal): Promise<void> {
    const delays = TelegramService.TRANSIENT_RETRY_DELAYS_MS;
    const base = delays[Math.min(attempt - 1, delays.length - 1)];
    const delay = base + Math.floor(Math.random() * 250);
    this.logger.warn(`${label} 首字节前瞬时失败（${reason}），第 ${attempt} 次重试前等待 ${delay}ms`);
    await sleep(delay, undefined, { signal });
  }

  private getBaseUrl() {
    return `${this.apiBase}${this.botToken}`;
  }

  /**
   * multipart 上传专用 POST：请求级关闭自动重定向（maxRedirects=0）。
   * Axios 会因此选择原生 http/https 传输，绕过 follow-redirects 对请求体
   * chunk 的整包保留（_requestBodyBuffers）——这是大文件上传 O(文件大小)
   * 内存峰值与上传后内存水位不回落的根源；原生分支仍对流式请求体执行
   * maxBodyLength 校验（计入整个 multipart 请求体）。
   * 3xx 视为失败：不跟随、不重发文件。
   */
  private async postUploadMultipart<TResult>(
    method: string,
    form: FormData,
    options: {
      timeoutMs: number;
      maxSize: number;
      signal?: AbortSignal;
      /** 流式上传的一次性源流：由本服务负责在请求结束后关闭 */
      source?: Readable;
      /** 自建 Bot API 成功回执后删除 TDLib 本地媒体副本；仅严格无缓存上传启用。 */
      noCache?: boolean;
    },
  ): Promise<TResult | undefined> {
    try {
      const response = await axios.post<{ result?: TResult }>(`${this.getBaseUrl()}/${method}`, form, {
        headers: {
          ...form.getHeaders(),
          ...(options.noCache ? { 'X-Telegram-No-Cache': '1' } : {}),
        },
        maxRedirects: 0,
        timeout: options.timeoutMs,
        maxContentLength: options.maxSize,
        maxBodyLength: options.maxSize,
        signal: options.signal,
      });
      return response.data?.result;
    } catch (error) {
      // 3xx：给出可操作的配置提示；错误信息不携带 Location，避免跳转目标中的凭据泄露。
      const status = (error as { response?: { status?: number } })?.response?.status;
      if (typeof status === 'number' && status >= 300 && status < 400) {
        throw new Error(
          `上传目标返回重定向响应 (${status})：已按策略禁止跟随，请将 TELEGRAM_API_BASE 配置为无 3xx 跳转的最终上传地址`,
        );
      }
      throw error;
    } finally {
      // multipart 请求结束（成功/失败/取消）立即释放传输资源，先于 getFileInfo 等后续查询
      this.releaseUploadResources(form, options.source);
    }
  }

  /**
   * 释放一次 multipart 上传占用的传输层资源：
   * - 源文件流销毁后文件句柄即刻释放（先于调用方删除临时文件，兼容 Windows 句柄行为）；
   * - form-data 底层 CombinedStream.destroy 重置内部队列并发出 close；
   * - 已结束/已销毁的流上调用是安全的；清理失败不得覆盖原始业务错误。
   */
  private releaseUploadResources(form: FormData, source?: Readable): void {
    if (source && !source.destroyed && !source.readableEnded) {
      try {
        source.destroy();
      } catch {
        // 忽略清理异常
      }
    }
    try {
      (form as unknown as { destroy?: () => void }).destroy?.();
    } catch {
      // 忽略清理异常
    }
  }

  /**
   * 调用 Telegram /getFile 获取元数据，不请求 /file/bot... 下载地址，不传输文件内容。
   * 上传提交后的路径解析允许较长等待；批量体检使用独立短超时，避免单项探测拖慢整批。
   */
  private async getFileInfo(
    file_id: string,
    timeoutMs = 5 * 60 * 1000,
    label = 'getFileInfo',
    metadataOnly = false,
    options?: TelegramStreamRequestOptions,
  ): Promise<{
    file_id: string;
    file_path: string;
    file_size: number;
  }> {
    return this.telegramRequest(async () => {
      const response = await axios.get(`${this.getBaseUrl()}/getFile`, {
        params: { file_id, ...(metadataOnly ? { metadata_only: true } : {}) },
        timeout: timeoutMs,
        ...(options?.signal && { signal: options.signal }),
      });
      const result = response.data.result;
      return {
        file_id: result.file_id,
        // metadata_only 不触发 downloadFile，因此不会返回本地 file_path；体检只需成功响应即可。
        file_path: result.file_path || '',
        file_size: result.file_size || 0,
      };
    }, label, 3, options);
  }

  /**
   * 轻量校验 file_id：仅调用 /getFile 获取元数据，Telegram 成功返回即视为有效。
   * 不下载文件内容；file_id 永久失效时抛 TelegramFileNotFoundError，超时等暂时性错误保持原类型。
   */
  async verifyFileExists(file_id: string): Promise<{
    file_id: string;
    file_path: string;
    file_size: number;
  }> {
    if (!file_id || file_id.length > 4096) {
      throw new TelegramFileNotFoundError('非法的 Telegram file_id');
    }
    return this.getFileInfo(file_id, 15 * 1000, 'verifyFileExists', true);
  }

  async uploadFile(
    file: Buffer | Readable,
    filename: string,
    signal?: AbortSignal,
    knownLength?: number,
    options?: { noCache?: boolean; chatId?: string },
  ): Promise<{
    file_id: string;
    file_path: string;
    file_size: number;
    /** 主副本定位信息：镜像任务与用户账号无源复制依赖它 */
    message_id: string | null;
    chat_id: string | null;
    file_unique_id: string | null;
  }> {
    // 流式上传：form-data 支持 Readable stream，使用 knownLength 避免一次性读入内存
    const isStream = file instanceof Readable;
    // 流只能被消费一次：429 重试会复用已消费的流，导致重试必然失败或上传损坏。
    // 因此流式上传禁用自动重试（retries=1）；Buffer 上传可安全重发，保留 3 次重试。
    const retries = isStream ? 1 : 3;
    // 目标 Chat 可覆盖：镜像备份需要把文件上传到**备份群**而不是主存储 Chat；
    // 未指定时保持原行为（主存储 Chat），单账号链路不受影响。
    const chatId = (options?.chatId || this.chatId || '').trim();

    return this.telegramRequest(async () => {
      const form = new FormData();
      form.append('chat_id', chatId);

      if (isStream) {
        form.append('document', file, { filename, knownLength });
      } else {
        form.append('document', file, filename);
      }

      // 服务层上传体积上限（默认 2GB，对齐 Telegram 本地 Bot API 上限），可通过环境变量覆盖
      const maxSize = Number(process.env.TELEGRAM_MAX_UPLOAD_SIZE) || 2 * 1024 * 1024 * 1024;
      const result = await this.postUploadMultipart<TelegramMediaResult>('sendDocument', form, {
        timeoutMs: 15 * 60 * 1000,         // 大文件上传超时 15 分钟
        maxSize,
        signal,
        source: isStream ? file : undefined,
        noCache: options?.noCache === true,
      });

      // 自托管 Bot API 即使接收 sendDocument，也可能按内容重新识别媒体类型：
      // MP4 可能被识别为 animation/video，MP3/OGG 等音频可能被识别为 audio/voice。
      // 普通 document 保持优先，避免多媒体字段并存时改变现有文件行为。
      const media = result?.document
        || result?.animation
        || result?.video
        || result?.audio
        || result?.voice;
      const file_id = media?.file_id;
      if (!file_id) {
        const mediaFields = result && typeof result === 'object'
          ? Object.keys(result).filter((key) => key !== 'text').slice(0, 10).join(', ') || 'none'
          : 'none';
        this.logger.warn(`Telegram sendDocument 响应缺少可识别的媒体 file_id（字段: ${mediaFields}）`);
        throw new Error('Telegram sendDocument 响应缺少可识别的媒体 file_id');
      }

      // 上传回执已包含可持久化 file_id（通常也有 file_size）。不得在这里调用普通
      // getFile：自建 Bot API 的非 metadata_only getFile 会将刚上传的媒体完整下载进 workdir。
      // file_path 留空；实际下载/恢复时由相应路径按需解析，避免改变 file_id 与回执语义。
      const responseSize = media.file_size;
      const fallbackSize = isStream ? knownLength : file.length;
      const file_size = typeof responseSize === 'number' && Number.isSafeInteger(responseSize) && responseSize >= 0
        ? responseSize
        : (typeof fallbackSize === 'number' && Number.isSafeInteger(fallbackSize) && fallbackSize >= 0
          ? fallbackSize
          : 0);
      // 消息定位：镜像备份（用户账号无源复制）必须持有源 chat_id + message_id；
      // 与 file_id 一样属于回执事实，不额外调用 getFile。
      const rawMessageId = result?.message_id;
      const rawChatId = result?.chat?.id;
      return {
        file_id,
        file_path: '',
        file_size,
        message_id: typeof rawMessageId === 'number' && Number.isSafeInteger(rawMessageId)
          ? String(rawMessageId)
          : null,
        // 缺 chat.id 的旧实现回落到本次请求实际使用的 chatId，语义仍准确。
        chat_id: rawChatId != null ? String(rawChatId) : (chatId || null),
        file_unique_id: media.file_unique_id ? String(media.file_unique_id) : null,
        // 严格任务要求 fork 明确确认本地媒体已释放；缺字段的旧 fork 保守标记 false，
        // Worker 只会重试 releaseLocalFile，绝不重新发送同一 Telegram 文件。
        ...(options?.noCache ? { localCacheReleased: result?.local_cache_released === true } : {}),
      };
    }, 'uploadFile', retries);
  }

  /**
   * 自建 Bot API 扩展：通过远端 file_id 定位并删除 TDLib 本地媒体副本。
   * 此接口不删除 Telegram 消息或云端文件；仅供严格无缓存上传在已持久化回执后重试清理。
   */
  async releaseLocalFile(fileId: string): Promise<void> {
    if (!fileId || fileId.length > 4096) {
      throw new TelegramFileNotFoundError('非法的 Telegram file_id');
    }
    await this.telegramRequest(async () => {
      const response = await axios.post<{ ok?: boolean; result?: boolean }>(
        `${this.getBaseUrl()}/releaseLocalFile`,
        { file_id: fileId },
        { timeout: 30 * 1000, maxRedirects: 0 },
      );
      if (response.data?.ok !== true || response.data.result !== true) {
        throw new Error('Telegram 本地媒体释放未确认成功');
      }
    }, 'releaseLocalFile');
  }

  async uploadPhoto(
    file: Buffer,
    filename: string,
    signal?: AbortSignal,
  ): Promise<{
    file_id: string;
    file_path: string;
    file_size: number;
  }> {
    return this.telegramRequest(async () => {
      const form = new FormData();
      form.append('chat_id', this.chatId);
      form.append('photo', file, filename);

      const result = await this.postUploadMultipart<{ photo?: Array<{ file_id?: string }> }>('sendPhoto', form, {
        timeoutMs: 5 * 60 * 1000,          // Telegram API 请求超时 5 分钟
        maxSize: 700 * 1024 * 1024,        // 最大请求体 700MB
        signal,
      });

      // sendPhoto 消息中可能包含多个尺寸，取最后一个（最大分辨率）的 file_id
      const photos = result?.photo;
      if (!photos || photos.length === 0) {
        throw new Error('Telegram sendPhoto 响应缺少 photo 信息，可能文件格式不被支持');
      }
      const file_id = photos[photos.length - 1].file_id;
      if (!file_id) {
        throw new Error('Telegram sendPhoto 响应缺少 photo 信息，可能文件格式不被支持');
      }

      // sendPhoto 返回的 file_path 不可靠，需二次调用 getFile 获取真实路径
      return this.getFileInfo(file_id);
    }, 'uploadPhoto');
  }

  private getFileUrl(file_path: string): string {
    // 远程路径校验：禁止路径穿越
    if (file_path.includes('..') || file_path.includes('\\')) {
      throw new Error(`非法的 file_path: ${file_path}`);
    }
    // 本地 Bot API 返回绝对路径时，不拼接 HTTP URL
    if (file_path.startsWith('/')) {
      return file_path;
    }
    return `${this.fileBase}${this.botToken}/${file_path}`;
  }

  /**
   * 判断 file_path 是否为本地绝对路径（非 HTTP URL）。
   * 支持 Unix/Linux 绝对路径（`/...`）、Windows 绝对路径（`C:\...`、`C:/...`）
   * 及 UNC 路径（`\\server\share`）。
   */
  private isLocalPath(file_path: string): boolean {
    if (file_path.startsWith('/')) return true;
    return /^[a-zA-Z]:[\\/]/.test(file_path) || file_path.startsWith('\\\\');
  }

  /** 按已验证的句柄读取，缓冲下载和流式下载共用同一目录边界。 */
  private async openLocalFile(filePath: string): Promise<FileHandle> {
    if (!this.localFileBase) {
      this.logger.warn('收到本地文件路径请求，但未配置 TELEGRAM_LOCAL_FILE_DIR，已拒绝访问');
      throw new LocalPathDeniedError('本地文件访问未启用');
    }
    if (!path.isAbsolute(filePath) || filePath.includes('..') || filePath.includes('\0')) {
      throw new LocalPathDeniedError('非法的本地文件路径');
    }

    const base = path.resolve(this.localFileBase);
    const candidate = path.resolve(filePath);
    let handle: FileHandle | undefined;
    try {
      // 配置根可位于挂载点或符号链接上。首次解析成功后固定边界，挂载尚未就绪时允许重试。
      this.localRoot ??= fs.realpath(base).catch(error => {
        this.localRoot = undefined;
        throw error;
      });
      const realBase = await this.localRoot;
      if (path.dirname(realBase) === realBase) throw new LocalPathDeniedError('本地文件根目录不能是文件系统根目录');
      if (!isChildPath(base, candidate) && !isChildPath(realBase, candidate)) {
        throw new LocalPathDeniedError('非法的本地文件路径');
      }
      const target = await fs.realpath(candidate);
      if (!isChildPath(realBase, target)) throw new LocalPathDeniedError('非法的本地文件路径');

      const entry = await fs.lstat(target, { bigint: true });
      if (!entry.isFile()) throw new TelegramStreamPathError('Telegram 文件本地路径不是常规文件');
      handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) {
        throw new TelegramStreamPathError('Telegram 文件本地路径已变更');
      }

      // Linux 可直接核对已打开的对象。其他平台重新核对目标的真实路径与文件标识。
      const openedPath = await fs.realpath(process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : target);
      if (!isChildPath(realBase, openedPath)) throw new LocalPathDeniedError('非法的本地文件路径');
      if (process.platform !== 'linux') {
        const current = await fs.lstat(openedPath, { bigint: true });
        if (!opened.ino || !current.isFile() || current.dev !== opened.dev || current.ino !== opened.ino) {
          throw new TelegramStreamPathError('Telegram 文件本地路径已变更');
        }
      }
      return handle;
    } catch (error) {
      await handle?.close();
      if (error instanceof LocalPathDeniedError || error instanceof TelegramStreamPathError) throw error;
      throw new TelegramStreamPathError('Telegram 文件本地路径失效，无法打开');
    }
  }

  async getFile(file_id: string): Promise<Buffer> {
    const fileInfo = await this.getFileInfo(file_id);
    const filePath = fileInfo.file_path;
    // 整文件读入内存的上限：远程 arraybuffer 与本地 readFile 同样受限，防止大文件 OOM。
    const configuredMax = Number(process.env.TELEGRAM_GET_FILE_MAX_BYTES);
    const maxBytes = Number.isSafeInteger(configuredMax) && configuredMax > 0
      ? configuredMax
      : 512 * 1024 * 1024;
    if (typeof fileInfo.file_size === 'number' && fileInfo.file_size > maxBytes) {
      throw new Error(`文件过大（${fileInfo.file_size} 字节），请使用流式下载接口`);
    }

    // 远程路径穿越校验
    if (!this.isLocalPath(filePath) && (filePath.includes('..') || filePath.includes('\\'))) {
      throw new Error(`非法的文件路径: ${filePath}`);
    }

    // 本地绝对路径：安全解析后从文件系统异步读取
    if (this.isLocalPath(filePath)) {
      const handle = await this.openLocalFile(filePath);
      try {
        const stat = await handle.stat();
        if (stat.size > maxBytes) {
          throw new Error(`文件过大（${stat.size} 字节），请使用流式下载接口`);
        }
        return await handle.readFile();
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('文件过大')) throw error;
        throw new Error('本地文件读取失败');
      } finally {
        await handle.close();
      }
    }

    // 远程下载：经 telegramRequest 包装，统一脱敏 bot token 并处理 429 重试
    const fileUrl = this.getFileUrl(filePath);
    const fileResponse = await this.telegramRequest(
      () => axios.get(fileUrl, {
        responseType: 'arraybuffer',
        timeout: 5 * 60 * 1000,
        maxContentLength: maxBytes,
        maxBodyLength: maxBytes,
      }),
      'getFile',
    );

    return Buffer.from(fileResponse.data);
  }

  /**
   * 通过二次开发 Bot API 的独立 file_id 端点实时获取完整文件。
   * 该端点在 TDLib 完成整文件下载前即可返回连续字节，不支持 Range。
   * opts.noCache：无缓存直通时携带 X-Telegram-No-Cache 头，
   * Bot API 完整传输后会删除 TDLib workdir 中的本地副本（仅流式端点路径支持）。
   */
  async getRealtimeFileStream(fileId: string, expectedSize?: number, opts?: TelegramStreamRequestOptions & { noCache?: boolean }): Promise<{
    stream: Readable;
    info: { file_id: string; file_path: string; file_size: number };
  }> {
    if (!this.fileStreamingEnabled) {
      return this.getFileStream(fileId, opts);
    }
    if (!fileId || fileId.length > 4096) {
      throw new Error('非法的 Telegram file_id');
    }
    if (expectedSize !== undefined && (!Number.isSafeInteger(expectedSize) || expectedSize <= 0)) {
      throw new Error('非法的预期文件大小');
    }

    // 请求头按需构造：大小提示与 no-cache 清理可独立/同时携带
    const headers: Record<string, string> = {};
    if (expectedSize !== undefined) headers['X-Telegram-File-Size'] = String(expectedSize);
    if (opts?.noCache) headers['X-Telegram-No-Cache'] = '1';

    // 流式端点报告路径失效时，进入单次强制回源。
    try {
      return await this.requestRealtimeStream(fileId, expectedSize, headers, opts);
    } catch (error: unknown) {
      // R2：仅对"路径失效型 502"执行单次强制回源，其余错误原样抛出
      if (!(error instanceof TelegramStreamPathError)) {
        throw error;
      }
      this.logger.warn(
        `Telegram 实时流因本地路径失效触发回源（类别: 路径失效型 502）`,
      );
      return await this.recoverRealtimeStream(fileId, expectedSize, headers, opts);
    }
  }

  /**
   * 执行一次真正的 streaming 请求并校验响应（提取自 getRealtimeFileStream）。
   */
  private async requestRealtimeStream(
    fileId: string,
    expectedSize: number | undefined,
    headers: Record<string, string>,
    options?: TelegramStreamRequestOptions,
  ): Promise<{ stream: Readable; info: { file_id: string; file_path: string; file_size: number } }> {
    const url = `${this.fileStreamingBase}/stream/file/bot${this.botToken}/${encodeURIComponent(fileId)}`;
    const response = await this.telegramRequest(
      () => axios.get<Readable>(url, {
        responseType: 'stream',
        timeout: this.fileStreamingTimeoutMs,
        maxRedirects: 0,
        headers: Object.keys(headers).length > 0 ? headers : undefined,
        ...(options?.signal && { signal: options.signal }),
      }),
      'getRealtimeFileStream',
      3,
      // 首字节前允许对网络抖动 / 503 做有限重试；502/504/本地副本型 500 已在上方
      // 归类为可恢复的流路径错误，交由 getRealtimeFileStream 的单次强制回源处理。
      { retryTransient: true, ...options },
    );
    const rawLength = response.headers['content-length'];
    const fileSize = Number(Array.isArray(rawLength) ? rawLength[0] : rawLength);
    if (!Number.isSafeInteger(fileSize) || fileSize <= 0) {
      (response.data as Readable).destroy();
      throw new Error('Telegram 实时流响应缺少有效的 Content-Length');
    }
    if (expectedSize !== undefined && fileSize !== expectedSize) {
      (response.data as Readable).destroy();
      throw new Error(`Telegram 实时流文件大小不一致: 期望 ${expectedSize}, 实际 ${fileSize}`);
    }

    return {
      stream: response.data as Readable,
      info: { file_id: fileId, file_path: '', file_size: fileSize },
    };
  }

  /**
   * 单次强制回源（R2）：对"路径失效型 502"执行一次非 metadata_only 的
   * getFile（触发 Bot API 实际下载），成功后用新 file_path 安全打开本地流返回。
   *
   * 只尝试一轮强制回源。返回 file_path 时转入标准读取，无路径时再走一次流式端点。
   * Telegram 确认文件已失效时返回永久错误，瞬时错误与取消透传给调用方。
   *
   * 普通下载按 fileId 共享恢复请求。带取消信号或独立限流策略的恢复各用一次请求，
   * 避免影响同一文件的其他调用方。
   */
  private async recoverRealtimeStream(
    fileId: string,
    expectedSize: number | undefined,
    headers: Record<string, string>,
    options?: TelegramStreamRequestOptions,
  ): Promise<{ stream: Readable; info: { file_id: string; file_path: string; file_size: number } }> {
    const shareRecovery = !options?.signal && !options?.deferRateLimit;
    let recovery = shareRecovery ? this.recoveryInFlight.get(fileId) : undefined;
    if (!recovery) {
      recovery = this.getFileInfo(fileId, 60_000, 'recoverRealtimeStream', false, options);
      if (shareRecovery) {
        recovery = recovery.finally(() => { this.recoveryInFlight.delete(fileId); });
        this.recoveryInFlight.set(fileId, recovery);
      }
    }
    try {
      const info = await recovery;
      options?.signal?.throwIfAborted();
      return info.file_path
        ? await this.getFileStream(fileId, options)
        : await this.requestRealtimeStream(fileId, expectedSize, headers, options);
    } catch (error) {
      options?.signal?.throwIfAborted();
      throw this.toPermanentRecoveryError(error);
    }
  }

  /**
   * 将回源失败统一转换为上层可识别的错误。
   * 仅当回源明确返回 TelegramFileNotFoundError（Telegram 永久不存在）时，
   * 才包装为"恢复失败，判定永久不可用"供上层标记 error；
   * 其余原因（超时、429、普通 5xx、网络中断等暂时性错误）原样抛出，
   * 保持原错误类型，避免把瞬时故障误判为永久失效而误标文件。
   */
  private toPermanentRecoveryError(cause: unknown): Error {
    if (cause instanceof TelegramFileNotFoundError) {
      return new TelegramFileNotFoundError(`Telegram 文件恢复失败，判定永久不可用：${cause.message}`);
    }
    if (cause instanceof Error) {
      return cause;
    }
    return new Error('Telegram 文件恢复失败');
  }

  /**
   * 流式获取文件（避免大文件全部加载到内存）
   */
  async getFileStream(file_id: string, options?: TelegramStreamRequestOptions): Promise<{ stream: Readable; info: { file_id: string; file_path: string; file_size: number } }> {
    const fileInfo = await this.getFileInfo(file_id, undefined, undefined, false, options);
    options?.signal?.throwIfAborted();
    const filePath = fileInfo.file_path;

    let stream: Readable;
    if (this.isLocalPath(filePath)) {
      // R3：先安全打开确认存在再建立流，ENOENT 转为可恢复错误
      const handle = await this.openLocalFile(filePath);
      stream = handle.createReadStream({ signal: options?.signal });
    } else {
      // 远程下载经 telegramRequest 包装，统一脱敏 bot token 并处理 429 重试
      const response = await this.telegramRequest(
        () => axios.get<Readable>(this.getFileUrl(filePath), {
          responseType: 'stream',
          timeout: 5 * 60 * 1000,
          ...(options?.signal && { signal: options.signal }),
        }),
        'getFileStream',
        3,
        // 幂等 GET：冷回源前的网络抖动与网关 5xx 允许有限重试
        { retryTransient: true, ...options },
      );
      stream = response.data as Readable;
    }

    return { stream, info: fileInfo };
  }

  /**
   * 从 Telegram 删除文件对应的消息
   * 通过 deleteMessage API 删除包含该文件的消息来实现文件移除。
   * 注意：此方法需要传入 message_id（即 telegramMessageId），
   * 不支持以 file_id 直接删除文件（Telegram Bot API 无此类端点）。
   *
   * 错误处理策略：
   * - 400 "message to delete not found" → 视为幂等成功
   * - 400 "message can't be deleted" → Bot 权限不足，仅记录警告
   * - 429 限流 → 自动等待 retry_after 后重试（最多 3 次）
   */
  async deleteFile(telegramMessageId: string): Promise<boolean> {
    if (!telegramMessageId || telegramMessageId.trim().length === 0) {
      this.logger.warn('deleteFile 收到空的 messageId，跳过删除操作');
      return false;
    }

    try {
      await this.telegramRequest(async () => {
        const response = await axios.post(
          `${this.getBaseUrl()}/deleteMessage`,
          {
            chat_id: this.chatId,
            message_id: telegramMessageId,
          },
          { timeout: 30 * 1000 },
        );

        if (!response.data?.ok) {
          throw new Error(`Telegram API 返回异常状态: ${JSON.stringify(response.data)}`);
        }
        this.logger.log(`已成功从 Telegram 删除消息，messageId: ${telegramMessageId}`);
      }, 'deleteFile');
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : '未知错误';

      // 消息已被删除或不存在 → 幂等成功
      if (errMsg.includes('message to delete not found') || errMsg.includes('MESSAGE_ID_INVALID')) {
        this.logger.log(`Telegram 消息 ${telegramMessageId} 不存在，视为删除成功`);
        return true;
      }

      // Bot 权限不足 → 记录警告，不中断流程
      if (errMsg.includes("message can't be deleted")) {
        this.logger.warn(`Bot 无权限删除消息 ${telegramMessageId}，请确认 Bot 为群组管理员`);
        return false;
      }

      // 其他错误重新抛出
      throw error;
    }

    return true;
  }

  /**
   * 发送文本消息（Bot 入站功能的回复通道）。
   *
   * - 复用 telegramRequest 的 429 重试与 Token 脱敏；
   * - `parseMode` 只由调用方显式传入（渲染层已对用户可控内容做转义），默认仍不解析；
   * - `richMessage` 走**独立的 `/sendRichMessage` 端点**（见下），与 `parseMode` 互斥；
   * - URL 会被 Telegram 自动识别为可点击链接，预览由 `linkPreviewOptions` 控制。
   *
   * 为什么富文本必须换端点：服务端 `process_send_message_query` 无条件走
   * `get_input_message_text`，只读 `text` 字段，为空即 400 "Message text is empty"；
   * `rich_message` 只由独立的 `process_send_rich_message_query`（`/sendRichMessage`）解析。
   * 把 rich_message 发给 `/sendMessage`（或反之塞 text）都会被拒。
   */
  async sendMessage(
    chatId: string | number,
    text: string,
    options?: TelegramTextSendOptions,
  ): Promise<TelegramSendMessageResult> {
    if (!this.botToken) {
      throw new Error('TELEGRAM_BOT_TOKEN 未配置，无法发送消息');
    }
    const rich = options?.richMessage;
    const payload: Record<string, unknown> = {
      chat_id: String(chatId),
    };
    if (rich) {
      // /sendRichMessage 不接受 text，只解析 rich_message
      payload.rich_message = JSON.stringify(rich);
    } else {
      payload.text = text;
      if (options?.parseMode) payload.parse_mode = options.parseMode;
    }
    this.applyTextSendOptions(payload, options);

    const method = rich ? 'sendRichMessage' : 'sendMessage';
    const response = await this.telegramRequest(
      () => axios.post<{ ok: boolean; result: TelegramSendMessageResult; description?: string }>(
        `${this.getBaseUrl()}/${method}`,
        payload,
        { timeout: 30 * 1000 },
      ),
      method,
      3,
      { deferRateLimit: options?.deferRateLimit },
    );

    if (!response.data?.ok || !response.data.result) {
      throw new Error(`Telegram ${method} 返回异常: ${this.safeTelegramDescription(response.data?.description || 'unknown')}`);
    }
    return response.data.result;
  }

  /**
   * 编辑已有消息文本（editMessageText）。
   * 原地更新消息内容，若失败由调用方降级为追发新消息。
   */
  async editMessageText(
    chatId: string | number,
    messageId: number,
    text: string,
    options?: TelegramTextSendOptions,
  ): Promise<boolean> {
    if (!this.botToken) {
      throw new Error('TELEGRAM_BOT_TOKEN 未配置，无法编辑消息');
    }
    const rich = options?.richMessage;
    const payload: Record<string, unknown> = {
      chat_id: String(chatId),
      message_id: messageId,
    };
    if (rich) {
      payload.rich_message = JSON.stringify(rich);
    } else {
      payload.text = text;
      if (options?.parseMode) payload.parse_mode = options.parseMode;
    }
    this.applyTextSendOptions(payload, options);

    const response = await this.telegramRequest(
      () => axios.post<{ ok: boolean; result?: unknown; description?: string }>(
        `${this.getBaseUrl()}/editMessageText`,
        payload,
        { timeout: 30 * 1000 },
      ),
      'editMessageText',
      3,
      { deferRateLimit: options?.deferRateLimit },
    );

    return Boolean(response.data?.ok);
  }

  /**
   * 文本类发送的公共可选参数（sendMessage / editMessageText / answerCallbackQuery 之外的富文本共用）。
   *
   * 用 `link_preview_options` 取代已废弃的 `disable_web_page_preview`：
   * 前者在官方 Bot API 已废弃后者，且自建 10.x 服务端只认新字段。
   */
  private applyTextSendOptions(payload: Record<string, unknown>, options?: TelegramTextSendOptions): void {
    if (options?.replyToMessageId) {
      payload.reply_to_message_id = options.replyToMessageId;
    }
    if (options?.disableNotification) {
      payload.disable_notification = true;
    }
    if (options?.replyMarkup) {
      payload.reply_markup = options.replyMarkup;
    }
    if (options?.messageEffectId) {
      payload.message_effect_id = options.messageEffectId;
    }
    // 仅在显式配置时下发，避免改变既有请求体（链接预览默认行为保持不变）
    if (options?.linkPreviewOptions) {
      payload.link_preview_options = options.linkPreviewOptions;
    }
  }

  /**
   * 回应内联按钮回调（answerCallbackQuery）。
   *
   * 必须在收到 callback_query 后调用，否则客户端会一直显示加载态。
   */
  async answerCallbackQuery(
    callbackQueryId: string,
    options?: { text?: string; showAlert?: boolean; cacheTimeSeconds?: number },
  ): Promise<boolean> {
    if (!this.botToken) {
      throw new Error('TELEGRAM_BOT_TOKEN 未配置，无法回应回调');
    }
    const payload: Record<string, unknown> = { callback_query_id: callbackQueryId };
    if (options?.text) payload.text = options.text;
    if (options?.showAlert) payload.show_alert = true;
    if (options?.cacheTimeSeconds !== undefined) payload.cache_time = options.cacheTimeSeconds;

    const response = await this.telegramRequest(
      () => axios.post<{ ok: boolean; description?: string }>(
        `${this.getBaseUrl()}/answerCallbackQuery`,
        payload,
        { timeout: 15 * 1000 },
      ),
      'answerCallbackQuery',
      2,
    );

    return Boolean(response.data?.ok);
  }

  /**
   * 设置命令菜单（setMyCommands）。
   *
   * `scope` 为 Telegram 的 scope 对象（`{ type: 'default' }` / `{ type: 'chat', chat_id }` 等）。
   * 本地 Bot API fork 已实现该方法（默认 scope 与按 chat 定制均支持）。
   *
   * 该方法**不重试**：管理员从未启动过 Bot 时服务端返回 chat not found，属于预期情况，
   * 由调用方决定忽略；真正的 400（方法不支持）也应由调用方置为永久禁用，而不是反复触发。
   */
  async setMyCommands(
    commands: Array<{ command: string; description: string }>,
    scope?: Record<string, unknown>,
  ): Promise<boolean> {
    if (!this.botToken) {
      throw new Error('TELEGRAM_BOT_TOKEN 未配置，无法设置命令菜单');
    }
    const payload: Record<string, unknown> = { commands: JSON.stringify(commands) };
    if (scope) payload.scope = JSON.stringify(scope);

    const response = await this.telegramRequest(
      () => axios.post<{ ok: boolean; description?: string }>(
        `${this.getBaseUrl()}/setMyCommands`,
        payload,
        { timeout: 10 * 1000 },
      ),
      'setMyCommands',
      1,
    );

    return Boolean(response.data?.ok);
  }

  /**
   * 长轮询获取更新（getUpdates）。
   *
   * - `offset` 为上一次 update_id + 1；返回空数组表示本次超时无更新；
   * - `timeoutSeconds` 为长轮询等待秒数（服务端 hold）；
   * - 失败时原样抛出，由轮询服务做退避重试（此处不做无限内重试）；
   * - 网络超时（长轮询常见）不视为致命错误，由调用方统一处理。
   */
  async getUpdates(
    offset: number,
    timeoutSeconds: number,
    limit = 100,
  ): Promise<TelegramUpdate[]> {
    if (!this.botToken) {
      throw new Error('TELEGRAM_BOT_TOKEN 未配置，无法接收更新');
    }
    // 长轮询超时 > axios timeout 会误判为失败：客户端超时取 timeout+15s 余量。
    const clientTimeoutMs = (timeoutSeconds + 15) * 1000;

    const response = await this.telegramRequest(
      () => axios.get<{ ok: boolean; result: TelegramUpdate[]; description?: string }>(
        `${this.getBaseUrl()}/getUpdates`,
        {
          timeout: clientTimeoutMs,
          params: {
            offset,
            timeout: timeoutSeconds,
            limit,
            allowed_updates: JSON.stringify(['message', 'callback_query']),
          },
        },
      ),
      'getUpdates',
      2,
    );

    if (!response.data?.ok || !Array.isArray(response.data.result)) {
      throw new Error(`Telegram getUpdates 返回异常: ${this.safeTelegramDescription(response.data?.description || 'unknown')}`);
    }
    return response.data.result;
  }

  /**
   * 查询 Webhook 状态（R1：入站长轮询与 Webhook 互斥）。
   * 若已设置 Webhook，getUpdates 将返回 409，启动预检据此告警。
   */
  async getWebhookInfo(): Promise<{ url: string; pending_update_count: number }> {
    if (!this.botToken) {
      throw new Error('TELEGRAM_BOT_TOKEN 未配置');
    }
    const response = await this.telegramRequest(
      () => axios.get<{ ok: boolean; result: { url?: string; pending_update_count?: number } }>(
        `${this.getBaseUrl()}/getWebhookInfo`,
        { timeout: 15 * 1000 },
      ),
      'getWebhookInfo',
      2,
    );
    return {
      url: response.data?.result?.url || '',
      pending_update_count: response.data?.result?.pending_update_count || 0,
    };
  }
}
