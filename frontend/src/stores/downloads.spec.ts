// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useDownloadsStore, downloadStatusLabel } from './downloads';

const triggerBrowserDownload = vi.fn();
const createDownloadTask = vi.fn();
const createDownloadBatch = vi.fn();
const activateDownloadTask = vi.fn();
const fetchDownloadTask = vi.fn();
const cancelDownloadTask = vi.fn();
const messageInfo = vi.fn();
const messageSuccess = vi.fn();
const messageError = vi.fn();
const messageWarning = vi.fn();

vi.mock('../utils/download', () => ({
  triggerBrowserDownload: (...args: unknown[]) => triggerBrowserDownload(...args),
}));

vi.mock('../api/download-task', () => ({
  createDownloadTask: (...args: unknown[]) => createDownloadTask(...args),
  createDownloadBatch: (...args: unknown[]) => createDownloadBatch(...args),
  activateDownloadTask: (...args: unknown[]) => activateDownloadTask(...args),
  fetchDownloadTask: (...args: unknown[]) => fetchDownloadTask(...args),
  cancelDownloadTask: (...args: unknown[]) => cancelDownloadTask(...args),
  downloadContextKey: (context: { kind: string; token?: string }) =>
    context.kind === 'user' ? 'user' : `share:${context.token}`,
}));

vi.mock('../utils/message', () => ({
  default: {
    info: (...args: unknown[]) => messageInfo(...args),
    success: (...args: unknown[]) => messageSuccess(...args),
    error: (...args: unknown[]) => messageError(...args),
    warning: (...args: unknown[]) => messageWarning(...args),
  },
}));

const publicConfigState = { loaded: true, downloadMaxBatchFiles: 50, fetchSiteTitle: vi.fn() };
vi.mock('./public-config', () => ({
  usePublicConfigStore: () => publicConfigState,
}));

function queuedView(overrides: Record<string, unknown> = {}) {
  return {
    taskId: 'task-1',
    status: 'queued',
    queueReason: 'disk',
    queuePosition: 3,
    retryAfterMs: 1000,
    expectedSize: 1024,
    downloadUrl: '/api/files/f1/download',
    expiresAt: new Date(Date.now() + 900_000).toISOString(),
    message: '正在等待服务器释放磁盘空间，前面还有 2 个任务',
    ...overrides,
  };
}

