import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import {
  activateDownloadTask,
  cancelDownloadTask,
  createDownloadBatch,
  createDownloadTask,
  downloadContextKey,
  fetchDownloadTask,
  type DownloadQueueReason,
  type DownloadTaskContext,
  type DownloadTaskMode,
  type DownloadTaskStatus,
  type DownloadTaskView,
} from '../api/download-task';
import { triggerBrowserDownload } from '../utils/download';
import { getApiErrorDetails, getDownloadErrorMessage } from '../utils/error';
import MessagePlugin from '../utils/message';
import { usePublicConfigStore } from './public-config';

/** 前端任务模型（在服务端任务之上补充展示所需的文件名与来源页） */
export interface DownloadJob {
  taskId: string;
  fileId: string;
  fileName: string;
  /** 服务端给的下载地址（同源 cookie 鉴权；就绪时已自带一次性 taskTicket，无需前端拼接） */
  downloadUrl: string;
  status: DownloadTaskStatus;
  /** 传输模式：cache（缓存）或 direct（有界直通，不占本地缓存） */
  mode?: DownloadTaskMode;
  queueReason?: DownloadQueueReason;
  queuePosition?: number;
  /** 建议的重试间隔（毫秒），用于取消失败后按服务端节奏恢复轮询 */
  retryAfterMs?: number;
  message: string;
  createdAt: number;
}

export interface BatchDownloadItem {
  fileId: string;
  fileName: string;
  size?: number;
  taskId?: string;
  status: 'pending' | 'activating' | 'queued' | 'started' | 'error' | 'cancelled';
  message?: string;
  errorCode?: string;
  queueReason?: DownloadQueueReason;
  retryAfterMs?: number;
}

export interface DownloadBatch {
  id: string;
  contextKey: string;
  context: DownloadTaskContext;
  items: BatchDownloadItem[];
  createdAt: number;
  pausedReason?: 'rate' | 'capacity' | 'credential';
  message?: string;
  cancelled?: boolean;
  finished?: boolean;
}

/** 轮询退避边界：遵守服务端 retryAfterMs，同时避免过密轮询放大负载 */
const MIN_POLL_MS = 1000;
const MAX_POLL_MS = 5000;
/** 页面隐藏时降频倍数（避免后台标签页持续打扰服务器） */
const HIDDEN_BACKOFF = 4;

