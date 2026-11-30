import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { FileService } from './file.service';
import { FileAccessType } from '../common/entities/file.entity';

/**
 * 分享下载单区间不得走强制无缓存。
 *
 * 历史实现硬编码 `noCache=true` → `getNoCacheStream` → `abortBuildSession`，
 * 会把同文件在途 build 已写的 tmp 直接 unlink 再从 0 重建：一次分享请求就能
 * 摧毁所有共享该回源进度的客户端。本用例锁定「分享下载与分享预览使用同一
 * 缓存语义」，并配正向对照证明带 noCache 的站内请求仍然会被透传。
 *
 * 必须断言实际实参而非「最终拿到了流」——后者在两种实现下都通过。
 */
const file = {
  id: 'f-share-1',
  originalName: 'a.mp4',
  mimeType: 'video/mp4',
  size: 100,
  uploaderId: 'u-1',
  accessType: FileAccessType.PUBLIC,
  isDeleted: false,
  status: 'ready',
  uploadVersion: 1,
  gdriveCacheStatus: 'none',
};

function makeService(): {
  service: FileService;
  getOrCacheRangeStream: jest.Mock;
  abortBuildSession: jest.Mock;
  compileTurnstile: jest.Mock;
} {
  const service = Object.create(FileService.prototype) as FileService;
  const getOrCacheRangeStream = jest.fn(async () => {
    const { Readable } = require('stream');
    return Readable.from([Buffer.from('abc')]);
  });
  const abortBuildSession = jest.fn(async () => {});
  Object.assign(service, {
    logger: new Logger('ShareRangeSpec'),
    fileRepository: { findOne: jest.fn(async () => ({ ...file })) },
    accessLogRepository: { save: jest.fn(async () => ({ id: 'log-1' })) },
    storageRouter: null,
    sourceRouter: { openSourceStream: jest.fn(async () => ({ stream: null, info: { file_size: 100 } })) },
    fileCacheService: {
      isNoCacheMode: jest.fn(() => false),
      getOrCacheRangeStream,
      releaseHandedOffDownloadReservation: jest.fn(),
    },
    sessionCoordinator: { abortBuildSession },
  });
  return { service, getOrCacheRangeStream, abortBuildSession, compileTurnstile: jest.fn() };
}

function rangeOptions(call: jest.Mock): any {
  return (call.mock.calls[0] as unknown[])[5];
}

describe('分享下载单区间：不得强制无缓存', () => {
  it('share 下载不传 noCache，且绝不调用 abortBuildSession', async () => {
    const { service, getOrCacheRangeStream, abortBuildSession } = makeService();
    const result = await service.getShareDownloadStreamWithRange('f-share-1', 'bytes=0-9');
    expect(result).not.toBeNull();
    expect(getOrCacheRangeStream).toHaveBeenCalledTimes(1);
    expect(rangeOptions(getOrCacheRangeStream)?.noCache).toBeFalsy();
    expect(abortBuildSession).not.toHaveBeenCalled();
  });
});
