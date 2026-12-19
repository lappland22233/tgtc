import { mkdtemp, rm, writeFile } from 'fs/promises';
import { promises as fsp } from 'fs';
import type { FileHandle } from 'fs/promises';
import { tmpdir } from 'os';
import * as path from 'path';
import { EventEmitter, once } from 'events';
import { Logger } from '@nestjs/common';
import { Readable } from 'stream';
import {
  CacheSessionCoordinator,
  type CacheBuildSession,
  type SpoolSession,
} from './cache-session-coordinator';
import { DownloadResourceCoordinatorService } from './download-resource-coordinator.service';

/**
 * follower 内存语义回归（阶段 3）。
 *
 * 事故背景：spool / build follower 原先对每次读取都做「复用 256KiB 缓冲 + `Buffer.from(...)`」
 * 双重分配，导致 glibc 原生堆持续扩张并大量换出。重构后每个流只持有一块固定读缓冲，
 * 且**仅在下游已把上一块数据全部消费出流时**才复用它；本组用例保护该所有权契约。
 */
const FILE_ID = '11111111-1111-4111-8111-111111111111';
const CHUNK = 256 * 1024;

function buildCoordinator(cacheDir: string) {
  const resources = new DownloadResourceCoordinatorService();
  const coordinator = new CacheSessionCoordinator({
    diskManager: { getCachePath: (fileId: string) => path.join(cacheDir, fileId) } as never,
    fileAccessMap: new Map<string, number>(),
    logger: new Logger('CacheSessionCoordinatorTest'),
    isShuttingDown: () => false,
    setShuttingDown: () => undefined,
    resources,
  });
  return { coordinator, resources };
}

function buildSession(tmpPath: string, expectedSize: number): CacheBuildSession {
  return {
    fileId: FILE_ID,
    expectedSize,
    tmpPath,
    bytesWritten: 0,
    completed: false,
    events: new EventEmitter(),
    completion: Promise.resolve(),
    abort: () => undefined,
  };
}

/** 逐块复制读取（符合 follower 的所有权契约：跨块保留必须自行复制） */
async function readAll(stream: Readable, pauseMs = 0): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk as Buffer));
    if (pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
  return Buffer.concat(chunks);
}

function makePayload(size: number): Buffer {
  const payload = Buffer.allocUnsafe(size);
  for (let index = 0; index < size; index += 1) payload[index] = index % 251;
  return payload;
}