export const useDownloadsStore = defineStore('downloads', () => {
  /** 进行中与排队中的任务（完成/取消后自动移除） */
  const jobs = ref<DownloadJob[]>([]);
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const polling = new Set<string>();
  const generations = new Map<string, number>();
  let sessionGeneration = 0;
  const creating = new Map<string, Promise<DownloadJob | null>>();
  const batches = ref<DownloadBatch[]>([]);
  const batchBusy = new Set<string>();
  const batchTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let batchSequence = 0;
  let batchGeneration = 0;

  const activeBatches = computed(() => batches.value);

  const activeJobs = computed(() => jobs.value);
  const queuedJobs = computed(() => jobs.value.filter(job => job.status === 'queued'));
  const hasActiveJobs = computed(() => jobs.value.length > 0);
  /** 服务器处于排队/高负载状态（供按钮与状态条提示） */
  const isServerBusy = computed(() => queuedJobs.value.length > 0);

  function removeJob(taskId: string, delayMs = 0): void {
    const apply = () => {
      generations.set(taskId, (generations.get(taskId) ?? 0) + 1);
      jobs.value = jobs.value.filter(job => job.taskId !== taskId);
      const timer = timers.get(taskId);
      if (timer) {
        clearTimeout(timer);
        timers.delete(taskId);
      }
    };
    if (delayMs <= 0) {
      apply();
      return;
    }
    const existing = timers.get(taskId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(apply, delayMs);
    timers.set(taskId, timer);
  }

  function schedulePoll(taskId: string, retryAfterMs?: number): void {
    const existing = timers.get(taskId);
    if (existing) clearTimeout(existing);
    const base = Math.min(MAX_POLL_MS, Math.max(MIN_POLL_MS, retryAfterMs ?? MIN_POLL_MS));
    const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const delay = hidden ? base * HIDDEN_BACKOFF : base;
    const timer = setTimeout(() => {
      timers.delete(taskId);
      void poll(taskId);
    }, delay);
    timers.set(taskId, timer);
  }

  /**
   * 资源就绪（streamable）：立即交给浏览器原生下载器。
   * - 下载地址直接用服务端返回值（就绪时已自带一次性 `?taskTicket=`），前端不拼接；
   * - `mode: 'direct'` 是有界直通（不占本地缓存），只是提示文案不同，同样是「立即开始」；
   * - 浏览器原生下载器**不回传完成状态**，因此只能表达「已开始下载」，绝不写「下载成功」。
   */
  function triggerStreamableDownload(
    job: DownloadJob,
    view: { downloadUrl?: string; mode?: DownloadTaskMode },
  ): void {
    job.status = 'streamable';
    job.mode = view.mode;
    job.downloadUrl = view.downloadUrl ?? job.downloadUrl;
    triggerBrowserDownload(job.downloadUrl, job.fileName);
    MessagePlugin.success(
      view.mode === 'direct'
        ? `已开始直通下载「${job.fileName}」（不占本地缓存）`
        : `已开始下载「${job.fileName}」`,
    );
  }

  /**
   * 轮询一次任务状态。
   * 退避：遵守服务端 retryAfterMs（钳制到 [MIN, MAX]），页面隐藏时降频，失败按最大间隔重试。
   * 状态守卫：queued 继续排期；streamable 立即触发下载；cancelled/expired 为终态，停止轮询。
   */
  async function poll(taskId: string): Promise<void> {
    const job = jobs.value.find(item => item.taskId === taskId);
    if (!job || job.status !== 'queued') return;
    if (polling.has(taskId)) {
      schedulePoll(taskId, MAX_POLL_MS);
      return;
    }
    const generation = generations.get(taskId) ?? 0;
    polling.add(taskId);
    try {
      const view = await fetchDownloadTask(taskId);
      if ((generations.get(taskId) ?? 0) !== generation || !jobs.value.includes(job)) return;
      applyView(job, view);
      if (view.status === 'queued') {
        schedulePoll(taskId, view.retryAfterMs);
        return;
      }
      if (view.status === 'streamable') {
        triggerStreamableDownload(job, view);
        // 保留片刻，让全局指示器展示「已就绪 / 直通下载」后再移除
        removeJob(taskId, 2000);
        return;
      }
      // 终态：停止轮询（被其他入口取消 / 任务过期），保留片刻展示终态文案
      if (view.status === 'expired') {
        MessagePlugin.error(view.message ?? '下载任务已过期，请重新发起下载');
        removeJob(taskId, 1500);
        return;
      }
      if (view.status === 'cancelled') {
        MessagePlugin.info('下载任务已中断');
        removeJob(taskId, 1500);
        return;
      }
      // 未知状态兜底：避免无限轮询
      removeJob(taskId);
    } catch (error) {
      // 轮询失败（网络抖动/服务重启）：保留任务并退避重试一次，避免静默丢失
      if ((generations.get(taskId) ?? 0) !== generation || !jobs.value.includes(job)) return;
      if (taskGone(error)) {
        MessagePlugin.info('下载任务不存在或已过期，请重新发起下载');
        removeJob(taskId);
        return;
      }
      job.message = getDownloadErrorMessage(error) ?? '下载状态查询失败，正在重试';
      schedulePoll(taskId, MAX_POLL_MS);
    } finally {
      polling.delete(taskId);
    }
  }

  function taskGone(error: unknown): boolean {
    const status = (error as { response?: { status?: number }; cause?: { response?: { status?: number } } })?.response?.status
      ?? (error as { cause?: { response?: { status?: number } } })?.cause?.response?.status;
    return status === 404 || status === 410;
  }

  function applyView(job: DownloadJob, view: {
    status: DownloadTaskStatus;
    mode?: DownloadTaskMode;
    queueReason?: DownloadQueueReason;
    queuePosition?: number;
    retryAfterMs?: number;
    message?: string;
    downloadUrl?: string;
  }): void {
    job.status = view.status;
    if (view.mode) job.mode = view.mode;
    job.queueReason = view.queueReason;
    job.queuePosition = view.queuePosition;
    job.retryAfterMs = view.retryAfterMs;
    job.message = view.message ?? '';
    if (view.downloadUrl) job.downloadUrl = view.downloadUrl;
  }

  /**
   * 发起下载：先创建任务，资源可用时立即触发原生下载；
   * 服务器繁忙时进入排队并返回排队说明，由全局指示器持续展示与取消。
   */
  function requestDownload(input: {
    fileId: string;
    fileName: string;
    nocache?: boolean;
  }): Promise<DownloadJob | null> {
    const pending = creating.get(input.fileId);
    if (pending) return pending;
    const request = createRequest(input).finally(() => {
      if (creating.get(input.fileId) === request) creating.delete(input.fileId);
    });
    creating.set(input.fileId, request);
    return request;
  }

  async function createRequest(input: { fileId: string; fileName: string; nocache?: boolean }): Promise<DownloadJob | null> {
    const duplicated = jobs.value.find(
      job => job.fileId === input.fileId && job.status === 'queued',
    );
    if (duplicated) {
      MessagePlugin.info('该文件已在下载队列中，请勿重复点击');
      return duplicated;
    }
    const existingJob = jobs.value.find(job => job.fileId === input.fileId);
    if (existingJob) {
      MessagePlugin.info('该文件正在准备下载中，请稍候');
      return existingJob;
    }

    const generation = sessionGeneration;
    let view: Awaited<ReturnType<typeof createDownloadTask>>;
    try {
      view = await createDownloadTask(input.fileId, { nocache: input.nocache });
    } catch (error) {
      if (generation !== sessionGeneration) return null;
      throw error;
    }
    if (generation !== sessionGeneration) return null;
    const job: DownloadJob = {
      taskId: view.taskId,
      fileId: input.fileId,
      fileName: input.fileName,
      downloadUrl: view.downloadUrl ?? '',
      status: view.status,
      mode: view.mode,
      queueReason: view.queueReason,
      queuePosition: view.queuePosition,
      retryAfterMs: view.retryAfterMs,
      message: view.message ?? '',
      createdAt: Date.now(),
    };

    // 资源可用（含结构性不可行的 direct 直通）：立即触发下载，不进入队列视图
    if (view.status === 'streamable') {
      triggerStreamableDownload(job, view);
      return job;
    }
    // 创建即终态（极少见）：不进入轮询
    if (view.status === 'cancelled' || view.status === 'expired') {
      MessagePlugin.error(view.message ?? '下载任务不可用，请重新发起下载');
      return null;
    }

    jobs.value = [...jobs.value, job];
    MessagePlugin.info(view.message || '服务器当前下载任务较多，已加入排队，请稍候');
    schedulePoll(job.taskId, view.retryAfterMs);
    return job;
  }

  /**
   * 取消任务。以**服务端返回的状态**为准，不做乐观置为 cancelled：
   * - cancelled：取消生效，移除本地任务；
   * - expired：任务已过期，按过期提示并移除；
   * - streamable：预约已交接给正文请求（该次传输已开始），取消不再生效，按服务端状态收尾；
   * - 仍为 queued 或请求失败：保留任务并按服务端节奏恢复轮询，不误报「已取消」。
   */
  async function cancel(taskId: string): Promise<void> {
    const session = sessionGeneration;
    const job = jobs.value.find(item => item.taskId === taskId);
    generations.set(taskId, (generations.get(taskId) ?? 0) + 1);
    const timer = timers.get(taskId);
    if (timer) clearTimeout(timer);
    timers.delete(taskId);
    try {
      const view = await cancelDownloadTask(taskId);
      if (session !== sessionGeneration) return;
      if (job) applyView(job, view);
      if (view.status === 'cancelled') {
        if (job) MessagePlugin.info(`已取消「${job.fileName}」的下载排队`);
        removeJob(taskId);
        return;
      }
      if (view.status === 'expired') {
        MessagePlugin.warning(view.message ?? '下载任务已过期，请重新发起下载');
        removeJob(taskId);
        return;
      }
      if (view.status === 'streamable') {
        // 资源已交给正文请求：取消不再生效，保留片刻展示「已开始」后移除
        MessagePlugin.info('该下载已开始，取消未生效');
        removeJob(taskId, 2000);
        return;
      }
      // 仍为 queued（取消失败但未报错）：保持任务并继续轮询
      if (job) schedulePoll(taskId, view.retryAfterMs);
    } catch (error) {
      if (session !== sessionGeneration) return;
      if (taskGone(error)) {
        removeJob(taskId);
        return;
      }
      MessagePlugin.error(getDownloadErrorMessage(error) ?? '取消失败，请稍后重试');
      // 取消失败不乐观改状态：保留任务并按既有退避继续轮询
      if (job) schedulePoll(taskId, job.retryAfterMs);
    }
  }

  function errorStatus(error: unknown): number | undefined {
    return (error as { response?: { status?: number } })?.response?.status;
  }

  function errorRetryAfter(error: unknown): number {
    const response = (error as { response?: { data?: { retryAfterMs?: unknown }; headers?: Record<string, unknown> } })?.response;
    const dataMs = Number(response?.data?.retryAfterMs);
    if (Number.isFinite(dataMs) && dataMs > 0) return dataMs;
    const header = response?.headers?.['retry-after'];
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
    return 5_000;
  }

  function applyBatchItemView(item: BatchDownloadItem, view: DownloadTaskView): void {
    item.message = view.message;
    item.errorCode = view.errorCode;
    item.queueReason = view.queueReason;
    item.retryAfterMs = view.retryAfterMs;
    if (view.status === 'queued') item.status = 'queued';
    else if (view.status === 'pending') item.status = 'pending';
    else if (view.status === 'streamable') item.status = view.downloadUrl ? 'activating' : 'error';
    else if (view.status === 'cancelled') item.status = 'cancelled';
    else {
      item.status = 'error';
      item.message = view.message || '下载任务不可用';
    }
  }

  function scheduleBatch(batchId: string, delayMs: number, fn: () => void): void {
    const existing = batchTimers.get(batchId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      batchTimers.delete(batchId);
      fn();
    }, Math.max(0, delayMs));
    batchTimers.set(batchId, timer);
  }

  function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function credentialError(error: unknown, context: DownloadTaskContext): boolean {
    return errorStatus(error) === 401 && context.kind === 'share';
  }

  function finalizeBatchIfDone(batch: DownloadBatch): void {
    if (batch.finished || batch.cancelled) return;
    if (batch.items.some(item => ['pending', 'activating', 'queued'].includes(item.status))) return;
    batch.finished = true;
    const started = batch.items.filter(item => item.status === 'started').length;
    const failed = batch.items.filter(item => item.status === 'error').length;
    if (started > 0) {
      MessagePlugin.info(
        `批量下载已发起：${started} 个文件已交给浏览器${failed > 0 ? `，${failed} 个未开始` : ''}。请留意浏览器是否询问“允许下载多个文件”`,
      );
    } else if (failed > 0) {
      MessagePlugin.warning('批量下载没有文件可交给浏览器，请查看未开始原因');
    }
  }

  function chunkBatchInputs<T>(items: T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let index = 0; index < items.length; index += size) {
      chunks.push(items.slice(index, index + size));
    }
    return chunks;
  }

  function batchHasUnactivatedItems(batch: DownloadBatch): boolean {
    return batch.items.some(item => item.status === 'pending' || item.status === 'activating');
  }

  async function waitUntilBatchPendingCleared(batch: DownloadBatch, generation: number): Promise<void> {
    while (
      generation === batchGeneration
      && !batch.cancelled
      && (batch.pausedReason || batchHasUnactivatedItems(batch))
    ) {
      await delay(200);
    }
  }

  async function resolveBatchLimit(): Promise<number> {
    const publicConfig = usePublicConfigStore();
    if (!publicConfig.loaded) await publicConfig.fetchSiteTitle();
    return publicConfig.downloadMaxBatchFiles;
  }

  async function continueChunkedBatches(
    chunks: Array<Array<{ fileId: string; fileName: string; size?: number }>>,
    context: DownloadTaskContext,
    previous: DownloadBatch,
    generation: number,
  ): Promise<void> {
    let current = previous;
    for (const chunk of chunks) {
      await waitUntilBatchPendingCleared(current, generation);
      if (generation !== batchGeneration || current.cancelled) return;
      try {
        const next = await createSingleBatch(chunk, context, generation);
        if (!next) return;
        current = next;
      } catch (error) {
        recordFailedChunk(chunk, context, error);
        return;
      }
    }
  }

  function recordFailedChunk(
    chunk: Array<{ fileId: string; fileName: string; size?: number }>,
    context: DownloadTaskContext,
    error: unknown,
  ): void {
    const message = getDownloadErrorMessage(error) ?? '后续批次创建失败，剩余文件未开始';
    const batch: DownloadBatch = {
      id: `local:${++batchSequence}`,
      contextKey: downloadContextKey(context),
      context,
      items: chunk.map(item => ({
        fileId: item.fileId,
        fileName: item.fileName,
        size: item.size,
        status: 'error',
        message,
      })),
      createdAt: Date.now(),
      finished: true,
      message,
    };
    batches.value = [...batches.value, batch];
    MessagePlugin.warning(message);
  }

  /** 请求批量下载：创建 pending 批次后由客户端按顺序激活，绝不并发创建全部资源预约。 */
  async function requestBatch(
    inputs: Array<{ fileId: string; fileName: string; size?: number }>,
    context: DownloadTaskContext = { kind: 'user' },
  ): Promise<DownloadBatch | null> {
    if (inputs.length === 0) return null;
    const generation = batchGeneration;
    const limit = await resolveBatchLimit();
    if (generation !== batchGeneration) return null;
    const chunks = chunkBatchInputs(inputs, Math.max(1, limit));
    const first = await createSingleBatch(chunks[0]!, context, generation);
    if (first && chunks.length > 1) {
      void continueChunkedBatches(chunks.slice(1), context, first, generation);
    }
    return first;
  }

  async function createSingleBatch(
    inputs: Array<{ fileId: string; fileName: string; size?: number }>,
    context: DownloadTaskContext,
    generation: number,
  ): Promise<DownloadBatch | null> {
    const view = await createDownloadBatch(inputs.map(item => item.fileId), {}, context);
    if (generation !== batchGeneration) return null;
    const inputMap = new Map(inputs.map(item => [item.fileId, item]));
    const items: BatchDownloadItem[] = view.items.map(item => {
      const source = inputMap.get(item.fileId);
      return {
        fileId: item.fileId,
        fileName: item.fileName || source?.fileName || '未命名文件',
        size: item.size ?? source?.size,
        taskId: item.taskId,
        status: item.taskId ? 'pending' : 'error',
        message: item.message,
        errorCode: item.errorCode,
      };
    });
    const localId = view.batchId || `local:${++batchSequence}`;
    const batch: DownloadBatch = {
      id: localId,
      contextKey: downloadContextKey(context),
      context,
      items,
      createdAt: Date.now(),
      finished: !view.batchId,
    };
    batches.value = [...batches.value, batch];
    if (!view.batchId) {
      function finalizeEmpty(): void {
        const failed = batch.items.filter(item => item.status === 'error').length;
        batch.finished = true;
        if (failed > 0) MessagePlugin.warning('所选文件当前均不可下载，请查看未开始原因');
      }
      finalizeEmpty();
      return batch;
    }
    const pendingCount = batch.items.filter(item => item.status === 'pending').length;
    MessagePlugin.info(`已创建批量下载：将逐个准备 ${pendingCount} 个文件，请留意浏览器是否询问“允许下载多个文件”`);
    queueMicrotask(() => { void pumpBatch(batch); });
    return batch;
  }

  async function waitForBatchTask(batch: DownloadBatch, item: BatchDownloadItem): Promise<DownloadTaskView | null> {
    while (!batch.cancelled && item.status === 'queued' && item.taskId) {
      // 遵守服务端 retryAfterMs，并沿用现有页面隐藏时降频策略。
      const baseDelay = Math.min(MAX_POLL_MS, Math.max(MIN_POLL_MS, item.retryAfterMs ?? MIN_POLL_MS));
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      await delay(hidden ? baseDelay * HIDDEN_BACKOFF : baseDelay);
      if (batch.cancelled) return null;
      try {
        const view = await fetchDownloadTask(item.taskId, batch.context);
        applyBatchItemView(item, view);
        if (view.status === 'queued') continue;
        return view;
      } catch (error) {
        if (errorStatus(error) === 404 || errorStatus(error) === 410) {
          item.status = 'error';
          item.message = '下载任务已过期，请重新发起';
          return null;
        }
        item.message = getDownloadErrorMessage(error) ?? '下载状态查询失败，正在重试';
        item.retryAfterMs = MAX_POLL_MS;
      }
    }
    return null;
  }

  async function pumpBatch(batch: DownloadBatch): Promise<void> {
    if (batch.cancelled || batch.pausedReason || batch.finished || batchBusy.has(batch.id)) return;
    batchBusy.add(batch.id);
    const generation = batchGeneration;
    try {
      while (!batch.cancelled && !batch.pausedReason && generation === batchGeneration) {
        const item = batch.items.find(candidate => candidate.status === 'pending');
        if (!item) break;
        if (!item.taskId) {
          item.status = 'error';
          item.message = '缺少任务标识';
          continue;
        }
        item.status = 'activating';
        item.message = '正在准备下载...';
        let view: DownloadTaskView;
        try {
          view = await activateDownloadTask(item.taskId, batch.context);
        } catch (error) {
          if (generation !== batchGeneration || batch.cancelled) return;
          if (credentialError(error, batch.context)) {
            item.status = 'pending';
            batch.pausedReason = 'credential';
            batch.message = '分享访问凭据已失效，请重新验证密码后继续批量下载';
            return;
          }
          if (errorStatus(error) === 429) {
            item.status = 'pending';
            const waitMs = errorRetryAfter(error);
            const code = String(getApiErrorDetails(error).code ?? '').toUpperCase();
            const capacityLimited = code === 'DOWNLOAD_STREAM_CAPACITY_EXCEEDED'
              || code === 'DOWNLOAD_SERVER_BUSY';
            batch.pausedReason = capacityLimited ? 'capacity' : 'rate';
            batch.message = capacityLimited
              ? `下载连接繁忙，${Math.max(1, Math.ceil(waitMs / 1000))} 秒后自动继续（${item.fileName}）`
              : `下载频率受限，${Math.max(1, Math.ceil(waitMs / 1000))} 秒后自动继续（${item.fileName}）`;
            scheduleBatch(batch.id, waitMs, () => {
              if (batch.pausedReason === 'rate' || batch.pausedReason === 'capacity') {
                batch.pausedReason = undefined;
                batch.message = undefined;
                void pumpBatch(batch);
              }
            });
            return;
          }
          item.status = 'error';
          item.errorCode = (error as { errorCode?: string }).errorCode;
          item.message = getDownloadErrorMessage(error) ?? '无法准备该文件，已跳过';
          continue;
        }
        if (generation !== batchGeneration || batch.cancelled) return;
        applyBatchItemView(item, view);
        if (view.status === 'queued') {
          view = (await waitForBatchTask(batch, item)) ?? view;
        }
        if (batch.cancelled || generation !== batchGeneration) return;
        const afterStatus = item.status as BatchDownloadItem['status'];
        if (afterStatus === 'error' || afterStatus === 'cancelled') continue;
        if (view.status !== 'streamable' || !view.downloadUrl) {
          item.status = 'error';
          item.message = view.message || '下载任务不可用';
          continue;
        }
        triggerBrowserDownload(view.downloadUrl, item.fileName);
        item.status = 'started';
        item.message = view.mode === 'direct'
          ? '已开始直通下载（不占本地缓存）'
          : '已交给浏览器下载';
        // 控制启动节奏；真正并发响应由服务端全局/每用户流租约限制。
        await delay(800);
      }
    } finally {
      batchBusy.delete(batch.id);
      if (generation === batchGeneration) finalizeBatchIfDone(batch);
    }
  }

  /** 凭据失效或手动恢复后继续尚未激活的批次。 */
  function resumeBatch(batchId: string): void {
    const batch = batches.value.find(item => item.id === batchId);
    if (!batch || batch.cancelled || batch.finished) return;
    batch.pausedReason = undefined;
    batch.message = undefined;
    void pumpBatch(batch);
  }

  /** 取消批次：只取消 pending/queued 任务，已经交给浏览器的正文无法撤回。 */
  async function cancelBatch(batchId: string): Promise<void> {
    const batch = batches.value.find(item => item.id === batchId);
    if (!batch || batch.cancelled) return;
    batch.cancelled = true;
    batch.pausedReason = undefined;
    const timer = batchTimers.get(batchId);
    if (timer) {
      clearTimeout(timer);
      batchTimers.delete(batchId);
    }
    const generation = batchGeneration;
    await Promise.allSettled(batch.items.map(async (item) => {
      if (item.status === 'started' || item.status === 'error' || item.status === 'cancelled') return;
      item.status = 'cancelled';
      if (!item.taskId) return;
      try {
        await cancelDownloadTask(item.taskId, batch.context);
        if (generation !== batchGeneration) return;
        item.message = '已取消未开始的下载任务';
      } catch {
        item.message = '取消请求已发送，任务可能已开始';
      }
    }));
    if (generation === batchGeneration) MessagePlugin.info('已取消尚未开始的批量下载；浏览器中已开始的下载不受影响');
  }

  function latestBatchForContext(contextKey: string): DownloadBatch | undefined {
    return batches.value.filter(batch => batch.contextKey === contextKey).slice(-1)[0];
  }

  /** 页面重新可见时立即刷新一次，避免后台降频导致的长时间延迟 */
  function refreshOnVisible(): void {
    if (typeof document === 'undefined') return;
    if (document.visibilityState !== 'visible') return;
    for (const job of jobs.value) {
      if (job.status === 'queued') void poll(job.taskId);
    }
    for (const batch of batches.value) {
      if (!batch.cancelled && !batch.pausedReason && batch.finished === false) void pumpBatch(batch);
    }
  }

  /** 停止全部轮询（登出/离开页面时调用） */
  function stopAll(): void {
    sessionGeneration++;
    batchGeneration++;
    creating.clear();
    generations.clear();
    polling.clear();
    batchBusy.clear();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const timer of batchTimers.values()) clearTimeout(timer);
    batchTimers.clear();
    jobs.value = [];
    batches.value = [];
  }

  return {
    jobs,
    activeJobs,
    queuedJobs,
    hasActiveJobs,
    isServerBusy,
    batches,
    activeBatches,
    requestDownload,
    requestBatch,
    resumeBatch,
    cancelBatch,
    latestBatchForContext,
    cancel,
    refreshOnVisible,
    stopAll,
  };
});

