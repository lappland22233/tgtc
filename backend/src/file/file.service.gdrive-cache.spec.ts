import { Logger } from '@nestjs/common';
import { join } from 'node:path';
import { PassThrough, Readable } from 'stream';
import { GDriveCacheMirrorService } from './gdrive-cache-mirror.service';

/**
 * Google 双写状态机的并发与失败语义（codex PR #68 回归）。
 *
 * 覆盖三处容易静默失效的点：
 * - 抢占阶段的 DB 异常不得冒泡（否则上传收尾被跳过，文件永久停在 none）；
 * - 同一文件在本实例内不得并发双写（长传输超过租约时重试扫描会抢跑）；
 * - 上传失败必须落成 failed + 退避，才能被重试扫描捡起。
 */
function makeService(options: {
  file?: Record<string, unknown> | null;
  claimAffected?: number;
  claimThrows?: boolean;
  uploadImpl?: (params: { openStream: () => Readable }) => Promise<{
    backendType: string; accountId: string; objectRef: string; size: number;
  }>;
} = {}) {
  const service = Object.create(GDriveCacheMirrorService.prototype) as GDriveCacheMirrorService;

  const file = options.file === null
    ? null
    : {
      id: 'file-1',
      isDeleted: false,
      storageBackend: 'telegram',
      telegramFileId: 'tg-1',
      size: 2048,
      originalName: 'doc.pdf',
      mimeType: 'application/pdf',
      uploadVersion: 1,
      gdriveCacheStatus: 'none',
      gdriveCacheAttempts: 0,
      ...options.file,
    };

  const execute = jest.fn(async () => {
    if (options.claimThrows) throw new Error('db is down');
    return { affected: options.claimAffected ?? 1 };
  });
  const setPayloads: Array<Record<string, unknown>> = [];
  interface Chain {
    update: () => Chain;
    set: (payload: Record<string, unknown>) => Chain;
    where: () => Chain;
    andWhere: () => Chain;
    execute: () => Promise<{ affected: number }>;
  }
  const updateChain: Chain = {
    update: () => updateChain,
    set: (payload) => { setPayloads.push(payload); return updateChain; },
    where: () => updateChain,
    andWhere: () => updateChain,
    execute,
  };
  const repo = {
    findOne: jest.fn(async () => file),
    update: jest.fn(async () => ({ affected: 1 })),
    createQueryBuilder: jest.fn(() => updateChain),
  };
  const upload = jest.fn(options.uploadImpl ?? (async () => ({
    backendType: 'gdrive',
    accountId: 'acc-gd-1',
    objectRef: 'gdrive-object-1',
    size: 2048,
  })));
  const deleteRemoteObject = jest.fn(async () => true);
  const release = jest.fn();
  const acquireUpstreamSlot = jest.fn(async () => ({ release }));
  const openSourceStream = jest.fn(async () => ({ stream: Readable.from([Buffer.from('x')]) }));

  Object.assign(service, {
    logger: new Logger('GDriveCacheMirrorSpec'),
    fileRepository: repo,
    storageRouter: {
      isGDriveCacheModeEnabled: jest.fn(async () => true),
      upload,
      deleteRemoteObject,
    },
    downloadResources: { acquireUpstreamSlot },
    sourceRouter: { openSourceStream },
    gdriveCacheInflight: new Map<string, Promise<void>>(),
    gdriveCacheRepending: new Map<string, { localPath?: string; knownSize?: number }>(),
  });
  return { service, repo, upload, deleteRemoteObject, execute, setPayloads, acquireUpstreamSlot, release, openSourceStream };
}

