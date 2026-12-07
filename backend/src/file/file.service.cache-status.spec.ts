import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { FileService } from './file.service';
import { FileAccessType } from '../common/entities/file.entity';
import { UserRole } from '../common/entities/user.entity';

/**
 * cache-status 必须承认「远端副本可随机读」。
 *
 * 前端只在 `cached === true` 时才解除多段 Range 钳制
 * （usePreviewPoster: `coldLoad = status !== 'cached'`）。若远端副本 ready
 * 仍报 cold，则后端接通了真 Range 也拿不到浏览器发来的多段请求。
 */
const base = {
  id: 'f-cs-1',
  originalName: 'a.mp4',
  mimeType: 'video/mp4',
  size: 100,
  uploaderId: 'u-1',
  accessType: FileAccessType.PUBLIC,
  isDeleted: false,
  status: 'ready',
  uploadVersion: 1,
};
const user = { id: 'u-1', role: UserRole.USER, email: 'u@example.com' } as never;

function makeService(file: Record<string, unknown>, localCached: boolean) {
  const service = Object.create(FileService.prototype) as FileService;
  Object.assign(service, {
    logger: new Logger('CacheStatusSpec'),
    fileRepository: { findOne: jest.fn(async () => ({ ...file })) },
    storageRouter: {},
    fileCacheService: { getCachedPath: jest.fn(async () => (localCached ? '/tmp/x' : null)) },
    assertFileReadable: jest.fn(async () => undefined),
  });
  return service;
}

describe('cache-status 三态', () => {
  it('本地缓存命中 → cached', async () => {
    const service = makeService({ ...base, gdriveCacheStatus: 'none' }, true);
    await expect(service.getCacheStatus('f-cs-1', user)).resolves.toEqual({ status: 'cached', cached: true });
  });

  it('无本地缓存但远端副本 ready → remote（且 cached=true 解锁多段）', async () => {
    const service = makeService({
      ...base,
      gdriveCacheStatus: 'ready',
      gdriveCacheAccountId: 'acc-1',
      gdriveCacheObjectRef: 'obj-1',
    }, false);
    await expect(service.getCacheStatus('f-cs-1', user)).resolves.toEqual({ status: 'remote', cached: true });
  });

  it('正向对照：远端副本未就绪 → cold（不得误报可随机读）', async () => {
    const service = makeService({
      ...base,
      gdriveCacheStatus: 'pending',
      gdriveCacheAccountId: 'acc-1',
      gdriveCacheObjectRef: 'obj-1',
    }, false);
    await expect(service.getCacheStatus('f-cs-1', user)).resolves.toEqual({ status: 'cold', cached: false });
  });
});
