import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import * as path from 'path';

// Node 24 的 fs.statSync 是不可配置属性，jest.spyOn 无法改写；
// 只能在模块层替换，才能证明热路径确实不再触碰同步 stat。
jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  return { ...actual, statSync: jest.fn(actual.statSync) };
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const fs = require('fs') as typeof import('fs');

import { FileCacheService } from './file-cache.service';

/**
 * C-10：缓存命中判定原先在请求热路径上 statSync，阻塞事件循环。
 * 异步 getCachedPath 必须零同步 stat；同步变体只留给本身是同步契约的调用方。
 */
describe('FileCacheService 命中路径的同步 stat 隔离（C-10）', () => {
  let cwd: string;
  let service: FileCacheService;
  const fileId = '22222222-2222-4222-8222-222222222222';
  const statSyncMock = fs.statSync as unknown as jest.Mock;

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(tmpdir(), 'cache-async-stat-'));
    await mkdir(path.join(cwd, 'tmp', 'Cache'), { recursive: true });
    jest.spyOn(process, 'cwd').mockReturnValue(cwd);
    service = new FileCacheService({ get: jest.fn((_key: string, fallback: string) => fallback) } as any);
    await writeFile(path.join(cwd, 'tmp', 'Cache', fileId), Buffer.from('abcdef'));
    statSyncMock.mockClear();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(cwd, { recursive: true, force: true });
  });

  it('异步 getCachedPath 命中时不调用 statSync', async () => {
    const cachePath = path.join(cwd, 'tmp', 'Cache', fileId);
    expect(await service.getCachedPath(fileId, 6)).toBe(cachePath);
    expect(statSyncMock).not.toHaveBeenCalled();
  });

  it('正向对照：同步变体确实调用 statSync（否则上一条断言是假阳性）', () => {
    const cachePath = path.join(cwd, 'tmp', 'Cache', fileId);
    expect(service.getCachedPathSync(fileId, 6)).toBe(cachePath);
    expect(statSyncMock).toHaveBeenCalled();
  });

  it('未命中与大小不符两条分支同样不走同步 stat', async () => {
    expect(await service.getCachedPath('33333333-3333-4333-8333-333333333333', 6)).toBeNull();
    expect(await service.getCachedPath(fileId, 999)).toBeNull();
    expect(statSyncMock).not.toHaveBeenCalled();
  });
});