describe('mirrorGDriveCache 状态机', () => {
  it('成功路径：抢占后上传写 ready，并清空重试字段', async () => {
    const { service, repo } = makeService();

    await service.mirrorGDriveCache('file-1');

    expect(repo.update).toHaveBeenCalledWith(
      { id: 'file-1', uploadVersion: 1 },
      expect.objectContaining({
        gdriveCacheStatus: 'ready',
        gdriveCacheAccountId: 'acc-gd-1',
        gdriveCacheObjectRef: 'gdrive-object-1',
        gdriveCacheAttempts: 0,
        gdriveCacheNextRetryAt: null,
      }),
    );
  });

  it('抢占抛错不外抛，并落成 failed + 退避（否则文件永久停在 none）', async () => {
    const { service, upload, setPayloads } = makeService({ claimThrows: true });

    await expect(service.mirrorGDriveCache('file-1')).resolves.toBeUndefined();

    expect(upload).not.toHaveBeenCalled();
    // claim 与 markFailed 都会走 UPDATE：必须有一条带 failed 状态与重试时间的写入
    expect(setPayloads.some((payload) => payload.gdriveCacheStatus === 'failed'
      && payload.gdriveCacheNextRetryAt instanceof Date)).toBe(true);
  });

  it('抢占未命中（其它执行者持租约）时直接返回，不上传也不记失败', async () => {
    const { service, upload, repo } = makeService({ claimAffected: 0 });

    await service.mirrorGDriveCache('file-1');

    expect(upload).not.toHaveBeenCalled();
    // 只有 claim 及其后可能的 lease 续期会走 createQueryBuilder；不应触发 update 写 ready
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('同一文件并发调用不会并行上传：后到的那次排队，等前一次结束再补跑', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let concurrent = 0;
    let maxConcurrent = 0;
    const { service, upload } = makeService({
      uploadImpl: async () => {
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        try {
          await gate;
          return { backendType: 'gdrive', accountId: 'acc-gd-1', objectRef: 'obj', size: 2048 };
        } finally {
          concurrent -= 1;
        }
      },
    });

    const first = service.mirrorGDriveCache('file-1');
    const second = service.mirrorGDriveCache('file-1');
    release();
    await Promise.all([first, second]);

    // 关键：绝不同时上传；后到的一次在首次结束后补跑（覆盖上传的新版本不会被丢弃）
    expect(maxConcurrent).toBe(1);
    expect(upload.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('上传失败：落 failed 并清空在飞标记，便于下轮重试', async () => {
    const { service, deleteRemoteObject } = makeService({
      uploadImpl: async () => { throw new Error('gdrive 503'); },
    });

    await service.mirrorGDriveCache('file-1');

    // 未拿到回执，不应尝试删远端
    expect(deleteRemoteObject).not.toHaveBeenCalled();
    const inflight = (service as unknown as { gdriveCacheInflight: Map<string, Promise<void>> }).gdriveCacheInflight;
    expect(inflight.has('file-1')).toBe(false);
  });

  it('调用方可传入 knownSize，避免重试路径重复查库', async () => {
    const { service, upload } = makeService({
      file: { size: 2048 },
    });

    await service.mirrorGDriveCache('file-1', { knownSize: 4096 });

    expect(upload).toHaveBeenCalledWith(expect.objectContaining({ knownLength: 4096 }));
  });

  it.each([
    ['扫描重试', {}],
    ['上传临时文件已清理', { localPath: join(__dirname, 'missing-upload.tmp') }],
  ])('%s：Telegram 回源按真实文件大小申请并释放一次上行租约', async (_label, options) => {
    const size = 5 * 1024 ** 3;
    const ctx = makeService({
      file: { size },
      uploadImpl: async ({ openStream }) => {
        for await (const chunk of openStream()) {
          expect(chunk).toEqual(Buffer.from('x'));
        }
        return { backendType: 'gdrive', accountId: 'acc-gd-1', objectRef: 'obj', size };
      },
    });
    ctx.openSourceStream.mockImplementationOnce(async () => {
      expect(ctx.acquireUpstreamSlot).toHaveBeenCalledTimes(1);
      expect(ctx.release).not.toHaveBeenCalled();
      return { stream: Readable.from([Buffer.from('x')]) };
    });

    await ctx.service.mirrorGDriveCache('file-1', options);

    expect(ctx.acquireUpstreamSlot).toHaveBeenCalledTimes(1);
    expect(ctx.acquireUpstreamSlot).toHaveBeenCalledWith(expect.objectContaining({ bytes: size }));
    expect(ctx.openSourceStream).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'file-1' }), size, { noCache: true, upstreamLeaseHeld: true },
    );
    expect(ctx.release).toHaveBeenCalledTimes(1);
    expect(ctx.repo.update).toHaveBeenCalledWith(
      { id: 'file-1', uploadVersion: 1 }, expect.objectContaining({ gdriveCacheStatus: 'ready' }),
    );
  });

  it('Telegram 开流失败仍归还上行租约，镜像进入退避重试', async () => {
    const ctx = makeService({
      uploadImpl: async ({ openStream }) => {
        for await (const _chunk of openStream()) {
          throw new Error('unexpected source data');
        }
        throw new Error('expected source failure');
      },
    });
    ctx.openSourceStream.mockRejectedValueOnce(new Error('source unavailable'));

    await ctx.service.mirrorGDriveCache('file-1');

    expect(ctx.release).toHaveBeenCalledTimes(1);
    expect(ctx.setPayloads).toContainEqual(expect.objectContaining({
      gdriveCacheStatus: 'failed',
      gdriveCacheLastError: 'source unavailable',
    }));
  });

  it('取消 Telegram 回源时销毁上游流并归还上行租约', async () => {
    const controller = new AbortController();
    const source = new PassThrough();
    source.write('x');
    const ctx = makeService({
      uploadImpl: async ({ openStream }) => {
        for await (const _chunk of openStream()) {
          controller.abort();
        }
        throw new Error('expected stream cancellation');
      },
    });
    ctx.openSourceStream.mockResolvedValueOnce({ stream: source });
    let finishRelease!: () => void;
    const released = new Promise<void>((resolve) => { finishRelease = resolve; });
    ctx.release.mockImplementation(finishRelease);

    await ctx.service.mirrorGDriveCache('file-1', { signal: controller.signal });
    await released;

    expect(source.destroyed).toBe(true);
    expect(ctx.release).toHaveBeenCalledTimes(1);
  });
});
