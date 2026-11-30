import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { Readable } from 'stream';
import { FileService } from './file.service';
import { FileAccessType } from '../common/entities/file.entity';
import { UserRole } from '../common/entities/user.entity';

/**
 * GDrive 缓存副本必须真正承接 Range 随机读。
 *
 * 远端驱动（GDrive/S3/WebDAV）原生支持 Range，是后端唯一能拿到真并行分段
 * 的入口。但它只在「下载」一条路径上接通过，预览/公开媒体/分享预览三条
 * 路径即使副本 ready 也仍从 Telegram 顺序回源——而视频播放走的正是预览。
 *
 * 本用例断言三条路径把 `range` 实参交给 storageRouter，并配正向对照：
 * 无副本时必须**不**调用 storageRouter（否则断言在两条实现下都成立）。
 */
const readyFile = {
  id: 'f-gd-1',
  originalName: 'a.mp4',
  mimeType: 'video/mp4',
  size: 100,
  uploaderId: 'u-1',
  accessType: FileAccessType.PUBLIC,
  isDeleted: false,
  status: 'ready',
  uploadVersion: 7,
  gdriveCacheStatus: 'ready',
  gdriveCacheAccountId: 'acc-gd-1',
  gdriveCacheObjectRef: 'obj-gd-1',
};

const user = { id: 'u-1', role: UserRole.USER, email: 'u@example.com' } as never;

function makeService(file: Record<string, unknown>) {
  const service = Object.create(FileService.prototype) as FileService;
  const openDownloadStream = jest.fn(async (_params: Record<string, unknown>) => ({
    stream: Readable.from([Buffer.from('x')]),
  }));
  Object.assign(service, {
    logger: new Logger('GDriveRangeSpec'),
    fileRepository: { findOne: jest.fn(async () => ({ ...file })) },
    accessLogRepository: { save: jest.fn(async () => ({ id: 'log-1' })) },
    storageRouter: { openDownloadStream },
    sourceRouter: { openSourceStream: jest.fn(async () => ({ stream: null, info: { file_size: 100 } })) },
    fileCacheService: {
      isNoCacheMode: jest.fn(() => false),
      getOrCacheRangeStream: jest.fn(async () => Readable.from([Buffer.from('y')])),
      releaseHandedOffDownloadReservation: jest.fn(),
    },
    assertFileReadable: jest.fn(async () => undefined),
    assertFileUsable: jest.fn(() => undefined),
    getPublicMediaFile: jest.fn(async () => ({ ...file })),
    createPublicMediaAccessLog: jest.fn(async () => 'log-2'),
    createSharePreviewAccessLog: jest.fn(async () => 'log-3'),
  });
  return { service, openDownloadStream };
}

const entries: Array<{ name: string; call: (s: FileService, range: string) => Promise<unknown> }> = [
  { name: '公开媒体', call: (s, r) => s.getPublicMediaStreamWithRange('f-gd-1', r, '1.2.3.4') },
  { name: '站内预览', call: (s, r) => s.getPreviewStreamWithRange('f-gd-1', user, r, '1.2.3.4') },
  { name: '分享预览', call: (s, r) => s.getSharePreviewStreamWithRange('f-gd-1', r, '1.2.3.4') },
];

describe.each(entries)('$name 走 GDrive 真 Range', ({ call }) => {
  it('副本 ready 时把 range 实参交给远端驱动', async () => {
    const { service, openDownloadStream } = makeService(readyFile);
    await call(service, 'bytes=10-19');

    expect(openDownloadStream).toHaveBeenCalledTimes(1);
    const params = openDownloadStream.mock.calls[0][0] as Record<string, unknown>;
    expect(params.backendType).toBe('gdrive');
    expect(params.accountId).toBe('acc-gd-1');
    expect(params.objectRef).toBe('obj-gd-1');
    expect(params.range).toEqual({ start: 10, end: 19 });
  });

  it('正向对照：副本未就绪时不得调用远端驱动', async () => {
    const { service, openDownloadStream } = makeService({
      ...readyFile,
      gdriveCacheStatus: 'pending',
      gdriveCacheAccountId: null,
      gdriveCacheObjectRef: null,
    });
    await call(service, 'bytes=10-19');
    expect(openDownloadStream).not.toHaveBeenCalled();
  });
});