describe('CacheSessionCoordinator follower 读取器', () => {
  let dir: string;
  let coordinator: CacheSessionCoordinator;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'follower-reader-'));
    coordinator = buildCoordinator(dir).coordinator;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('多个 follower 并发读取同一会话：内容完整、互不覆盖（含最后一个不满块）', async () => {
    const payload = makePayload(CHUNK * 2 + 137); // 两个整块 + 一个不满块
    const tmpPath = path.join(dir, `${FILE_ID}.tmp`);
    // 会话已完成 → follower 从**正式缓存路径**读取（发布后 tmp 已被 rename）
    await writeFile(path.join(dir, FILE_ID), payload);
    const session = buildSession(tmpPath, payload.length);
    session.bytesWritten = payload.length;
    session.completed = true;

    const fast = coordinator.createFollowerStream(session);
    const slow = coordinator.createFollowerStream(session);

    const [fastBytes, slowBytes] = await Promise.all([
      readAll(fast),
      readAll(slow, 2),
    ]);

    expect(fastBytes.equals(payload)).toBe(true);
    expect(slowBytes.equals(payload)).toBe(true);
  });

  it('Range 读取：起点落在块中间、终点落在块中间都精确输出', async () => {
    const payload = makePayload(CHUNK * 2 + 500);
    const tmpPath = path.join(dir, `${FILE_ID}.tmp`);
    await writeFile(path.join(dir, FILE_ID), payload);
    const session = buildSession(tmpPath, payload.length);
    session.bytesWritten = payload.length;
    session.completed = true;

    const start = CHUNK - 10;
    const end = CHUNK * 2 + 100;
    const sliced = await readAll(coordinator.createFollowerStream(session, start, end));

    expect(sliced.equals(payload.subarray(start, end + 1))).toBe(true);
  });

  it('会话完成前后切换路径（tmp → 正式缓存）仍能读取完整内容', async () => {
    const payload = makePayload(CHUNK + 4096);
    const tmpPath = path.join(dir, `${FILE_ID}.tmp`);
    const cachePath = path.join(dir, FILE_ID);
    const partial = payload.subarray(0, CHUNK);
    await writeFile(tmpPath, partial);

    const session = buildSession(tmpPath, payload.length);
    session.bytesWritten = partial.length;

    const stream = coordinator.createFollowerStream(session);
    const collected = readAll(stream);

    // 发布会把整份内容写到正式缓存路径并置 completed，followers 应无缝续读
    await writeFile(cachePath, payload);
    session.bytesWritten = payload.length;
    session.completed = true;
    session.events.emit('progress');

    expect((await collected).equals(payload)).toBe(true);
  });

  /**
   * 句柄复用路径的回归（仅 POSIX 生效，Windows 走每轮 open/close）。
   *
   * 生产事故：follower 在构建期间打开 tmp 并缓存句柄，构建完成后 tmp 被 rename
   * 成正式缓存路径，下一轮仍用旧句柄 → 越过旧 inode 的 EOF 只读到 0 字节 →
   * `offset < readLimit` 成立而 `isTerminal` 不成立 → pump 在 ready 恒真的
   * waitForChange 上无限忙循环，下载永久挂住。
   *
   * 这里直接断言「读到 0 字节但还没结束」这种状态会终止而不是空转——用超时兜底，
   * 缺陷存在时用例会超时失败，修复后正常结束。
   */
  it('句柄指向的路径已变（tmp 发布为正式缓存）时必须重开，不得空转挂住', async () => {
    // 句柄复用只在 POSIX 启用；强制打开，否则 Windows 上根本覆盖不到这条缺陷路径
    const reuseCoordinator = Object.create(coordinator) as CacheSessionCoordinator;
    (reuseCoordinator as unknown as { shouldReuseFollowerHandle: () => boolean })
      .shouldReuseFollowerHandle = () => true;

    const payload = makePayload(CHUNK + 4096);
    const tmpPath = path.join(dir, `${FILE_ID}.tmp`);
    const cachePath = path.join(dir, FILE_ID);
    await writeFile(tmpPath, payload.subarray(0, CHUNK));

    const session = buildSession(tmpPath, payload.length);
    session.bytesWritten = CHUNK;

    const stream = reuseCoordinator.createFollowerStream(session);
    // 先读到 tmp 的末尾：此轮之后句柄缓存里已存着 tmp 的句柄
    const collected = readAll(stream);
    await new Promise((resolve) => setTimeout(resolve, 50));

    // 发布：内容落到正式缓存路径，tmp 仍是半块（旧句柄越过 EOF 只会读到 0 字节）
    await writeFile(cachePath, payload);
    session.bytesWritten = payload.length;
    session.completed = true;
    session.events.emit('progress');

    const bytes = await Promise.race([
      collected,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('follower 在路径切换后空转挂住')), 3000)),
    ]);

    expect(bytes.equals(payload)).toBe(true);
  });

  it('读取完成后不再释放会话引用（fileAccessMap 更新）', async () => {
    const payload = makePayload(CHUNK);
    const tmpPath = path.join(dir, `${FILE_ID}.tmp`);
    await writeFile(path.join(dir, FILE_ID), payload);
    const session = buildSession(tmpPath, payload.length);
    session.bytesWritten = payload.length;
    session.completed = true;

    await readAll(coordinator.createFollowerStream(session));

    await new Promise((resolve) => setImmediate(resolve));
    expect((coordinator as unknown as { deps: { fileAccessMap: Map<string, number> } })
      .deps.fileAccessMap.get(FILE_ID)).toBeGreaterThan(0);
  });

  it('follower 在 open 挂起时关闭，打开成功后仍会归还句柄', async () => {
    jest.spyOn(coordinator as unknown as { shouldReuseFollowerHandle(): boolean }, 'shouldReuseFollowerHandle')
      .mockReturnValue(true);
    const handle = {
      read: jest.fn(async () => ({ bytesRead: 1 })),
      close: jest.fn(async () => undefined),
    };
    let finishOpen!: (handle: FileHandle) => void;
    const pendingOpen = new Promise<FileHandle>((resolve) => { finishOpen = resolve; });
    const open = jest.spyOn(fsp, 'open').mockReturnValueOnce(pendingOpen);
    const session = buildSession(path.join(dir, `${FILE_ID}.tmp`), 1);
    session.bytesWritten = 1;
    const stream = coordinator.createFollowerStream(session);

    stream.read();
    expect(open).toHaveBeenCalledWith(session.tmpPath, 'r');
    const closed = once(stream, 'close');
    stream.destroy();
    await closed;

    finishOpen(handle as unknown as FileHandle);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(handle.close).toHaveBeenCalledTimes(1);
    expect(handle.read).not.toHaveBeenCalled();
  });

  it('热路径不再对有效字节做 Buffer.from 复制（所有权直接移交）', async () => {
    const payload = makePayload(CHUNK * 2 + 7);
    const tmpPath = path.join(dir, `${FILE_ID}.tmp`);
    await writeFile(path.join(dir, FILE_ID), payload);
    const session = buildSession(tmpPath, payload.length);
    session.bytesWritten = payload.length;
    session.completed = true;

    const fromSpy = jest.spyOn(Buffer, 'from');
    let total = 0;
    for await (const chunk of coordinator.createFollowerStream(session)) {
      total += (chunk as Buffer).length;
    }

    expect(total).toBe(payload.length);
    const copiedBuffers = fromSpy.mock.calls.filter((call) => Buffer.isBuffer(call[0]));
    expect(copiedBuffers).toHaveLength(0);
  });

  it('下游可安全保留块引用：flowing 消费下内容不被后续块覆盖', async () => {
    // 回归背景：曾尝试「复用同一块读缓冲」，在 `pipeline(stream, res)`（flowing 模式）下
    // 上一块仍留在 socket 写队列时就被下一块覆盖，导致下载内容静默损坏。
    // 这里刻意**不复制**块引用，且用 flowing（'data' 事件）消费以复现该时序。
    const payload = makePayload(CHUNK * 3 + 9);
    const tmpPath = path.join(dir, `${FILE_ID}.tmp`);
    await writeFile(path.join(dir, FILE_ID), payload);
    const session = buildSession(tmpPath, payload.length);
    session.bytesWritten = payload.length;
    session.completed = true;

    const retained: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      const stream = coordinator.createFollowerStream(session);
      stream.on('data', (chunk: Buffer) => retained.push(chunk));
      stream.once('end', () => resolve());
      stream.once('error', reject);
    });

    expect(Buffer.concat(retained).equals(payload)).toBe(true);
    // 所有权契约：每块必须是**独立分配**的底层内存（禁止复用已 push 的缓冲）
    const backingStores = new Set(retained.map((chunk) => chunk.buffer as ArrayBuffer));
    expect(backingStores.size).toBe(retained.length);
  });

  it('消除双重分配：每块数据最多一次缓冲分配，且没有任何额外拷贝', async () => {
    const payload = makePayload(CHUNK * 3 + 5); // 4 块（3 整块 + 1 不满块）
    const tmpPath = path.join(dir, `${FILE_ID}.tmp`);
    await writeFile(path.join(dir, FILE_ID), payload);
    const session = buildSession(tmpPath, payload.length);
    session.bytesWritten = payload.length;
    session.completed = true;

    const allocSpy = jest.spyOn(Buffer, 'allocUnsafe');
    const fromSpy = jest.spyOn(Buffer, 'from');
    let total = 0;
    for await (const chunk of coordinator.createFollowerStream(session)) {
      total += (chunk as Buffer).length;
    }

    expect(total).toBe(payload.length);
    // 读缓冲分配次数不超过数据块数：旧实现是「每流一块缓冲 + 每块一次 Buffer.from 拷贝」
    const chunkAllocations = allocSpy.mock.calls.filter((call) => call[0] === CHUNK).length;
    expect(chunkAllocations).toBeLessThanOrEqual(4);
    expect(fromSpy.mock.calls.filter((call) => Buffer.isBuffer(call[0]))).toHaveLength(0);
  });

  it('消费者提前断开：不遗留会话监听器，也不影响后续读取', async () => {
    const payload = makePayload(CHUNK * 3);
    const tmpPath = path.join(dir, `${FILE_ID}.tmp`);
    await writeFile(path.join(dir, FILE_ID), payload);
    const session = buildSession(tmpPath, payload.length);
    session.bytesWritten = payload.length;
    session.completed = true;

    const aborted = coordinator.createFollowerStream(session);
    aborted.on('error', () => undefined);
    aborted.destroy();
    await new Promise((resolve) => setImmediate(resolve));

    // 断开后不得残留 progress/failed 监听器（否则会话事件会持续泄漏引用）
    expect(session.events.listenerCount('progress')).toBe(0);
    expect(session.events.listenerCount('failed')).toBe(0);

    // 后续 follower 仍能读完整内容
    expect((await readAll(coordinator.createFollowerStream(session))).equals(payload)).toBe(true);
  });

  it('会话停顿时（上游无新数据）消费者断开，等待立即结束且不残留监听器', async () => {
    // 回归背景：`waitForChange` 原先没有取消通道。消费者在「无数据可读」时断开
    // （会话卡在上游、尚未完成），pump 会一直挂在会话 events 上——它持有流闭包与
    // session 引用，而监听器要等会话下一次 progress/failed 才清理。
    // 会话停顿时这就是一段真实的滞留内存（[heap]/堆外都不归还的表象之一）。
    const payload = makePayload(CHUNK * 2);
    const tmpPath = path.join(dir, `${FILE_ID}.tmp`);
    // 会话未完成 → follower 从**临时路径**读取（这正是该分支的读路径）
    await writeFile(tmpPath, payload);
    const session = buildSession(tmpPath, payload.length);
    // 只写入一块且**未完成**：消费者读完该块后必进入等待分支
    session.bytesWritten = CHUNK;
    session.completed = false;

    const stream = coordinator.createFollowerStream(session);
    stream.on('error', () => undefined);
    // 触发首次 pump（读完后进入等待）
    await new Promise<void>((resolve) => {
      stream.once('data', () => resolve());
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(session.events.listenerCount('progress')).toBeGreaterThan(0);

    stream.destroy();
    await new Promise((resolve) => setImmediate(resolve));

    // 断开后等待必须被取消：否则监听器会一直挂在会话上
    expect(session.events.listenerCount('progress')).toBe(0);
    expect(session.events.listenerCount('failed')).toBe(0);
  });

  it('spool 会话被拆除时，正在等待的消费者收到可诊断失败而非永久悬挂', async () => {
    // 回归背景：teardownSpoolSession 原先是「unlink → removeAllListeners()」，
    // 若此刻还有消费者阻塞在 waitForChange，其监听器被直接移除、后续也没人 emit，
    // pump 会永远停在 await（消费者流悬挂不结束，且一直持有会话引用）。
    const payload = makePayload(CHUNK);
    const spoolPath = path.join(dir, `${FILE_ID}.spool`);
    await writeFile(spoolPath, payload);
    const session: SpoolSession = {
      fileId: FILE_ID,
      expectedSize: payload.length,
      spoolPath,
      fileReady: true,
      bytesWritten: 0,
      completed: false,
      events: new EventEmitter(),
      completion: Promise.resolve(),
      abort: () => undefined,
      consumerCount: 0,
    };

    const stream = (coordinator as unknown as {
      createSpoolFollowerStream: (s: SpoolSession) => Readable;
    }).createSpoolFollowerStream(session);
    const outcome = new Promise<Error>((resolve) => {
      stream.once('error', (error: Error) => resolve(error));
    });
    // 必须让流进入 flowing 模式：pump 由 `_read` 触发，只挂 error 监听不会开始读取，
    // 也就不会进入等待分支（那样本用例什么也证明不了）
    stream.on('data', () => undefined);
    // 让 pump 进入等待分支（无数据可读、未完成）
    await new Promise((resolve) => setImmediate(resolve));
    expect(session.events.listenerCount('failed')).toBeGreaterThan(0);

    await coordinator.teardownSpoolSession(session);

    const error = await outcome;
    expect(error.message).toContain('spool 会话已被替换或清理');
  });

  it('缺失的 stale spool 不复用：旧 follower 收到错误，新请求创建新 leader', async () => {
    const spoolPath = path.join(dir, `${FILE_ID}.stale-session.spool`);
    const stale: SpoolSession = {
      fileId: FILE_ID,
      expectedSize: 4,
      spoolPath,
      fileReady: true,
      bytesWritten: 4,
      completed: true,
      events: new EventEmitter(),
      completion: Promise.resolve(),
      abort: () => undefined,
      consumerCount: 0,
    };
    coordinator.spoolSessions.set(FILE_ID, stale);

    const oldFollower = (coordinator as unknown as {
      createSpoolFollowerStream: (session: SpoolSession) => Readable;
    }).createSpoolFollowerStream(stale);
    const oldFailure = new Promise<Error>((resolve) => oldFollower.once('error', resolve));
    oldFollower.on('data', () => undefined);

    const upstream = new Readable({
      read() {
        this.push(Buffer.from('data'));
        this.push(null);
      },
    });
    const fetchFn = jest.fn(async () => ({ stream: upstream, info: { file_size: 4 } }));
    const reopened = await coordinator.getSpooledStream(FILE_ID, 4, fetchFn);
    const nextContent = readAll(reopened.stream);

    await expect(oldFailure).resolves.toMatchObject({
      message: expect.stringMatching(/spool 会话已被替换或清理|ENOENT/),
    });
    await expect(nextContent).resolves.toEqual(Buffer.from('data'));
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(coordinator.spoolSessions.get(FILE_ID)).not.toBe(stale);
    await coordinator.teardownSpoolSession(coordinator.spoolSessions.get(FILE_ID)!);
  });

  it('spool follower：消费者计数随创建/关闭变化，内容可完整重放', async () => {
    const payload = makePayload(CHUNK + 123);
    const spoolPath = path.join(dir, `${FILE_ID}.spool`);
    await writeFile(spoolPath, payload);
    const session: SpoolSession = {
      fileId: FILE_ID,
      expectedSize: payload.length,
      spoolPath,
      fileReady: true,
      bytesWritten: payload.length,
      completed: true,
      events: new EventEmitter(),
      completion: Promise.resolve(),
      abort: () => undefined,
      consumerCount: 0,
    };

    const stream = (coordinator as unknown as {
      createSpoolFollowerStream: (s: SpoolSession, start?: number, end?: number) => Readable;
    }).createSpoolFollowerStream(session);
    expect(session.consumerCount).toBe(1);

    expect((await readAll(stream)).equals(payload)).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(session.consumerCount).toBe(0);
  });
});

