import { EventEmitter } from 'events';
import { promises as fsp } from 'fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import * as path from 'path';
import { PassThrough, Readable } from 'stream';
import { FileCacheService } from './file-cache.service';
import type { CacheDiskManager } from './cache-disk-manager';

async function readStream(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function makeCacheTestDir(prefix: string): Promise<string> {
  const cwd = await mkdtemp(path.join(tmpdir(), prefix));
  await mkdir(path.join(cwd, 'tmp', 'Cache'), { recursive: true });
  return cwd;
}

/**
 * Windows 上删除临时目录时，若残留打开句柄（spool 流 / 构建会话）未释放，
 * rm 会抛 EBUSY/EPERM。做有限次退避重试消除测试间的时序抖动。
 */
async function rmDirSafe(dir: string, retries = 5): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (err: any) {
      if (i >= retries || (err?.code !== 'EBUSY' && err?.code !== 'EPERM')) throw err;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
}

/** 等待服务实例的 spool/build 会话全部收尾（避免残留会话污染下一测试的串行化占位） */
async function waitSessionsSettled(svc: any): Promise<void> {
  const sessions = [
    ...(svc.spoolSessions?.values?.() ?? []),
    ...(svc.buildSessions?.values?.() ?? []),
    ...(svc.passthroughSessions?.values?.() ?? []),
  ];
  await Promise.allSettled(sessions.map((s: any) => s?.completion?.catch?.(() => {})));
}

describe('FileCacheService realtime build session', () => {
  let cwd: string;
  let service: FileCacheService;
  const fileId = '11111111-1111-4111-8111-111111111111';

  beforeEach(async () => {
    cwd = await makeCacheTestDir('file-cache-test-');
    jest.spyOn(process, 'cwd').mockReturnValue(cwd);
    service = new FileCacheService({ get: jest.fn((_key: string, fallback: string) => fallback) } as any);
    await new Promise(resolve => setTimeout(resolve, 10));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await waitSessionsSettled(service);
    await rmDirSafe(cwd);
  });

  it('streams cold bytes immediately and atomically publishes the cache', async () => {
    const upstream = new PassThrough();
    const fetchFn = jest.fn(async () => ({ stream: upstream, info: { file_size: 6 } }));
    const resultPromise = service.getOrCacheStream(fileId, 6, fetchFn);

    upstream.write(Buffer.from('abc'));
    const { stream } = await resultPromise;
    const contentPromise = readStream(stream);
    upstream.end(Buffer.from('def'));

    await expect(contentPromise).resolves.toEqual(Buffer.from('abcdef'));
    // rename 发布是异步的（Windows 下文件句柄释放存在时序），轮询等待正式缓存出现
    const cachePath = path.join(cwd, 'tmp', 'Cache', fileId);
    const deadline = Date.now() + 2000;
    for (;;) {
      try {
        const data = await readFile(cachePath);
        expect(data).toEqual(Buffer.from('abcdef'));
        break;
      } catch {
        if (Date.now() > deadline) throw new Error(`缓存文件未在 2s 内发布: ${cachePath}`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
  });

  it('shares one upstream build across concurrent consumers', async () => {
    const upstream = new PassThrough();
    const fetchFn = jest.fn(async () => ({ stream: upstream, info: { file_size: 4 } }));
    const first = service.getOrCacheStream(fileId, 4, fetchFn);
    const second = service.getOrCacheStream(fileId, 4, fetchFn);

    upstream.end(Buffer.from('data'));
    const [a, b] = await Promise.all([first, second]);
    await expect(Promise.all([readStream(a.stream), readStream(b.stream)])).resolves.toEqual([
      Buffer.from('data'),
      Buffer.from('data'),
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('M-01 回归：getCachedPath 必须校验 expectedSize，长度不符即判未命中并清理', async () => {
    const upstream = new PassThrough();
    const resultPromise = service.getOrCacheStream(fileId, 6, async () => ({
      stream: upstream,
      info: { file_size: 6 },
    }));
    upstream.end(Buffer.from('abcdef'));
    const { stream } = await resultPromise;
    await readStream(stream);

    const cachePath = path.join(cwd, 'tmp', 'Cache', fileId);
    const deadline = Date.now() + 2000;
    for (;;) {
      try {
        await readFile(cachePath);
        break;
      } catch {
        if (Date.now() > deadline) throw new Error(`缓存文件未在 2s 内发布: ${cachePath}`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }

    expect(await service.getCachedPath(fileId, 6)).toBe(cachePath);
    // 覆盖上传竞态 / 外部截断会让缓存长度与文件记录不符；Range 命中后
    // 会返回短于 Content-Length 的 206 正文（下载/播放损坏）。全量路径一直有该校验。
    expect(await service.getCachedPath(fileId, 999)).toBeNull();
  });

  it('C-10：同步变体与异步变体判定一致（大小不符 / TTL 过期 / 未命中）', async () => {
    const cachePath = path.join(cwd, 'tmp', 'Cache', fileId);
    await writeFile(cachePath, Buffer.from('abcdef'));
    expect(service.getCachedPathSync(fileId, 999)).toBeNull();
    expect(await service.getCachedPath(fileId, 999)).toBeNull();

    // 大小不符会清理缓存，两个变体此后都应判未命中
    expect(service.getCachedPathSync(fileId, 6)).toBeNull();
    expect(await service.getCachedPath(fileId, 6)).toBeNull();
  });

  it('M-01 回归：预热期间发生 invalidate 时不得发布旧内容（覆盖上传 v1 预热 × v2 失效）', async () => {
    const sourceDir = path.join(cwd, 'src');
    await mkdir(sourceDir, { recursive: true });
    const sourcePath = path.join(sourceDir, 'old.bin');
    await writeFile(sourcePath, Buffer.from('abcdef'));
    const cachePath = path.join(cwd, 'tmp', 'Cache', fileId);

    // 正向对照：证明本 harness 下预热确实会发布缓存（否则下面的断言是假阳性）
    await service.cacheFileFromPath(fileId, sourcePath, 6, 1);
    expect(await service.getCachedPath(fileId, 6)).toBe(cachePath);

    // 拷贝期间触发失效：epoch 递增是 invalidate 的第一步，必然早于预热的 rename
    const warmup = service.cacheFileFromPath(fileId, sourcePath, 6, 1);
    await service.invalidate(fileId);
    await warmup;

    // 旧内容不得落盘成为正式缓存，否则 Range 会命中 v1 字节
    expect(await service.getCachedPath(fileId, 6)).toBeNull();
  });

  it('回滚等待已经开始的预热 rename，随后清除正式缓存', async () => {
    const sourcePath = path.join(cwd, 'replacement.bin');
    await writeFile(sourcePath, 'new');
    const diskManager = (service as unknown as { diskManager: CacheDiskManager }).diskManager;
    const unlinkCache = jest.spyOn(diskManager, 'unlinkAllCacheFiles');
    const rename = fsp.rename;
    let markRenameStarted!: () => void;
    const renameStarted = new Promise<void>(resolve => { markRenameStarted = resolve; });
    let finishRename!: () => void;
    const renameAllowed = new Promise<void>(resolve => { finishRename = resolve; });
    jest.spyOn(fsp, 'rename').mockImplementationOnce(async (source, target) => {
      markRenameStarted();
      await renameAllowed;
      await rename(source, target);
    });

    const warmup = service.cacheFileFromPath(fileId, sourcePath, 3, 2);
    await renameStarted;
    const invalidation = service.invalidate(fileId, { rolledBackUploadVersion: 2 });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(unlinkCache).not.toHaveBeenCalled();
    } finally {
      finishRename();
      await Promise.all([warmup, invalidation]);
    }

    expect(await service.getCachedPath(fileId, 3)).toBeNull();
    await service.cacheFileFromPath(fileId, sourcePath, 3, 2);
    expect(await service.getCachedPath(fileId, 3)).toBeNull();
    await service.cacheFileFromPath(fileId, sourcePath, 3, 3);
    expect(await service.getCachedPath(fileId, 3)).not.toBeNull();
  });

  it('回滚后不能加入仍在等待上游的已中止构建', async () => {
    let markAborted!: () => void;
    const aborted = new Promise<void>(resolve => { markAborted = resolve; });
    const abort = jest.fn(markAborted);
    service.buildSessions.set(fileId, {
      fileId,
      expectedSize: 3,
      contentVersion: 2,
      tmpPath: path.join(cwd, 'tmp', 'Cache', `${fileId}.tmp`),
      bytesWritten: 0,
      completed: false,
      events: new EventEmitter(),
      abort,
      completion: new Promise<void>(() => {}),
    });
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      const invalidation = service.invalidate(fileId, { rolledBackUploadVersion: 2 });
      await aborted;
      await jest.advanceTimersByTimeAsync(5000);
      await invalidation;

      expect(abort).toHaveBeenCalledTimes(1);
      expect(service.buildSessions.has(fileId)).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('removes a partial cache when the upstream fails', async () => {
    const upstream = new PassThrough();
    const resultPromise = service.getOrCacheStream(fileId, 6, async () => ({
      stream: upstream,
      info: { file_size: 6 },
    }));
    upstream.write(Buffer.from('abc'));
    const { stream } = await resultPromise;
    const contentPromise = readStream(stream);
    upstream.destroy(new Error('upstream failed'));

    await expect(contentPromise).rejects.toThrow('upstream failed');
    await new Promise(resolve => setImmediate(resolve));
    expect(await service.getCachedPath(fileId)).toBeNull();
  });

  it('aborts a half-open upstream after the idle deadline', async () => {
    (service as any).buildIdleTimeoutMs = 20;
    (service as any).buildTotalTimeoutMs = 1000;
    const upstream = new PassThrough();
    const resultPromise = service.getOrCacheStream(fileId, 6, async () => ({
      stream: upstream,
      info: { file_size: 6 },
    }));

    upstream.write(Buffer.from('abc'));
    const { stream } = await resultPromise;
    await expect(readStream(stream)).rejects.toThrow('缓存构建空闲超时');
    const session = (service as any).buildSessions.get(fileId);
    await session?.completion.catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    expect(upstream.destroyed).toBe(true);
    expect(await service.getCachedPath(fileId)).toBeNull();
    expect((service as any).buildSessions.size).toBe(0);
  });

  it('总时限 0 = 禁用：有持续进度的慢速长传输不会被误杀', async () => {
    // 旧实现用固定 30 分钟总时限判断卡死且不随进度刷新，4GiB 慢速传输必然被误杀。
    // 这里把空闲阈值压到 60ms，验证只要持续有进度就永不中断。
    (service as any).buildFirstByteTimeoutMs = 0;
    (service as any).buildIdleTimeoutMs = 300;
    (service as any).buildTotalTimeoutMs = 0;

    const upstream = new PassThrough();
    const resultPromise = service.getOrCacheStream(fileId, 6, async () => ({
      stream: upstream,
      info: { file_size: 6 },
    }));
    // 首块先到达，避免阻塞在「等待会话可读」阶段
    upstream.write(Buffer.from('a'));
    const { stream } = await resultPromise;
    const readPromise = readStream(stream);

    // 总耗时约 300ms，但每 60ms 都有数据到达（远小于空闲阈值）
    for (const ch of ['b', 'c', 'd', 'e']) {
      await new Promise(resolve => setTimeout(resolve, 60));
      upstream.write(Buffer.from(ch));
    }
    await new Promise(resolve => setTimeout(resolve, 60));
    upstream.end(Buffer.from('f'));

    await expect(readPromise).resolves.toEqual(Buffer.from('abcdef'));
  });

  it('首字节超时独立生效：上游迟迟不返回首块时按首字节超时失败', async () => {
    (service as any).buildFirstByteTimeoutMs = 150;
    (service as any).buildIdleTimeoutMs = 5000;
    (service as any).buildTotalTimeoutMs = 0;

    // 首块永不到达：会话在等待上游阶段即被首字节超时中止并释放资源
    const resultPromise = service.getOrCacheStream(fileId, 6, () => new Promise(() => {}));
    await expect(resultPromise).rejects.toThrow('首字节超时');

    // 等待会话收尾（finally 中归还磁盘预约与上游租约）
    await waitSessionsSettled(service);
    await new Promise(resolve => setImmediate(resolve));
    expect(await service.getCachedPath(fileId)).toBeNull();
    // 中止分支必须幂等归零上游租约，否则后续下载会被永久限流
    expect((service as any).activeUpstreams).toBe(0);
  });

  it('总时限默认禁用，且显式配置 0 也保持禁用（历史实现只接受正数）', () => {
    const previous = process.env.FILE_CACHE_BUILD_TOTAL_TIMEOUT_MS;
    const build = (): FileCacheService =>
      new FileCacheService({ get: jest.fn((_key: string, fallback: string) => fallback) } as any);
    try {
      delete process.env.FILE_CACHE_BUILD_TOTAL_TIMEOUT_MS;
      const byDefault = build();
      expect((byDefault as any).buildTotalTimeoutMs).toBe(0);
      expect((byDefault as any).buildFirstByteTimeoutMs)
        .toBeGreaterThan((byDefault as any).buildIdleTimeoutMs);

      process.env.FILE_CACHE_BUILD_TOTAL_TIMEOUT_MS = '0';
      expect((build() as any).buildTotalTimeoutMs).toBe(0);

      process.env.FILE_CACHE_BUILD_TOTAL_TIMEOUT_MS = '123000';
      expect((build() as any).buildTotalTimeoutMs).toBe(123000);
    } finally {
      if (previous === undefined) delete process.env.FILE_CACHE_BUILD_TOTAL_TIMEOUT_MS;
      else process.env.FILE_CACHE_BUILD_TOTAL_TIMEOUT_MS = previous;
    }
  });

  it('上游预算为 1 时冷缓存构建仍能开始（权重与连接计数不可混用）', async () => {
    // 回归：canStartUpstream 曾用「活跃连接数 < 权重预算」判断，导致 leader 拿到租约后
    // 仍被自己占用的名额误拒（预算=1 时每个冷回源都 503）。
    (service as any).maxConcurrentUpstreams = 1;
    const upstream = new PassThrough();
    const fetchFn = jest.fn(async () => ({ stream: upstream, info: { file_size: 6 } }));

    const resultPromise = service.getOrCacheStream(fileId, 6, fetchFn);
    upstream.write(Buffer.from('a'));
    const { stream } = await resultPromise;

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect((service as any).activeUpstreams).toBe(1);
    upstream.end(Buffer.from('bcdef'));
    await expect(readStream(stream)).resolves.toEqual(Buffer.from('abcdef'));
  });

  it('准入前占位：同文件并发冷下载只建立一个会话、只回源一次', async () => {
    const upstream = new PassThrough();
    const fetchFn = jest.fn(async () => ({ stream: upstream, info: { file_size: 6 } }));

    const pending = [
      service.getOrCacheStream(fileId, 6, fetchFn),
      service.getOrCacheStream(fileId, 6, fetchFn),
      service.getOrCacheStream(fileId, 6, fetchFn),
    ];
    // 首个 leader 拿到首块后才返回，其余在会话锁内复查后合流为 follower
    upstream.write(Buffer.from('a'));
    const results = await Promise.all(pending);

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect((service as any).buildSessions.size).toBe(1);
    expect((service as any).activeUpstreams).toBe(1);
    // 三个消费者都从同一份临时文件独立读取
    expect(results.every(result => result.fromCache === false)).toBe(true);

    upstream.end(Buffer.from('bcdef'));
    const contents = await Promise.all(results.map(result => readStream(result.stream)));
    for (const content of contents) expect(content).toEqual(Buffer.from('abcdef'));
  });

  it('未知大小直通的每文件互斥：并发串行化，等待超时返回 null', async () => {
    const coordinator = (service as any).sessionCoordinator;
    const first = await coordinator.acquireDirectLock('file:direct', 1000);
    expect(typeof first).toBe('function');

    // 已被占用：有限等待后返回 null（调用方据此返回结构化 503 + Retry-After）
    await expect(coordinator.acquireDirectLock('file:direct', 50)).resolves.toBeNull();

    first();
    const second = await coordinator.acquireDirectLock('file:direct', 50);
    expect(typeof second).toBe('function');
    second();
  });

  it('未知大小直通：第一条上游流结束后才建立第二条连接', async () => {
    const first = new PassThrough();
    const fetchFn = jest.fn(async () => ({ stream: first, info: { file_size: 0 } }));
    const streamA = await service.getDirectOnlyStream(fileId, fetchFn);
    const pendingB = service.getDirectOnlyStream(fileId, fetchFn);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    streamA.destroy();
    const streamB = await pendingB;
    expect(fetchFn).toHaveBeenCalledTimes(2);
    streamB.destroy();
  });

  it('actively aborts a build before invalidating its files', async () => {
    const upstream = new PassThrough();
    const resultPromise = service.getOrCacheStream(fileId, 6, async () => ({
      stream: upstream,
      info: { file_size: 6 },
    }));
    upstream.write(Buffer.from('abc'));
    const { stream } = await resultPromise;
    const contentPromise = readStream(stream);
    const contentExpectation = expect(contentPromise).rejects.toThrow('缓存构建已失效');

    await service.invalidate(fileId);
    await contentExpectation;
    const deadline = Date.now() + 200;
    while (!upstream.destroyed && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(upstream.destroyed).toBe(true);
    expect((service as any).buildSessions.size).toBe(0);
  });

  it('invalidate cancels a spool leader waiting for disk admission before deleting temporary files', async () => {
    (service as any).noCacheMode = true;
    let enteredResolve!: () => void;
    let aborted = false;
    const entered = new Promise<void>(resolve => { enteredResolve = resolve; });
    const reserveSpy = jest.spyOn(service.resources, 'reserve').mockImplementation((options: any) => {
      enteredResolve();
      return new Promise((_, reject) => {
        const fail = () => {
          aborted = true;
          reject(new Error('admission cancelled'));
        };
        if (options.signal?.aborted) fail();
        else options.signal?.addEventListener('abort', fail, { once: true });
      }) as never;
    });
    const fetchFn = jest.fn(async () => ({ stream: new PassThrough(), info: { file_size: 4 } }));
    const pending = service.getOrCacheStream(fileId, 4, fetchFn);
    const pendingExpectation = expect(pending).rejects.toThrow('admission cancelled');
    await entered;

    await service.invalidate(fileId);
    await pendingExpectation;

    expect(aborted).toBe(true);
    expect(fetchFn).not.toHaveBeenCalled();
    expect((service as any).sessionCoordinator.pendingAdmissions.size).toBe(0);
    expect(await readdir(path.join(cwd, 'tmp', 'Cache')).catch(() => [])).toEqual([]);
    reserveSpy.mockRestore();
  });
});

describe('FileCacheService no-cache mode', () => {
  let cwd: string;
  let service: FileCacheService;
  const fileId = '22222222-2222-4222-8222-222222222222';

  const createNoCacheService = () =>
    new FileCacheService({
      get: jest.fn((key: string, fallback: string) =>
        key === 'FILE_CACHE_NO_CACHE_MODE' ? 'true' : fallback,
      ),
    } as any);

  const nextTick = () => new Promise(resolve => setImmediate(resolve));
  const listCacheDir = () => readdir(path.join(cwd, 'tmp', 'Cache')).catch(() => [] as string[]);
  /** 轮询等待目录收敛到期望状态（spool 异步清理，避免时序抖动） */
  const waitForDir = async (expectEmpty: boolean, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const files = await listCacheDir();
      const ok = expectEmpty ? files.length === 0 : files.length > 0;
      if (ok) return;
      if (Date.now() > deadline) throw new Error(`缓存目录未在 ${timeoutMs}ms 内收敛: ${JSON.stringify(await listCacheDir())}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };

  beforeEach(async () => {
    cwd = await makeCacheTestDir('file-cache-nocache-test-');
    jest.spyOn(process, 'cwd').mockReturnValue(cwd);
    service = createNoCacheService();
    // 测试缩短宽限期；生产默认值固定为 120 秒。
    (service as any).sessionCoordinator.spoolConsumerGracePeriodMs = 20;
    // 等待构造期 reloadConfig 生效（与现有 harness 一致）
    await new Promise(resolve => setTimeout(resolve, 10));
  });

  afterEach(async () => {
    // 测试可能使用 fake timers；先恢复真实定时器，确保收尾清理不会被挂起。
    jest.useRealTimers();
    // 测试结束时主动清理宽限中的 spool，避免等待 120 秒并污染下一用例。
    for (const session of [...(service.spoolSessions?.values?.() ?? [])]) {
      await (service as any).sessionCoordinator.teardownSpoolSession(session);
    }
    jest.restoreAllMocks();
    // 等待本测试的 spool/build 会话收尾（含被中止的失败会话），避免残留会话
    // 污染下一测试（G4-02 per-fileId 串行化占位）或在 rm 时触发 Windows EBUSY。
    await waitSessionsSettled(service);
    await rmDirSafe(cwd);
  });

  it('passthrough returns full bytes with fetchFn called once and fromCache === false', async () => {
    const upstream = new PassThrough();
    const fetchFn = jest.fn(async () => ({ stream: upstream, info: { file_size: 6 } }));
    const resultPromise = service.getOrCacheStream(fileId, 6, fetchFn);

    upstream.write(Buffer.from('abc'));
    const { stream, fromCache } = await resultPromise;
    expect(fromCache).toBe(false);
    const contentPromise = readStream(stream);
    upstream.end(Buffer.from('def'));

    await expect(contentPromise).resolves.toEqual(Buffer.from('abcdef'));
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('no-cache 首段在上游结束前立即实时转发', async () => {
    const upstream = new PassThrough();
    const fetchFn = jest.fn(async () => ({ stream: upstream, info: { file_size: 6 } }));
    const { stream } = await service.getOrCacheStream(fileId, 6, fetchFn);
    const firstChunk = new Promise<Buffer>((resolve, reject) => {
      stream.once('data', chunk => resolve(Buffer.from(chunk)));
      stream.once('error', reject);
    });

    upstream.write(Buffer.from('abc'));
    await expect(Promise.race([
      firstChunk,
      new Promise<Buffer>((_, reject) => setTimeout(() => reject(new Error('首段实时转发超时')), 500)),
    ])).resolves.toEqual(Buffer.from('abc'));
    expect(upstream.readableEnded).toBe(false);

    stream.destroy();
    upstream.end(Buffer.from('def'));
  });

  it('no-cache tee: 并发消费者共享一个上游连接（fetchFn 只调用一次）', async () => {
    const upstream = new PassThrough();
    const fetchFn = jest.fn(async () => ({ stream: upstream, info: { file_size: 6 } }));
    const first = service.getOrCacheStream(fileId, 6, fetchFn);
    const second = service.getOrCacheStream(fileId, 6, fetchFn);

    upstream.write(Buffer.from('abc'));
    const [a, b] = await Promise.all([first, second]);
    const aRead = readStream(a.stream);
    const bRead = readStream(b.stream);
    upstream.end(Buffer.from('def'));

    await expect(aRead).resolves.toEqual(Buffer.from('abcdef'));
    await expect(bRead).resolves.toEqual(Buffer.from('abcdef'));
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('同文件并发 spool leader 选举在受限上游槽位下先合流，不让 follower 排队等待资源', async () => {
    service.maxConcurrentUpstreams = 1;
    const resources = service.resources;
    const acquireUpstreamSlot = resources.acquireUpstreamSlot.bind(resources);
    let enteredResolve!: () => void;
    let releaseResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    const gate = new Promise<void>((resolve) => { releaseResolve = resolve; });
    let firstAcquire = true;
    jest.spyOn(resources, 'acquireUpstreamSlot').mockImplementation(async (options) => {
      if (firstAcquire) {
        firstAcquire = false;
        enteredResolve();
        await gate;
      }
      return acquireUpstreamSlot(options);
    });

    const upstream = new PassThrough();
    const fetchFn = jest.fn(async () => ({ stream: upstream, info: { file_size: 6 } }));
    const firstPromise = service.getOrCacheStream(fileId, 6, fetchFn);
    await entered;
    const secondPromise = service.getOrCacheStream(fileId, 6, fetchFn);
    releaseResolve();

    const first = await firstPromise;
    const second = await Promise.race([
      secondPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('follower 等待了 leader 的上游租约')), 250)),
    ]);
    for (let i = 0; i < 400 && fetchFn.mock.calls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect((service as any).activeUpstreams).toBe(1);

    const firstRead = readStream(first.stream);
    const secondRead = readStream(second.stream);
    upstream.end(Buffer.from('abcdef'));
    await expect(Promise.all([firstRead, secondRead])).resolves.toEqual([
      Buffer.from('abcdef'),
      Buffer.from('abcdef'),
    ]);
  });

  it('propagates a spool upstream failure without an unhandled output error', async () => {
    const upstream = new PassThrough();
    const { stream } = await service.getOrCacheStream(fileId, 6, async () => ({
      stream: upstream,
      info: { file_size: 6 },
    }));
    const contentPromise = readStream(stream);
    upstream.write(Buffer.from('abc'));
    upstream.once('error', () => {});
    upstream.destroy(new Error('spool upstream failed'));

    await expect(contentPromise).rejects.toThrow('spool upstream failed');
    const session = (service as any).spoolSessions.get(fileId);
    await session?.completion?.catch(() => {});
    await waitForDir(true);
  });

  it('spool mode: 不发布正式缓存、不建 build 会话、不触发 LRU/容量计算', async () => {
    const evictSpy = jest.spyOn(service as any, 'evictLRU');
    const sizeSpy = jest.spyOn(service as any, 'getTotalCacheSize');

    const upstream = new PassThrough();
    const { stream } = await service.getOrCacheStream(fileId, 4, async () => ({
      stream: upstream,
      info: { file_size: 4 },
    }));
    const contentPromise = readStream(stream);
    upstream.end(Buffer.from('data'));
    await expect(contentPromise).resolves.toEqual(Buffer.from('data'));

    await nextTick();
    // C-04 修复：spool 允许有界临时文件，但绝不发布正式缓存、不触发 LRU/容量计算；
    // 消费完成后 spool 异步清理，目录最终收敛为空。
    await waitForDir(true);
    expect((service as any).buildSessions.size).toBe(0);
    expect((service as any).spoolSessions.size).toBe(0);
    expect(await service.getCachedPath(fileId)).toBeNull();
    expect(evictSpy).not.toHaveBeenCalled();
    expect(sizeSpy).not.toHaveBeenCalled();
  });

  it('aborts a half-way default-mode session and streams fresh bytes independently', async () => {
    const defaultService = new FileCacheService({
      get: jest.fn((_key: string, fallback: string) => fallback),
    } as any);
    await new Promise(resolve => setTimeout(resolve, 10));

    // 默认模式起半程会话，写入部分字节
    const oldUpstream = new PassThrough();
    const oldResult = await (async () => {
      const p = defaultService.getOrCacheStream(fileId, 6, async () => ({
        stream: oldUpstream,
        info: { file_size: 6 },
      }));
      oldUpstream.write(Buffer.from('abc'));
      return p;
    })();
    const followerPromise = readStream(oldResult.stream);
    // 提前挂载断言：旧会话中止时 follower 会 reject，避免被判定为 unhandled rejection
    const followerExpectation = expect(followerPromise).rejects.toThrow('无缓存模式已启用，缓存构建已中止');

    // 翻转无缓存模式后再请求：旧会话被中止，新请求直通新上游
    (defaultService as any).noCacheMode = true;
    const newUpstream = new PassThrough();
    const fetchFn = jest.fn(async () => ({ stream: newUpstream, info: { file_size: 6 } }));
    const newPromise = defaultService.getOrCacheStream(fileId, 6, fetchFn);
    newUpstream.write(Buffer.from('xyz'));
    const { stream: direct, fromCache } = await newPromise;
    expect(fromCache).toBe(false);
    const directPromise = readStream(direct);
    newUpstream.end(Buffer.from('uvw'));

    await expect(directPromise).resolves.toEqual(Buffer.from('xyzuvw'));
    await followerExpectation;
    expect(oldUpstream.destroyed).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    await nextTick();
    expect((defaultService as any).buildSessions.size).toBe(0);
    for (const session of [...(defaultService.spoolSessions?.values?.() ?? [])]) {
      await (defaultService as any).sessionCoordinator.teardownSpoolSession(session);
    }
    await waitForDir(true);
  });

  it('flips to no-cache on config.changed and config.batch-changed without aborting active builds', async () => {
    // config.changed：可变配置源模拟管理后台写入
    let noCacheConfig = 'false';
    const svc = new FileCacheService({
      get: jest.fn((key: string, fallback: string) =>
        key === 'FILE_CACHE_NO_CACHE_MODE' ? noCacheConfig : fallback,
      ),
    } as any);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(svc.isNoCacheMode()).toBe(false);

    const upstream = new PassThrough();
    const resultPromise = svc.getOrCacheStream(fileId, 6, async () => ({
      stream: upstream,
      info: { file_size: 6 },
    }));
    upstream.write(Buffer.from('abc'));
    const { stream } = await resultPromise;
    const contentPromise = readStream(stream);
    const session = (svc as any).buildSessions.get(fileId);

    noCacheConfig = 'true';
    await svc.onConfigChanged({ key: 'FILE_CACHE_NO_CACHE_MODE', value: 'true' });
    expect(svc.isNoCacheMode()).toBe(true);
    // 热切换只影响新请求：在途构建与其他客户端不能被同时中断。
    expect(upstream.destroyed).toBe(false);
    expect((svc as any).buildSessions.has(fileId)).toBe(true);
    upstream.write(Buffer.from('def'));
    upstream.end();
    expect(Buffer.from(await contentPromise).toString()).toBe('abcdef');
    await session?.completion.catch(() => {});
    await nextTick();
    expect((svc as any).buildSessions.size).toBe(0);

    // config.batch-changed：数组 payload 中任一键属于缓存配置即触发 reload
    let batchNoCacheConfig = 'false';
    const svc2 = new FileCacheService({
      get: jest.fn((key: string, fallback: string) =>
        key === 'FILE_CACHE_NO_CACHE_MODE' ? batchNoCacheConfig : fallback,
      ),
    } as any);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(svc2.isNoCacheMode()).toBe(false);

    batchNoCacheConfig = 'true';
    await svc2.onBatchConfigChanged([
      { key: 'other_key', value: '1' },
      { key: 'FILE_CACHE_NO_CACHE_MODE', value: 'true' },
    ]);
    expect(svc2.isNoCacheMode()).toBe(true);
  });

  it('客户端立即断开时在宽限期内保留 spool 上游', async () => {
    const upstream = new PassThrough();
    const { stream } = await service.getOrCacheStream(fileId, 6, async () => ({
      stream: upstream,
      info: { file_size: 6 },
    }));
    stream.destroy();
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(upstream.destroyed).toBe(false);
    expect((service as any).spoolSessions.has(fileId)).toBe(true);
  });

  it('C-04：迟到消费者从 offset 0 逐字节重放，不缺失已前进前缀', async () => {
    const upstream = new PassThrough();
    const fetchFn = jest.fn(async () => ({ stream: upstream, info: { file_size: 6 } }));

    // 首个消费者先加入，上游写入前缀后创建迟到消费者
    const firstPromise = service.getOrCacheStream(fileId, 6, fetchFn);
    upstream.write(Buffer.from('abc'));
    const first = await firstPromise;
    const firstRead = readStream(first.stream);

    const secondPromise = service.getOrCacheStream(fileId, 6, fetchFn);
    const second = await secondPromise;
    const secondRead = readStream(second.stream);

    upstream.end(Buffer.from('def'));

    await expect(firstRead).resolves.toEqual(Buffer.from('abcdef'));
    await expect(secondRead).resolves.toEqual(Buffer.from('abcdef'));
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('C-04：spool Range follower 返回指定区间，并在宽限期内重连复用会话', async () => {
    (service as any).sessionCoordinator.spoolConsumerGracePeriodMs = 40;
    const upstream = new PassThrough();
    const fetchFn = jest.fn(async () => ({ stream: upstream, info: { file_size: 6 } }));
    const first = await service.getOrCacheRangeStream(fileId, 6, 1, 3, fetchFn);
    expect(first).not.toBeNull();
    upstream.write(Buffer.from('abcdef'));
    await expect(readStream(first!)).resolves.toEqual(Buffer.from('bcd'));

    const second = await service.getOrCacheRangeStream(fileId, 6, 4, 5, fetchFn);
    expect(second).not.toBeNull();
    await expect(readStream(second!)).resolves.toEqual(Buffer.from('ef'));
    expect(fetchFn).toHaveBeenCalledTimes(1);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect((service as any).spoolSessions.size).toBe(0);
    expect(await listCacheDir()).toEqual([]);
  });

  it('C-04：spool 完成后磁盘上不残留正式缓存（不发布），宽限期后清理 spool', async () => {
    (service as any).sessionCoordinator.spoolConsumerGracePeriodMs = 20;
    const upstream = new PassThrough();
    const { stream } = await service.getOrCacheStream(fileId, 4, async () => ({
      stream: upstream,
      info: { file_size: 4 },
    }));
    const contentPromise = readStream(stream);
    upstream.end(Buffer.from('data'));
    await expect(contentPromise).resolves.toEqual(Buffer.from('data'));

    // 消费者关闭后 teardown 异步清理 spool（Windows 文件句柄释放有调度抖动）
    const deadline = Date.now() + 1_000;
    while ((await listCacheDir()).length > 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(await listCacheDir()).toEqual([]);
    expect(await service.getCachedPath(fileId)).toBeNull();
  });

  it('spool 最后一个消费者断开后 119 秒不清理、120 秒无人时清理', async () => {
    jest.useFakeTimers();
    (service as any).sessionCoordinator.spoolConsumerGracePeriodMs = 120_000;
    const upstream = new PassThrough();
    const { stream } = await service.getOrCacheStream(fileId, 4, async () => ({
      stream: upstream,
      info: { file_size: 4 },
    }));
    const contentPromise = readStream(stream);
    upstream.end(Buffer.from('data'));
    await expect(contentPromise).resolves.toEqual(Buffer.from('data'));
    const session = (service as any).spoolSessions.get(fileId);
    expect(session.consumerCount).toBe(0);

    jest.advanceTimersByTime(119_000);
    await Promise.resolve();
    expect((service as any).spoolSessions.get(fileId)).toBe(session);

    jest.advanceTimersByTime(1_000);
    await jest.runAllTimersAsync();
    await session.completion;
    expect((service as any).spoolSessions.has(fileId)).toBe(false);
    jest.useRealTimers();
    await waitForDir(true);
  });

  it('重连取消旧 timer，并在再次断开时从零重置宽限 timer', async () => {
    (service as any).sessionCoordinator.spoolConsumerGracePeriodMs = 120_000;
    const upstream = new PassThrough();
    const fetchFn = jest.fn(async () => ({ stream: upstream, info: { file_size: 6 } }));
    const first = await service.getOrCacheRangeStream(fileId, 6, 0, 1, fetchFn);
    upstream.end(Buffer.from('abcdef'));
    await expect(readStream(first!)).resolves.toEqual(Buffer.from('ab'));
    const session = (service as any).spoolSessions.get(fileId);
    clearTimeout(session.teardownTimer);
    session.teardownTimer = undefined;

    jest.useFakeTimers();
    const coordinator = (service as any).sessionCoordinator;
    const disconnected = coordinator.createSpoolFollowerStream(session, 0, 1);
    disconnected.emit('close');
    const oldTimer = session.teardownTimer;
    expect(oldTimer).toBeDefined();
    jest.advanceTimersByTime(60_000);

    const reconnected = coordinator.createSpoolFollowerStream(session, 2, 3);
    expect(session.teardownTimer).toBeUndefined();
    expect((service as any).spoolSessions.get(fileId)).toBe(session);
    reconnected.emit('close');
    expect(session.teardownTimer).toBeDefined();
    expect(session.teardownTimer).not.toBe(oldTimer);

    // 重连取消旧 timer；再次断开后从零开始计时。
    jest.advanceTimersByTime(119_999);
    expect((service as any).spoolSessions.get(fileId)).toBe(session);
    jest.advanceTimersByTime(1);
    await jest.runAllTimersAsync();
    expect((service as any).spoolSessions.has(fileId)).toBe(false);
  });

  it('重复 close 不会重复减少消费者计数', async () => {
    (service as any).sessionCoordinator.spoolConsumerGracePeriodMs = 120_000;
    const upstream = new PassThrough();
    const { stream } = await service.getOrCacheStream(fileId, 4, async () => ({
      stream: upstream,
      info: { file_size: 4 },
    }));
    const session = (service as any).spoolSessions.get(fileId);
    upstream.end(Buffer.from('data'));
    await expect(readStream(stream)).resolves.toEqual(Buffer.from('data'));
    stream.emit('close');
    stream.emit('close');
    expect(session.consumerCount).toBe(0);
  });

  it('上游完成后宽限期内仍可按 Range 读取同一 spool', async () => {
    (service as any).sessionCoordinator.spoolConsumerGracePeriodMs = 120_000;
    const upstream = new PassThrough();
    const fetchFn = jest.fn(async () => ({ stream: upstream, info: { file_size: 6 } }));
    const first = await service.getOrCacheStream(fileId, 6, fetchFn);
    upstream.end(Buffer.from('abcdef'));
    await expect(readStream(first.stream)).resolves.toEqual(Buffer.from('abcdef'));

    const range = await service.getOrCacheRangeStream(fileId, 6, 2, 4, fetchFn);
    await expect(readStream(range!)).resolves.toEqual(Buffer.from('cde'));
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect((service as any).spoolSessions.has(fileId)).toBe(true);
  });

  it('shutdown 立即清理宽限期中的 spool 会话和文件', async () => {
    (service as any).sessionCoordinator.spoolConsumerGracePeriodMs = 120_000;
    const upstream = new PassThrough();
    const { stream } = await service.getOrCacheStream(fileId, 4, async () => ({
      stream: upstream,
      info: { file_size: 4 },
    }));
    upstream.end(Buffer.from('data'));
    await expect(readStream(stream)).resolves.toEqual(Buffer.from('data'));
    expect((service as any).spoolSessions.has(fileId)).toBe(true);

    await service.onApplicationShutdown();
    expect((service as any).spoolSessions.has(fileId)).toBe(false);
    expect(await listCacheDir()).toEqual([]);
  });

  it('H-06（下载排队修复后）：并发满额时排队等待名额，释放后继续；超时才回退 503', async () => {
    (service as any).maxConcurrentUpstreams = 1;
    (service as any).activeUpstreams = 1;

    // 1) 释放名额前请求排队：使用短超时的 waitForUpstreamSlot 模拟超时回退。
    //    getNoCacheStream → getSpooledStream 内部固定 60s 等待，这里直接校验
    //    "等待中不抛 503、等待后能拿到名额"的语义。
    const coordinator = (service as any).sessionCoordinator;
    const waiting = coordinator.waitForUpstreamSlot(300);
    // 名额仍被占用 → 释放后（activeUpstreams=0）等待应当 resolve(true)
    coordinator.activeUpstreams = 0;
    await expect(waiting).resolves.toBe(true);

    // 2) 全局无缓存关闭：等待返回 false，调用方回退 503 契约保持
    (service as any).shuttingDown = true;
    await expect(coordinator.waitForUpstreamSlot(100)).resolves.toBe(false);
    (service as any).shuttingDown = false;

    // 3) 名额空闲后正常创建会话（不再抛 503）
    const upstream = new PassThrough();
    const { stream } = await service.getNoCacheStream(fileId, 4, async () => ({
      stream: upstream,
      info: { file_size: 4 },
    }));
    upstream.end(Buffer.from('data'));
    await expect(readStream(stream)).resolves.toEqual(Buffer.from('data'));
  }, 10_000);

  it('H-09：onApplicationShutdown 中止构建会话并释放 spool', async () => {
    const upstream = new PassThrough();
    // 启动一个 build 会话（占用上游计数）
    const fetchFn = jest.fn(async () => ({ stream: upstream, info: { file_size: 6 } }));
    void service.getOrCacheStream(fileId, 6, fetchFn);
    await new Promise(resolve => setTimeout(resolve, 10));

    await service.onApplicationShutdown();
    // 关闭后拒绝新建（canStartUpstream=false）
    (service as any).activeUpstreams = 0;
    await expect(
      service.getOrCacheStream(fileId, 4, async () => ({
        stream: new PassThrough(),
        info: { file_size: 4 },
      })),
    ).rejects.toThrow(/繁忙|retry|稍后|重试/i);
  });

  it('skips cache warm-up: cacheFileFromPath resolves without creating any cache file', async () => {
    const sourcePath = path.join(cwd, 'source.bin');
    await writeFile(sourcePath, Buffer.from('hello'));

    await service.cacheFileFromPath(fileId, sourcePath, 5, 1);

    expect(await listCacheDir()).toEqual([]);
    expect(await service.getCachedPath(fileId)).toBeNull();
  });
});

describe('FileCacheService 磁盘预约、降级与 pin（下载配额）', () => {
  let cwd: string;
  let service: FileCacheService;
  const fileId = '33333333-3333-4333-8333-333333333333';
  const listCacheDir = () => readdir(path.join(cwd, 'tmp', 'Cache')).catch(() => [] as string[]);

  /** 模拟卷内可用空间结构性不足（低于安全余量） */
  const forceInsufficientDisk = () => {
    jest.spyOn(service.resources, 'probeFreeBytes').mockReturnValue(1024);
    service.resources.configure({ minFreeBytes: 10 * 1024 * 1024 * 1024 });
  };

  beforeEach(async () => {
    cwd = await makeCacheTestDir('file-cache-quota-test-');
    jest.spyOn(process, 'cwd').mockReturnValue(cwd);
    service = new FileCacheService({ get: jest.fn((_key: string, fallback: string) => fallback) } as any);
    await new Promise(resolve => setTimeout(resolve, 10));
  });

  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await service.onApplicationShutdown();
    await rmDirSafe(cwd);
  });

  it('正式缓存构建完成后预约与上游租约全额归还（不泄漏、不累积）', async () => {
    const upstream = new PassThrough();
    const resultPromise = service.getOrCacheStream(fileId, 4, async () => ({
      stream: upstream,
      info: { file_size: 4 },
    }));
    // waitForSessionReadable 需要首字节到达，先写入再等待
    upstream.write(Buffer.from('da'));
    const { stream } = await resultPromise;
    expect(service.resources.activeReservationCount).toBe(1);
    const contentPromise = readStream(stream);
    upstream.end(Buffer.from('ta'));
    await expect(contentPromise).resolves.toEqual(Buffer.from('data'));

    // 等待会话完整收尾（发布/清理 + finally 释放资源）
    await (service as any).buildSessions.get(fileId)?.completion?.catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    expect(service.resources.pendingReservedBytes).toBe(0);
    expect(service.resources.cacheReservedTotalBytes).toBe(0);
    expect(service.resources.activeReservationCount).toBe(0);
    expect(service.resources.activeUpstreamCount).toBe(0);
  });

  it('大量小 chunk 不会逐块唤醒 follower：progress 事件被节流', async () => {
    // 上游按 16 KiB 吐 80 块。历史实现每块 emit 一次（≈80 次）；
    // 节流后按 1 MiB 字节阈值合并，应在个位数到十几次量级。
    const CHUNK = 16 * 1024;
    const TOTAL_CHUNKS = 80;
    const upstream = new PassThrough();
    const sessionPromise = service.getOrCacheStream(fileId, CHUNK * TOTAL_CHUNKS, async () => ({
      stream: upstream,
      info: { file_size: CHUNK * TOTAL_CHUNKS },
    }));
    // 首字节到达前不会 resolve（完整下载需等首块），先写一块再等
    upstream.write(Buffer.alloc(CHUNK));
    const { stream } = await sessionPromise;
    const session: any = (service as any).buildSessions.get(fileId);
    let emissions = 0;
    session.events.on('progress', () => { emissions += 1; });

    const content = readStream(stream);
    for (let i = 1; i < TOTAL_CHUNKS; i += 1) upstream.write(Buffer.alloc(CHUNK));
    upstream.end();
    await expect(content).resolves.toHaveLength(CHUNK * TOTAL_CHUNKS);

    // 必须仍有进度通知（不能把 follower 饿住），但远少于逐块一次
    expect(emissions).toBeGreaterThan(0);
    expect(emissions).toBeLessThan(TOTAL_CHUNKS / 2);
  });

  it('首字节未到达时不占用会话锁：锁在等待期间已释放', async () => {
    const upstream = new PassThrough();
    const first = service.getOrCacheStream(fileId, 4, async () => ({
      stream: upstream,
      info: { file_size: 4 },
    }));
    // 不写入任何字节：first 停在首字节等待上。旧实现此时仍持锁，map 里留着队尾。
    await new Promise(resolve => setTimeout(resolve, 20));
    const coordinator: any = (service as any).sessionCoordinator;
    expect((service as any).buildSessions.get(fileId)).toBeDefined();
    expect(coordinator.sessionLocks.size).toBe(0);

    const second = service.getOrCacheStream(fileId, 4, async () => ({
      stream: new PassThrough(),
      info: { file_size: 4 },
    }));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(coordinator.sessionLocks.size).toBe(0);

    upstream.end(Buffer.from('data'));
    const [a, b] = await Promise.all([first, second]);
    expect(a.fromCache).toBe(false);
    expect(b.fromCache).toBe(false);
    await expect(readStream(a.stream)).resolves.toEqual(Buffer.from('data'));
    await expect(readStream(b.stream)).resolves.toEqual(Buffer.from('data'));
  });

  it('上游失败时预约与上游租约同样全额归还', async () => {
    const upstream = new PassThrough();
    const resultPromise = service.getOrCacheStream(fileId, 6, async () => ({
      stream: upstream,
      info: { file_size: 6 },
    }));
    upstream.write(Buffer.from('abc'));
    const { stream } = await resultPromise;
    const contentPromise = readStream(stream);
    upstream.once('error', () => {});
    upstream.destroy(new Error('quota upstream failed'));

    await expect(contentPromise).rejects.toThrow('quota upstream failed');
    // 等待失败会话收尾（清理 .tmp + finally 释放剩余预约与上游租约）
    await (service as any).buildSessions.get(fileId)?.completion?.catch(() => {});
    expect(service.resources.pendingReservedBytes).toBe(0);
    expect(service.resources.activeUpstreamCount).toBe(0);
  });

  it('完整暂存不可行时自动降级为有界直通，不拒绝下载、不落盘', async () => {
    forceInsufficientDisk();
    const upstream = new PassThrough();
    const { stream } = await service.getOrCacheStream(fileId, 8, async () => ({
      stream: upstream,
      info: { file_size: 8 },
    }));
    const contentPromise = readStream(stream);
    upstream.end(Buffer.from('12345678'));

    await expect(contentPromise).resolves.toEqual(Buffer.from('12345678'));
    // 直通模式不产生本地副本
    expect(await listCacheDir()).toEqual([]);
    expect(service.resources.pendingReservedBytes).toBe(0);
  });

  it('直通模式的 Range 请求只输出请求区间，响应语义不变', async () => {
    forceInsufficientDisk();
    const upstream = new PassThrough();
    const range = await service.getOrCacheRangeStream(fileId, 6, 2, 4, async () => ({
      stream: upstream,
      info: { file_size: 6 },
    }));
    expect(range).not.toBeNull();
    const contentPromise = readStream(range!);
    upstream.end(Buffer.from('abcdef'));

    await expect(contentPromise).resolves.toEqual(Buffer.from('cde'));
  });

  it('内容版本变更（覆盖上传）时不复用旧会话', async () => {
    const upstreamOld = new PassThrough();
    upstreamOld.on('error', () => {});
    const firstPromise = service.getOrCacheStream(
      fileId,
      4,
      async () => ({ stream: upstreamOld, info: { file_size: 4 } }),
      1,
    );
    upstreamOld.write(Buffer.from('aa'));
    const first = await firstPromise;
    const firstRead = readStream(first.stream);
    // 旧会话随后会被中止：先挂一个兜底 handler，避免未处理拒绝干扰断言
    firstRead.catch(() => {});

    // 覆盖上传：同 fileId 的新内容版本
    const upstreamNew = new PassThrough();
    const fetchNew = jest.fn(async () => ({ stream: upstreamNew, info: { file_size: 4 } }));
    const secondPromise = service.getOrCacheStream(fileId, 4, fetchNew, 2);
    upstreamNew.write(Buffer.from('bb'));
    const second = await secondPromise;
    const secondRead = readStream(second.stream);

    upstreamNew.end(Buffer.from('bb'));
    // 旧会话内容属过期版本，被中止；新请求获得独立新会话（不合并到过期内容）
    await expect(firstRead).rejects.toThrow();
    await expect(secondRead).resolves.toEqual(Buffer.from('bbbb'));
    expect(fetchNew).toHaveBeenCalledTimes(1);
  });

  it('TTL 清理跳过活动 spool；teardown 会自行删除 spool 并注销 session', async () => {
    (service as any).noCacheMode = true;
    (service as any).sessionCoordinator.spoolConsumerGracePeriodMs = 120_000;
    const upstream = new PassThrough();
    const { stream } = await service.getNoCacheStream(fileId, 4, async () => ({
      stream: upstream,
      info: { file_size: 4 },
    }));
    upstream.end(Buffer.from('data'));
    await expect(readStream(stream)).resolves.toEqual(Buffer.from('data'));

    const session = service.spoolSessions.get(fileId)!;
    const oldDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const { utimes } = await import('fs/promises');
    await utimes(session.spoolPath, oldDate, oldDate);

    const diskManager = (service as any).diskManager;
    const cleanedWhileActive = await diskManager.cleanupExpiredCache(
      24 * 60 * 60 * 1000,
      new Map(),
      () => false,
      () => false,
      (fullPath: string) => (service as any).isActiveTemporaryCacheFile(fullPath),
    );
    expect(cleanedWhileActive).toBe(0);
    await expect(readFile(session.spoolPath)).resolves.toEqual(Buffer.from('data'));

    await (service as any).sessionCoordinator.teardownSpoolSession(session);
    const cleanedAfterTeardown = await diskManager.cleanupExpiredCache(
      24 * 60 * 60 * 1000,
      new Map(),
      () => false,
      () => false,
      (fullPath: string) => (service as any).isActiveTemporaryCacheFile(fullPath),
    );
    expect(cleanedAfterTeardown).toBe(0);
    await expect(readFile(session.spoolPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(service.spoolSessions.has(fileId)).toBe(false);
  });

  it('LRU 淘汰跳过正在读取的缓存（pin 保护），读者释放后可淘汰', async () => {
    const cachePath = path.join(cwd, 'tmp', 'Cache', fileId);
    await writeFile(cachePath, Buffer.from('cached'));
    (service as any).diskManager.registerCache(fileId, 6);

    const stream = await service.getCachedReadStream(fileId, 6);
    expect(stream).not.toBeNull();

    // 读者持有期间不淘汰（Windows 下删除打开中的文件会失败）
    expect(await service.evictLRU(1024)).toBe(0);
    await expect(readStream(stream!)).resolves.toEqual(Buffer.from('cached'));

    // 读者关闭后即可淘汰
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(await service.evictLRU(1024)).toBe(1);
  });

  /**
   * 无缓存模式的结构性降级（P3 补齐的缺口）。
   *
   * 事故背景：无缓存模式下每个冷请求都要完整暂存一份 spool，恰恰最容易撞上
   * 「单文件超缓存上限 / 卷内可用空间不足」。历史实现直接调
   * `getNoCacheStream → getSpooledStream`，把 `INSUFFICIENT_STORAGE` 原样抛出——
   * 同一份文件在普通缓存模式下能降级直通成功，开了无缓存却直接 507。
   */
  it('无缓存模式下遇到结构性空间不足时同样降级受限直通（不拒绝下载）', async () => {
    (service as any).noCacheMode = true;
    forceInsufficientDisk();
    const upstream = new PassThrough();
    const { stream, fromCache } = await service.getOrCacheStream(fileId, 8, async () => ({
      stream: upstream,
      info: { file_size: 8 },
    }));
    const contentPromise = readStream(stream);
    upstream.end(Buffer.from('12345678'));

    await expect(contentPromise).resolves.toEqual(Buffer.from('12345678'));
    expect(fromCache).toBe(false);
    // 直通不落本地副本（无缓存模式的核心语义）
    expect(await listCacheDir()).toEqual([]);
    expect(service.resources.pendingReservedBytes).toBe(0);
    // 结构性不足计入 direct_degrade，而不是等待超时
    expect(service.resources.getDiskWaitStats().outcomes.direct_degrade).toBeGreaterThan(0);
  });

  it('无缓存 Range 遇到结构性空间不足时同样降级受限直通并保持区间语义', async () => {
    (service as any).noCacheMode = true;
    forceInsufficientDisk();
    const upstream = new PassThrough();
    const range = await service.getOrCacheRangeStream(fileId, 6, 2, 4, async () => ({
      stream: upstream,
      info: { file_size: 6 },
    }));
    expect(range).not.toBeNull();
    const contentPromise = readStream(range!);
    upstream.end(Buffer.from('abcdef'));

    await expect(contentPromise).resolves.toEqual(Buffer.from('cde'));
    expect(await listCacheDir()).toEqual([]);
  });

  it('无缓存模式先中止同文件的既有构建会话（不留下半程本地副本）', async () => {
    // 默认模式起一个半程构建会话
    const oldUpstream = new PassThrough();
    const oldPromise = service.getOrCacheStream(fileId, 6, async () => ({
      stream: oldUpstream,
      info: { file_size: 6 },
    }));
    oldUpstream.write(Buffer.from('abc'));
    const old = await oldPromise;
    const oldRead = readStream(old.stream);
    oldRead.catch(() => {});
    expect((service as any).buildSessions.size).toBe(1);

    // 翻转无缓存后请求同一文件：旧构建会话必须被中止
    (service as any).noCacheMode = true;
    const upstream = new PassThrough();
    const fetchFn = jest.fn(async () => ({ stream: upstream, info: { file_size: 6 } }));
    const resultPromise = service.getOrCacheStream(fileId, 6, fetchFn);
    upstream.write(Buffer.from('xyz'));
    const { stream } = await resultPromise;
    const contentPromise = readStream(stream);
    upstream.end(Buffer.from('def'));

    await expect(contentPromise).resolves.toEqual(Buffer.from('xyzdef'));
    await expect(oldRead).rejects.toThrow('无缓存模式已启用，缓存构建已中止');
    await new Promise(resolve => setImmediate(resolve));
    expect((service as any).buildSessions.size).toBe(0);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('请求级 noCache Range 不中止同文件正在进行的缓存构建', async () => {
    const buildUpstream = new PassThrough();
    const buildPromise = service.getOrCacheStream(fileId, 6, async () => ({
      stream: buildUpstream,
      info: { file_size: 6 },
    }));
    buildUpstream.write(Buffer.from('abc'));
    const built = await buildPromise;
    const buildRead = readStream(built.stream);
    expect((service as any).buildSessions.size).toBe(1);

    const noCacheUpstream = new PassThrough();
    const rangePromise = service.getOrCacheRangeStream(
      fileId, 6, 2, 4,
      async () => ({ stream: noCacheUpstream, info: { file_size: 6 } }),
      { noCache: true },
    );
    noCacheUpstream.end(Buffer.from('abcdef'));
    const range = await rangePromise;
    expect(range).not.toBeNull();
    await expect(readStream(range!)).resolves.toEqual(Buffer.from('cde'));
    expect((service as any).buildSessions.size).toBe(1);

    buildUpstream.end(Buffer.from('def'));
    await expect(buildRead).resolves.toEqual(Buffer.from('abcdef'));
  });
});

describe('FileCacheService 下载调度配置规范化', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await makeCacheTestDir('file-cache-config-');
    jest.spyOn(process, 'cwd').mockReturnValue(cwd);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await rmDirSafe(cwd);
  });

  /** 构造服务并等待构造函数内的异步配置加载完成 */
  async function buildService(configs: Record<string, string> = {}): Promise<FileCacheService> {
    const configCache = {
      get: jest.fn(async (key: string, fallback: string) => configs[key] ?? fallback),
    };
    const svc = new FileCacheService(configCache as any);
    await new Promise(resolve => setTimeout(resolve, 10));
    return svc;
  }

  it('缺失配置回退仓库默认值：权重预算 8、直通窗口 1MiB、策略 bounded_fit', async () => {
    const svc = await buildService();
    const cfg = svc.resources.getConfig();
    expect(cfg.maxConcurrentUpstreams).toBe(8);
    expect(cfg.directWindowBytes).toBe(1 * 1024 * 1024);
    expect(cfg.upstreamQueuePolicy).toBe('bounded_fit');
    expect(cfg.maxActiveStreams).toBe(128);
    expect(cfg.maxActiveStreamsPerUser).toBe(4);
    expect(cfg.maxActiveStreamsPerIp).toBe(8);
    expect(cfg.maxBatchFiles).toBe(50);
  });

  it('空串视为未配置，不再被 Number(\'\') 误判成 0', async () => {
    const svc = await buildService({
      FILE_DOWNLOAD_MAX_CONCURRENT_UPSTREAMS: '',
      FILE_DOWNLOAD_DIRECT_WINDOW_MB: '   ',
      FILE_DOWNLOAD_QUEUE_CAPACITY: '',
    });
    const cfg = svc.resources.getConfig();
    expect(cfg.maxConcurrentUpstreams).toBe(8);
    expect(cfg.directWindowBytes).toBe(1 * 1024 * 1024);
    expect(cfg.queueCapacity).toBe(128);
  });

  it('越界值在运行时被裁剪：直通窗口上限 4MiB、权重预算上限 128', async () => {
    const svc = await buildService({
      FILE_DOWNLOAD_DIRECT_WINDOW_MB: '16',
      FILE_DOWNLOAD_MAX_CONCURRENT_UPSTREAMS: '999',
      FILE_DOWNLOAD_UPSTREAM_QUEUE_POLICY: 'bounded_fit',
    });
    const cfg = svc.resources.getConfig();
    expect(cfg.directWindowBytes).toBe(4 * 1024 * 1024);
    expect(cfg.maxConcurrentUpstreams).toBe(128);
    expect(cfg.upstreamQueuePolicy).toBe('bounded_fit');
  });

  it('直通窗口为 0 时回落到下限 1MiB（不会出现零字节窗口）', async () => {
    const svc = await buildService({ FILE_DOWNLOAD_DIRECT_WINDOW_MB: '0' });
    expect(svc.resources.getConfig().directWindowBytes).toBe(1 * 1024 * 1024);
  });

  it('运行快照暴露进程内存与流规模指标（不依赖 V8 堆判断原生堆）', async () => {
    const svc = await buildService();
    const snapshot = svc.getDownloadRuntimeSnapshot();

    expect(snapshot.memory.rssBytes).toBeGreaterThan(0);
    expect(snapshot.memory.heapUsedBytes).toBeGreaterThan(0);
    expect(snapshot.memory.arrayBuffersBytes).toBeGreaterThanOrEqual(0);
    expect(snapshot.streams.directStreams).toBe(0);
    expect(snapshot.streams.directWindowBytesTotal).toBe(0);
    expect(snapshot.streams.followerBufferAllocations).toBe(0);
    // 队列策略与队首等待年龄同时可用，便于解释 503
    expect(snapshot.upstreamQueuePolicy).toBe('bounded_fit');
    expect(snapshot.oldestUpstreamWaitMs).toBe(0);
    expect(snapshot.activeUpstreamWeight).toBe(0);
  });

  it('handOffDownloadReservation 与 releaseHandedOffDownloadReservation 正确交接与释放预约', async () => {
    const svc = await buildService();
    const reservation = {
      active: true,
      grantedBytes: 1024,
      remainingBytes: 1024,
      countsTowardCache: false,
      consume: jest.fn(),
      release: jest.fn(),
    } as any;

    svc.handOffDownloadReservation('file-123', 1, reservation);
    expect(svc.resources.handedOffReservationCount).toBe(1);

    const released = svc.releaseHandedOffDownloadReservation('file-123', 1);
    expect(released).toBe(true);
    expect(svc.resources.handedOffReservationCount).toBe(0);
    expect(reservation.release).toHaveBeenCalled();
  });
});