describe('downloads store', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useRealTimers();
    triggerBrowserDownload.mockReset();
    createDownloadTask.mockReset();
    createDownloadBatch.mockReset();
    activateDownloadTask.mockReset();
    fetchDownloadTask.mockReset();
    cancelDownloadTask.mockReset();
    messageInfo.mockReset();
    messageSuccess.mockReset();
    messageError.mockReset();
    messageWarning.mockReset();
    publicConfigState.loaded = true;
    publicConfigState.downloadMaxBatchFiles = 50;
  });

  it.each([404, 410])('clears a permanently missing download task (%s)', async (status) => {
    vi.useFakeTimers();
    try {
      const store = useDownloadsStore();
      createDownloadTask.mockResolvedValueOnce(queuedView());
      await store.requestDownload({ fileId: 'f1', fileName: 'old.bin' });
      fetchDownloadTask.mockRejectedValueOnce({ response: { status } });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fetchDownloadTask).toHaveBeenCalledTimes(1);
      expect(store.jobs).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('discards a creation response arriving after the account changes', async () => {
    const store = useDownloadsStore();
    let finish!: (view: ReturnType<typeof queuedView>) => void;
    createDownloadTask.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const oldRequest = store.requestDownload({fileId: 'f1', fileName: 'previous.bin'});
    store.stopAll();
    createDownloadTask.mockResolvedValueOnce(queuedView({taskId: 'new'}));
    await store.requestDownload({fileId: 'f1', fileName: 'current.bin'});
    finish(queuedView({status: 'streamable'}));
    expect(await oldRequest).toBeNull();
    expect(triggerBrowserDownload).not.toHaveBeenCalled();
    expect(store.jobs.map(job => job.fileName)).toEqual(['current.bin']);
    store.stopAll();
  });

  it('资源可用时立即触发浏览器原生下载，不进入队列视图', async () => {
    createDownloadTask.mockResolvedValueOnce({
      taskId: 'task-ready',
      status: 'streamable',
      expectedSize: 10,
      downloadUrl: '/api/files/f1/download',
      expiresAt: new Date(Date.now() + 1000).toISOString(),
    });
    const store = useDownloadsStore();

    const job = await store.requestDownload({ fileId: 'f1', fileName: 'a.bin' });

    expect(job?.status).toBe('streamable');
    expect(triggerBrowserDownload).toHaveBeenCalledWith('/api/files/f1/download', 'a.bin');
    expect(store.jobs).toHaveLength(0);
    expect(store.hasActiveJobs).toBe(false);
  });

  it('服务器繁忙时进入排队并展示原因/位置，放行后自动触发下载', async () => {
    vi.useFakeTimers();
    createDownloadTask.mockResolvedValueOnce(queuedView());
    const store = useDownloadsStore();

    await store.requestDownload({ fileId: 'f1', fileName: 'big.bin' });
    expect(store.jobs).toHaveLength(1);
    expect(store.isServerBusy).toBe(true);
    expect(store.jobs[0].message).toContain('前面还有 2 个任务');
    expect(messageInfo).toHaveBeenCalled();

    fetchDownloadTask.mockResolvedValueOnce(queuedView({ message: '仍在等待服务器释放磁盘空间' }));
    await vi.advanceTimersByTimeAsync(1100);
    expect(fetchDownloadTask).toHaveBeenCalledWith('task-1');
    expect(store.jobs).toHaveLength(1);

    fetchDownloadTask.mockResolvedValueOnce({
      taskId: 'task-1',
      status: 'streamable',
      expectedSize: 1024,
      downloadUrl: '/api/files/f1/download',
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
    });
    await vi.advanceTimersByTimeAsync(1100);

    expect(triggerBrowserDownload).toHaveBeenCalledWith('/api/files/f1/download', 'big.bin');
    expect(messageSuccess).toHaveBeenCalled();

    // 完成后延迟移除任务
    await vi.advanceTimersByTimeAsync(2100);
    expect(store.jobs).toHaveLength(0);
    vi.useRealTimers();
  });

  it('同一文件的排队任务不会被重复创建', async () => {
    createDownloadTask.mockResolvedValueOnce(queuedView());
    const store = useDownloadsStore();

    await store.requestDownload({ fileId: 'f1', fileName: 'big.bin' });
    await store.requestDownload({ fileId: 'f1', fileName: 'big.bin' });

    expect(createDownloadTask).toHaveBeenCalledTimes(1);
    expect(messageInfo).toHaveBeenCalledWith('该文件已在下载队列中，请勿重复点击');
  });

  it('取消排队任务会调用取消接口并移除本地任务', async () => {
    createDownloadTask.mockResolvedValueOnce(queuedView());
    cancelDownloadTask.mockResolvedValueOnce(queuedView({ status: 'cancelled' }));
    const store = useDownloadsStore();

    await store.requestDownload({ fileId: 'f1', fileName: 'big.bin' });
    await store.cancel('task-1');

    expect(cancelDownloadTask).toHaveBeenCalledWith('task-1');
    expect(store.jobs).toHaveLength(0);
  });

  it('轮询失败时保留任务并提示重试，不静默丢失', async () => {
    vi.useFakeTimers();
    createDownloadTask.mockResolvedValueOnce(queuedView());
    fetchDownloadTask.mockRejectedValueOnce(new Error('network down'));
    const store = useDownloadsStore();

    await store.requestDownload({ fileId: 'f1', fileName: 'big.bin' });
    await vi.advanceTimersByTimeAsync(1100);

    expect(store.jobs).toHaveLength(1);
    expect(store.jobs[0].message).toContain('下载状态查询失败');
    store.stopAll();
    vi.useRealTimers();
  });

  it('stopAll 清理任务与定时器', async () => {
    vi.useFakeTimers();
    createDownloadTask.mockResolvedValueOnce(queuedView());
    const store = useDownloadsStore();
    await store.requestDownload({ fileId: 'f1', fileName: 'big.bin' });

    store.stopAll();
    expect(store.jobs).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetchDownloadTask).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('direct 模式在 streamable 后立即触发下载，展示直通提示且不进入队列', async () => {
    createDownloadTask.mockResolvedValueOnce({
      taskId: 'task-direct',
      status: 'streamable',
      mode: 'direct',
      expectedSize: 8 * 1024 * 1024 * 1024,
      // 就绪地址已自带一次性票据：前端直接使用，不自行拼接
      downloadUrl: '/api/files/f1/download?taskTicket=ticket-abc',
      ticket: 'ticket-abc',
      ticketExpiresAt: new Date(Date.now() + 120_000).toISOString(),
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
    });
    const store = useDownloadsStore();

    const job = await store.requestDownload({ fileId: 'f1', fileName: 'huge.iso' });

    expect(job?.mode).toBe('direct');
    expect(triggerBrowserDownload).toHaveBeenCalledWith(
      '/api/files/f1/download?taskTicket=ticket-abc',
      'huge.iso',
    );
    expect(messageSuccess).toHaveBeenCalledWith('已开始直通下载「huge.iso」（不占本地缓存）');
    // direct 是「可立即下载」，绝不进入排队视图
    expect(store.jobs).toHaveLength(0);
  });

  it('轮询到 direct-ready 时直接触发下载，并在指示器展示「直通下载」', async () => {
    vi.useFakeTimers();
    createDownloadTask.mockResolvedValueOnce(queuedView());
    const store = useDownloadsStore();
    await store.requestDownload({ fileId: 'f1', fileName: 'huge.iso' });
    expect(store.jobs).toHaveLength(1);
    expect(store.jobs[0].status).toBe('queued');

    fetchDownloadTask.mockResolvedValueOnce({
      taskId: 'task-1',
      status: 'streamable',
      mode: 'direct',
      expectedSize: 8 * 1024 * 1024 * 1024,
      downloadUrl: '/api/files/f1/download?taskTicket=t2',
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
      message: '文件较大，将以直通方式下载（不占用本地缓存）',
    });
    await vi.advanceTimersByTimeAsync(1100);

    expect(triggerBrowserDownload).toHaveBeenCalledWith('/api/files/f1/download?taskTicket=t2', 'huge.iso');
    expect(store.jobs[0].mode).toBe('direct');
    expect(downloadStatusLabel(store.jobs[0])).toContain('直通下载');
    // 保留片刻后移除
    await vi.advanceTimersByTimeAsync(2100);
    expect(store.jobs).toHaveLength(0);
    vi.useRealTimers();
  });

  it('轮询退避遵守服务端 retryAfterMs（排队时按建议间隔再次查询）', async () => {
    vi.useFakeTimers();
    // 首次轮询按最小间隔 1s
    createDownloadTask.mockResolvedValueOnce(queuedView());
    const store = useDownloadsStore();
    await store.requestDownload({ fileId: 'f1', fileName: 'big.bin' });

    // 第 1 次轮询（t≈1000ms）返回 queued，建议间隔 3s → 下一次应在 t≈4000ms
    fetchDownloadTask.mockResolvedValueOnce(queuedView({ retryAfterMs: 3000 }));
    await vi.advanceTimersByTimeAsync(1100);
    expect(fetchDownloadTask).toHaveBeenCalledTimes(1);

    // t=3000ms：仍未到下一次
    await vi.advanceTimersByTimeAsync(1900);
    expect(fetchDownloadTask).toHaveBeenCalledTimes(1);

    // t=4000ms：到达建议间隔后触发下一次
    fetchDownloadTask.mockResolvedValueOnce(queuedView({ retryAfterMs: 3000 }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchDownloadTask).toHaveBeenCalledTimes(2);
    store.stopAll();
    vi.useRealTimers();
  });

  it('任务返回 cancelled 时停止轮询并提示已中断', async () => {
    vi.useFakeTimers();
    createDownloadTask.mockResolvedValueOnce(queuedView());
    const store = useDownloadsStore();
    await store.requestDownload({ fileId: 'f1', fileName: 'big.bin' });

    fetchDownloadTask.mockResolvedValueOnce(queuedView({ status: 'cancelled' }));
    await vi.advanceTimersByTimeAsync(1100);
    expect(messageInfo).toHaveBeenCalledWith('下载任务已中断');
    expect(store.jobs).toHaveLength(1); // 保留片刻展示终态

    // 终态后不再轮询
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchDownloadTask).toHaveBeenCalledTimes(1);
    expect(store.jobs).toHaveLength(0);
    vi.useRealTimers();
  });

  it('任务返回 expired 时停止轮询并给出过期提示', async () => {
    vi.useFakeTimers();
    createDownloadTask.mockResolvedValueOnce(queuedView());
    const store = useDownloadsStore();
    await store.requestDownload({ fileId: 'f1', fileName: 'big.bin' });

    fetchDownloadTask.mockResolvedValueOnce(
      queuedView({ status: 'expired', message: '下载任务已过期，请重新发起下载' }),
    );
    await vi.advanceTimersByTimeAsync(1100);
    expect(messageError).toHaveBeenCalledWith('下载任务已过期，请重新发起下载');

    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchDownloadTask).toHaveBeenCalledTimes(1);
    expect(store.jobs).toHaveLength(0);
    vi.useRealTimers();
  });

  it('取消以服务端返回状态为准：已交接（streamable）时取消不生效，不乐观置为 cancelled', async () => {
    vi.useFakeTimers();
    createDownloadTask.mockResolvedValueOnce(queuedView());
    // 服务端返回 streamable（预约已交给正文请求），取消不生效
    cancelDownloadTask.mockResolvedValueOnce(queuedView({ status: 'streamable' }));
    const store = useDownloadsStore();
    await store.requestDownload({ fileId: 'f1', fileName: 'big.bin' });

    await store.cancel('task-1');

    expect(messageInfo).toHaveBeenCalledWith('该下载已开始，取消未生效');
    expect(messageInfo).not.toHaveBeenCalledWith('已取消「big.bin」的下载排队');
    // 不乐观置为 cancelled：任务仍按服务端 streamable 状态保留片刻
    expect(store.jobs[0]?.status).toBe('streamable');
    await vi.advanceTimersByTimeAsync(2100);
    expect(store.jobs).toHaveLength(0);
    vi.useRealTimers();
  });

  it('取消失败时不误报成功，保留任务并恢复轮询', async () => {
    vi.useFakeTimers();
    createDownloadTask.mockResolvedValueOnce(queuedView());
    cancelDownloadTask.mockRejectedValueOnce(new Error('network down'));
    const store = useDownloadsStore();
    await store.requestDownload({ fileId: 'f1', fileName: 'big.bin' });

    await store.cancel('task-1');

    expect(messageError).toHaveBeenCalledWith('取消失败，请稍后重试');
    expect(store.jobs).toHaveLength(1);
    expect(store.jobs[0].status).toBe('queued');
    store.stopAll();
    vi.useRealTimers();
  });

  it('downloadStatusLabel 逐状态区分（排队/就绪/直通/中断/过期）', () => {
    expect(downloadStatusLabel({
      status: 'queued', message: '', queueReason: 'upstream',
    })).toContain('排队中');
    expect(downloadStatusLabel({ status: 'streamable', message: '' })).toContain('已就绪');
    expect(downloadStatusLabel({ status: 'streamable', mode: 'direct', message: '' })).toContain('直通下载');
    expect(downloadStatusLabel({ status: 'cancelled', message: '' })).toBe('已中断');
    expect(downloadStatusLabel({ status: 'expired', message: '' })).toContain('已过期');
    // 严禁虚假完成态
    for (const label of [
      downloadStatusLabel({ status: 'streamable', message: '' }),
      downloadStatusLabel({ status: 'streamable', mode: 'direct', message: '' }),
    ]) {
      expect(label).not.toContain('下载成功');
    }
  });

  it('并发请求同一文件只创建一次下载任务', async () => {
    let resolve!: (view: unknown) => void;
    createDownloadTask.mockReturnValue(new Promise(r => { resolve = r; }));
    const store = useDownloadsStore();
    const first = store.requestDownload({ fileId: 'f1', fileName: 'a' });
    const second = store.requestDownload({ fileId: 'f1', fileName: 'a' });
    expect(createDownloadTask).toHaveBeenCalledTimes(1);
    resolve(queuedView());
    await Promise.all([first, second]);
    expect(store.jobs).toHaveLength(1);
    store.stopAll();
  });

  it('可见性刷新与定时轮询重叠时只触发一次下载', async () => {
    vi.useFakeTimers();
    createDownloadTask.mockResolvedValueOnce(queuedView());
    let resolve!: (view: unknown) => void;
    fetchDownloadTask.mockReturnValue(new Promise(r => { resolve = r; }));
    const store = useDownloadsStore();
    await store.requestDownload({ fileId: 'f1', fileName: 'a' });
    store.refreshOnVisible();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchDownloadTask).toHaveBeenCalledTimes(1);
    resolve(queuedView({ status: 'streamable' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(triggerBrowserDownload).toHaveBeenCalledTimes(1);
    store.stopAll();
  });

  it('批量下载按顺序激活并逐个交给浏览器，不出现虚假成功文案', async () => {
    vi.useFakeTimers();
    try {
      createDownloadBatch.mockResolvedValueOnce({
        batchId: 'batch-1',
        items: [
          { fileId: 'f1', taskId: 'task-1', status: 'pending' },
          { fileId: 'f2', taskId: 'task-2', status: 'pending' },
        ],
      });
      activateDownloadTask.mockImplementation(async (taskId: string) => ({
        taskId,
        status: 'streamable',
        expectedSize: 10,
        downloadUrl: `/api/files/${taskId === 'task-1' ? 'f1' : 'f2'}/download?taskTicket=t-${taskId}`,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      }));
      const store = useDownloadsStore();
      const batch = await store.requestBatch([
        { fileId: 'f1', fileName: 'a.bin', size: 10 },
        { fileId: 'f2', fileName: 'b.bin', size: 10 },
      ]);
      expect(batch?.id).toBe('batch-1');
      await vi.advanceTimersByTimeAsync(3_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(activateDownloadTask.mock.calls.map(call => call[0])).toEqual(['task-1', 'task-2']);
      expect(triggerBrowserDownload.mock.calls.map(call => call[1])).toEqual(['a.bin', 'b.bin']);
      expect(store.batches[0].finished).toBe(true);
      expect(store.batches[0].items.map(item => item.status)).toEqual(['started', 'started']);
      expect(JSON.stringify([messageInfo.mock.calls, messageSuccess.mock.calls, messageWarning.mock.calls]))
        .not.toContain('下载成功');
      store.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('批量激活遇 429 暂停整批并按 retryAfterMs 用同一任务续跑', async () => {
    vi.useFakeTimers();
    try {
      createDownloadBatch.mockResolvedValueOnce({
        batchId: 'batch-2',
        items: [{ fileId: 'f1', taskId: 'task-1', status: 'pending' }],
      });
      activateDownloadTask
        .mockRejectedValueOnce({ response: { status: 429, data: { retryAfterMs: 5_000 } } })
        .mockResolvedValueOnce({
          taskId: 'task-1',
          status: 'streamable',
          expectedSize: 10,
          downloadUrl: '/api/files/f1/download?taskTicket=ok',
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
        });
      const store = useDownloadsStore();
      await store.requestBatch([{ fileId: 'f1', fileName: 'a.bin', size: 10 }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(store.batches[0].pausedReason).toBe('rate');
      expect(store.batches[0].items[0].status).toBe('pending');
      expect(activateDownloadTask).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5_100);
      expect(activateDownloadTask).toHaveBeenCalledTimes(2);
      expect(activateDownloadTask.mock.calls[1][0]).toBe('task-1');
      expect(triggerBrowserDownload).toHaveBeenCalledWith('/api/files/f1/download?taskTicket=ok', 'a.bin');
      store.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('批量中单文件 403 被记为未开始，后续文件继续', async () => {
    vi.useFakeTimers();
    try {
      createDownloadBatch.mockResolvedValueOnce({
        batchId: 'batch-3',
        items: [
          { fileId: 'f1', taskId: 'task-1', status: 'pending' },
          { fileId: 'f2', taskId: 'task-2', status: 'pending' },
        ],
      });
      activateDownloadTask
        .mockRejectedValueOnce({ response: { status: 403, data: { message: '无权下载' } } })
        .mockResolvedValueOnce({
          taskId: 'task-2',
          status: 'streamable',
          expectedSize: 10,
          downloadUrl: '/api/files/f2/download?taskTicket=ok',
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
        });
      const store = useDownloadsStore();
      await store.requestBatch([
        { fileId: 'f1', fileName: 'a.bin' },
        { fileId: 'f2', fileName: 'b.bin' },
      ]);
      await vi.advanceTimersByTimeAsync(3_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(store.batches[0].items.map(item => item.status)).toEqual(['error', 'started']);
      expect(triggerBrowserDownload).toHaveBeenCalledTimes(1);
      expect(messageInfo).toHaveBeenCalledWith(expect.stringContaining('1 个未开始'));
      store.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('批量排队轮询遵守服务端 retryAfterMs，而不是硬编码间隔', async () => {
    vi.useFakeTimers();
    try {
      createDownloadBatch.mockResolvedValueOnce({
        batchId: 'batch-retry',
        items: [{ fileId: 'f1', taskId: 'task-1', status: 'pending' }],
      });
      activateDownloadTask.mockResolvedValueOnce({
        taskId: 'task-1',
        status: 'queued',
        expectedSize: 10,
        queueReason: 'disk',
        retryAfterMs: 2_500,
        message: '排队中',
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
      });
      fetchDownloadTask.mockResolvedValueOnce({
        taskId: 'task-1',
        status: 'streamable',
        expectedSize: 10,
        downloadUrl: '/api/files/f1/download?taskTicket=ok',
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      });
      const store = useDownloadsStore();
      await store.requestBatch([{ fileId: 'f1', fileName: 'a.bin' }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(store.batches[0].items[0].status).toBe('queued');

      await vi.advanceTimersByTimeAsync(2_000);
      expect(fetchDownloadTask).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(600);
      expect(fetchDownloadTask).toHaveBeenCalledTimes(1);
      expect(triggerBrowserDownload).toHaveBeenCalledWith('/api/files/f1/download?taskTicket=ok', 'a.bin');
      store.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('批量激活遇容量 429 时提示连接繁忙并自动续跑', async () => {
    vi.useFakeTimers();
    try {
      createDownloadBatch.mockResolvedValueOnce({
        batchId: 'batch-capacity',
        items: [{ fileId: 'f1', taskId: 'task-1', status: 'pending' }],
      });
      activateDownloadTask
        .mockRejectedValueOnce({
          response: {
            status: 429,
            data: { errorCode: 'DOWNLOAD_STREAM_CAPACITY_EXCEEDED', retryAfterMs: 4_000 },
          },
        })
        .mockResolvedValueOnce({
          taskId: 'task-1',
          status: 'streamable',
          expectedSize: 10,
          downloadUrl: '/api/files/f1/download?taskTicket=ok',
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
        });
      const store = useDownloadsStore();
      await store.requestBatch([{ fileId: 'f1', fileName: 'a.bin', size: 10 }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(store.batches[0].pausedReason).toBe('capacity');
      expect(store.batches[0].message).toContain('下载连接繁忙');
      await vi.advanceTimersByTimeAsync(4_100);
      expect(activateDownloadTask).toHaveBeenCalledTimes(2);
      store.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('超过公开上限时拆成顺序批次，且等上一批 pending 清空后再创建下一批', async () => {
    vi.useFakeTimers();
    try {
      publicConfigState.downloadMaxBatchFiles = 1;
      createDownloadBatch
        .mockResolvedValueOnce({
          batchId: 'batch-a',
          items: [{ fileId: 'f1', taskId: 'task-1', status: 'pending' }],
        })
        .mockResolvedValueOnce({
          batchId: 'batch-b',
          items: [{ fileId: 'f2', taskId: 'task-2', status: 'pending' }],
        });
      activateDownloadTask.mockImplementation(async (taskId: string) => ({
        taskId,
        status: 'streamable',
        expectedSize: 10,
        downloadUrl: `/api/files/${taskId}/download?taskTicket=t`,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      }));
      const store = useDownloadsStore();
      await store.requestBatch([
        { fileId: 'f1', fileName: 'a.bin' },
        { fileId: 'f2', fileName: 'b.bin' },
      ]);
      expect(createDownloadBatch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1_200);
      expect(createDownloadBatch).toHaveBeenCalledTimes(2);
      expect(createDownloadBatch.mock.calls[1][0]).toEqual(['f2']);
      store.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('后续拆批创建失败时保留未开始文件并提示原因', async () => {
    vi.useFakeTimers();
    try {
      publicConfigState.downloadMaxBatchFiles = 1;
      createDownloadBatch
        .mockResolvedValueOnce({
          batchId: 'batch-a',
          items: [{ fileId: 'f1', taskId: 'task-1', status: 'pending' }],
        })
        .mockRejectedValueOnce({
          response: { status: 429, data: { message: '下载过于频繁，请稍后再试' } },
        });
      activateDownloadTask.mockImplementation(async (taskId: string) => ({
        taskId,
        status: 'streamable',
        expectedSize: 10,
        downloadUrl: `/api/files/${taskId}/download?taskTicket=t`,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      }));
      const store = useDownloadsStore();
      await store.requestBatch([
        { fileId: 'f1', fileName: 'a.bin' },
        { fileId: 'f2', fileName: 'b.bin' },
      ]);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1_200);
      expect(createDownloadBatch).toHaveBeenCalledTimes(2);
      const failed = store.batches.find(batch => batch.items.some(item => item.fileId === 'f2'));
      expect(failed?.finished).toBe(true);
      expect(failed?.items[0]).toEqual(expect.objectContaining({
        fileId: 'f2',
        status: 'error',
      }));
      expect(messageWarning).toHaveBeenCalled();
      store.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('取消批次只取消尚未交给浏览器的任务', async () => {
    vi.useFakeTimers();
    try {
      createDownloadBatch.mockResolvedValueOnce({
        batchId: 'batch-cancel',
        items: [
          { fileId: 'f1', taskId: 'task-1', status: 'pending' },
          { fileId: 'f2', taskId: 'task-2', status: 'pending' },
        ],
      });
      activateDownloadTask.mockResolvedValue({
        taskId: 'task-1',
        status: 'queued',
        expectedSize: 10,
        retryAfterMs: 5_000,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      });
      cancelDownloadTask.mockResolvedValue({ taskId: 'task-1', status: 'cancelled' });
      const store = useDownloadsStore();
      const batch = await store.requestBatch([
        { fileId: 'f1', fileName: 'a.bin' },
        { fileId: 'f2', fileName: 'b.bin' },
      ]);
      await vi.advanceTimersByTimeAsync(0);
      await store.cancelBatch(batch!.id);
      expect(cancelDownloadTask).toHaveBeenCalled();
      expect(store.batches[0].cancelled).toBe(true);
      store.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('分享批量凭据失效时暂停，恢复后继续激活', async () => {
    vi.useFakeTimers();
    try {
      createDownloadBatch.mockResolvedValueOnce({
        batchId: 'batch-share',
        items: [{ fileId: 'f1', taskId: 'task-1', status: 'pending' }],
      });
      activateDownloadTask
        .mockRejectedValueOnce({ response: { status: 401 } })
        .mockResolvedValueOnce({
          taskId: 'task-1',
          status: 'streamable',
          expectedSize: 10,
          downloadUrl: '/api/s/token/download/f1?taskTicket=ok',
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
        });
      const store = useDownloadsStore();
      const batch = await store.requestBatch(
        [{ fileId: 'f1', fileName: 'a.bin' }],
        { kind: 'share', token: 'token' },
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(store.batches[0].pausedReason).toBe('credential');
      store.resumeBatch(batch!.id);
      await vi.advanceTimersByTimeAsync(0);
      expect(activateDownloadTask).toHaveBeenCalledTimes(2);
      store.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('取消完成后忽略先前在途轮询的旧结果', async () => {
    vi.useFakeTimers();
    createDownloadTask.mockResolvedValueOnce(queuedView());
    let resolve!: (view: unknown) => void;
    fetchDownloadTask.mockReturnValue(new Promise(r => { resolve = r; }));
    cancelDownloadTask.mockResolvedValueOnce(queuedView({ status: 'cancelled' }));
    const store = useDownloadsStore();
    await store.requestDownload({ fileId: 'f1', fileName: 'a' });
    await vi.advanceTimersByTimeAsync(1000);
    await store.cancel('task-1');
    resolve(queuedView({ status: 'streamable' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(triggerBrowserDownload).not.toHaveBeenCalled();
    expect(store.jobs).toHaveLength(0);
    store.stopAll();
  });

});