/** 排队原因的展示文案（与后端 message 保持一致的语义） */
export function queueReasonLabel(reason?: DownloadQueueReason): string {
  switch (reason) {
    case 'upstream':
      return '服务器下载连接繁忙';
    case 'server_load':
      return '服务器负载较高';
    default:
      return '等待服务器释放磁盘空间';
  }
}

/**
 * 下载任务的状态文案（供全局指示器展示）。
 * 明确区分：排队中（带原因）/ 已就绪（正在交给浏览器）/ 直通下载 / 已中断 / 已过期。
 * 任何分支都只表达「已开始下载」，绝不出现「下载成功」（浏览器原生下载器不回传完成态）。
 */
export function downloadStatusLabel(
  job: Pick<DownloadJob, 'status' | 'mode' | 'message' | 'queueReason'>,
): string {
  switch (job.status) {
    case 'queued':
      return `排队中 · ${job.message || queueReasonLabel(job.queueReason)}`;
    case 'streamable':
      return job.mode === 'direct'
        ? '直通下载 · 不占本地缓存，已开始下载'
        : '已就绪 · 正在交给浏览器下载';
    case 'cancelled':
      return '已中断';
    case 'expired':
      return job.message || '已过期 · 请重新发起下载';
    default:
      return job.message || '处理中';
  }
}