/**
 * direct（有界滚动直通）流的背压语义验收。
 *
 * 事故背景：`Readable.from(..., { highWaterMark })` 在 object-mode 下把窗口值解释成
 * 「可排队对象数量」，16 MiB 会被当成「可排队 16 个任意大小的块」——内存与文件大小挂钩。
 */
describe('CacheSessionCoordinator direct 直通流（字节模式与窗口约束）', () => {
  let dir: string;
  let coordinator: CacheSessionCoordinator;
  let resources: DownloadResourceCoordinatorService;

  /** 模拟上游：按固定块大小产出，便于验证 Range 丢弃与背压 */
  function upstreamOf(payload: Buffer, chunkSize = 64 * 1024): Readable {
    let sent = 0;
    return new Readable({
      read() {
        if (sent >= payload.length) {
          this.push(null);
          return;
        }
        const end = Math.min(payload.length, sent + chunkSize);
        const chunk = payload.subarray(sent, end);
        sent = end;
        this.push(chunk);
      },
    });
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'direct-stream-'));
    const built = buildCoordinator(dir);
    coordinator = built.coordinator;
    resources = built.resources;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  async function openDirect(fileId: string, payload: Buffer, options?: {
    start?: number;
    end?: number;
    windowBytes?: number;
  }) {
    return coordinator.getDirectStream(
      fileId,
      async () => ({ stream: upstreamOf(payload), info: { file_size: payload.length } }),
      options?.start ?? 0,
      options?.end,
      { windowBytes: options?.windowBytes, expectedSize: payload.length },
    );
  }

  it('显式字节模式：objectMode=false，highWaterMark 等于规范化后的窗口字节数', async () => {
    const payload = makePayload(4096);
    const { stream } = await openDirect('direct-a', payload, { windowBytes: 2 * 1024 * 1024 });

    expect(stream.readableObjectMode).toBe(false);
    expect(stream.readableHighWaterMark).toBe(2 * 1024 * 1024);

    expect((await readAll(stream)).equals(payload)).toBe(true);
  });

  it('窗口越界一律收敛到 1-4MiB（16MiB 不再被当作对象数量）', async () => {
    const payload = makePayload(1024);
    const huge = await openDirect('direct-b', payload, { windowBytes: 16 * 1024 * 1024 });
    expect(huge.stream.readableHighWaterMark).toBe(4 * 1024 * 1024);
    await readAll(huge.stream);

    // 非法覆盖值（0）回退到配置窗口（默认 1MiB）
    const fallback = await openDirect('direct-c', payload, { windowBytes: 0 });
    expect(fallback.stream.readableHighWaterMark).toBe(1 * 1024 * 1024);
    await readAll(fallback.stream);

    // 低于下限的覆盖值收敛到 1MiB
    const tiny = await openDirect('direct-d', payload, { windowBytes: 1024 });
    expect(tiny.stream.readableHighWaterMark).toBe(1 * 1024 * 1024);
    await readAll(tiny.stream);
  });

  it('Range：丢弃 start 之前的字节，并在 end 之后停止读取', async () => {
    const payload = makePayload(300 * 1024);
    const start = 100 * 1024 + 7;
    const end = 200 * 1024 + 13;

    const { stream } = await openDirect('direct-range', payload, { start, end });
    const sliced = await readAll(stream);

    expect(sliced.equals(payload.subarray(start, end + 1))).toBe(true);
  });

  it('运行观测：活跃 direct 流数与窗口总量随打开/释放变化', async () => {
    const payload = makePayload(4096);
    expect(coordinator.activeDirectStreamCount).toBe(0);
    expect(coordinator.activeDirectWindowBytesTotal).toBe(0);

    const { stream } = await openDirect('direct-metrics', payload, { windowBytes: 2 * 1024 * 1024 });
    expect(coordinator.activeDirectStreamCount).toBe(1);
    expect(coordinator.activeDirectWindowBytesTotal).toBe(2 * 1024 * 1024);

    await readAll(stream);
    await new Promise((resolve) => setImmediate(resolve));
    expect(coordinator.activeDirectStreamCount).toBe(0);
    expect(coordinator.activeDirectWindowBytesTotal).toBe(0);
  });

  it('消费者关闭 / 上游报错 / 正常结束：上游租约都只释放一次', async () => {
    const releaseLease = jest.fn();
    jest.spyOn(resources, 'acquireUpstreamSlot').mockResolvedValue({
      id: 'lease-1',
      weight: 1,
      active: true,
      release: releaseLease,
    } as never);

    // 正常读完：生成器结束释放；随后调用方与流 close 再各调一次也必须无效
    const payload = makePayload(8 * 1024);
    const done = await openDirect('direct-done', payload);
    await readAll(done.stream);
    done.release();
    done.stream.destroy();
    await new Promise((resolve) => setImmediate(resolve));
    expect(releaseLease).toHaveBeenCalledTimes(1);

    // 上游报错：错误路径释放
    releaseLease.mockClear();
    const failing = new Readable({
      read() {
        this.destroy(new Error('upstream boom'));
      },
    });
    const broken = await coordinator.getDirectStream(
      'direct-broken',
      async () => ({ stream: failing, info: { file_size: 10 } }),
    );
    await expect(readAll(broken.stream)).rejects.toThrow('upstream boom');
    broken.release();
    expect(releaseLease).toHaveBeenCalledTimes(1);

    // 消费者提前关闭
    releaseLease.mockClear();
    const closed = await openDirect('direct-closed', payload);
    closed.stream.destroy();
    await new Promise((resolve) => setImmediate(resolve));
    expect(releaseLease).toHaveBeenCalledTimes(1);
  });

  it('fetch 建连/等响应头卡住时受首字节超时约束并释放上游租约', async () => {
    const releaseLease = jest.fn();
    jest.spyOn(resources, 'acquireUpstreamSlot').mockResolvedValue({
      id: 'lease-timeout',
      weight: 1,
      active: true,
      release: releaseLease,
    } as never);
    coordinator.directFirstByteTimeoutMs = 20;
    const lateStream = upstreamOf(makePayload(16));
    let resolveFetch!: (value: { stream: Readable; info: { file_size: number } }) => void;
    const fetchFn = jest.fn(() => new Promise<{ stream: Readable; info: { file_size: number } }>((resolve) => {
      resolveFetch = resolve;
    }));

    await expect(coordinator.getDirectStream('direct-fetch-timeout', fetchFn, 0, undefined))
      .rejects.toThrow('首字节超时');
    expect(releaseLease).toHaveBeenCalledTimes(1);

    // 超时后迟到的上游流必须被销毁，避免连接泄漏
    resolveFetch({ stream: lateStream, info: { file_size: 16 } });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(lateStream.destroyed).toBe(true);
  });

  it('空闲超时销毁上游时向下游传递错误，而不是静默截断为 EOF', async () => {
    const releaseLease = jest.fn();
    jest.spyOn(resources, 'acquireUpstreamSlot').mockResolvedValue({
      id: 'lease-idle-timeout',
      weight: 1,
      active: true,
      release: releaseLease,
    } as never);
    coordinator.directFirstByteTimeoutMs = 1000;
    coordinator.directIdleTimeoutMs = 40;
    let sent = false;
    const stalled = new Readable({
      read() {
        if (!sent) {
          sent = true;
          this.push(Buffer.from('first-chunk'));
        }
      },
    });
    const { stream } = await coordinator.getDirectStream(
      'direct-idle-timeout',
      async () => ({ stream: stalled, info: { file_size: 100 } }),
    );

    await expect(readAll(stream)).rejects.toThrow(/超时/);
    expect(stalled.destroyed).toBe(true);
    expect(releaseLease).toHaveBeenCalledTimes(1);
  });

  it('慢消费者背压挂起期间暂停空闲计时，不误杀健康上游', async () => {
    coordinator.directFirstByteTimeoutMs = 1000;
    coordinator.directIdleTimeoutMs = 25;
    const payload = makePayload(2 * 1024 * 1024);
    const { stream } = await coordinator.getDirectStream(
      'direct-backpressure',
      async () => ({ stream: upstreamOf(payload, 256 * 1024), info: { file_size: payload.length } }),
      0,
      undefined,
      { windowBytes: 1 * 1024 * 1024, expectedSize: payload.length },
    );

    const received = await readAll(stream, 35);
    expect(received.equals(payload)).toBe(true);
  });

  it('取得租约后发现请求已取消：不发起 fetchFn 并归还租约', async () => {
    const releaseLease = jest.fn();
    jest.spyOn(resources, 'acquireUpstreamSlot').mockResolvedValue({
      id: 'lease-preaborted',
      weight: 1,
      active: true,
      release: releaseLease,
    } as never);
    const controller = new AbortController();
    controller.abort();
    const fetchFn = jest.fn();

    await expect(coordinator.getDirectStream(
      'direct-preaborted',
      fetchFn,
      0,
      undefined,
      { signal: controller.signal },
    )).rejects.toThrow('已取消');
    expect(fetchFn).not.toHaveBeenCalled();
    expect(releaseLease).toHaveBeenCalledTimes(1);
  });
});
