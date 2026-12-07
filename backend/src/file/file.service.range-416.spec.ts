import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { FileService } from './file.service';
import { RangeNotSatisfiableException } from './file-utils';
import { FileAccessType } from '../common/entities/file.entity';
import { UserRole } from '../common/entities/user.entity';

/**
 * A-16：五个 Range 入口的「非法/越界统一 416」出口收敛到 parseRangeOr416。
 * 本用例锁定三条不变量：
 * 1) 语法错误 / 越界 / 多段 Range 一律 416，绝不静默回退 200（否则客户端按完整长度解析出错）；
 * 2) If-Range 不匹配优先返回 null（由控制器发 200），优先级高于 416；
 * 3) 各入口的授权/processing 顺序不受收敛影响——这里只替换取文件的前置步骤。
 */

const file = {
  id: 'f-1',
  originalName: 'a.mp4',
  mimeType: 'video/mp4',
  size: 100,
  uploaderId: 'u-1',
  accessType: FileAccessType.PUBLIC,
  isDeleted: false,
  status: 'ready',
  uploadVersion: 1,
  password: null,
  maxAccessCount: -1,
  expiresIn: null,
  expiresStartAt: null,
};

const user = { id: 'u-1', role: UserRole.USER, email: 'u@example.com' } as any;

function makeService() {
  const service = Object.create(FileService.prototype) as FileService;
  Object.assign(service, {
    logger: new Logger('FileService'),
    fileRepository: { findOne: jest.fn(async () => file) },
    fileCacheService: { isNoCacheMode: jest.fn(() => false) },
    // 只隔离「取文件 + 授权」前置步骤，Range 解析与 416 判定走真实实现
    getPublicMediaFile: jest.fn(async () => file),
    assertFileReadable: jest.fn(async () => undefined),
    assertFileUsable: jest.fn(() => undefined),
  });
  return service as any;
}

const entries: Array<{ name: string; call: (s: any, range: string, ifRange?: string) => Promise<unknown> }> = [
  {
    name: 'getPublicMediaStreamWithRange',
    call: (s, range, ifRange) => s.getPublicMediaStreamWithRange('f-1', range, '1.2.3.4', ifRange),
  },
  {
    name: 'getPreviewStreamWithRange',
    call: (s, range, ifRange) => s.getPreviewStreamWithRange('f-1', user, range, '1.2.3.4', ifRange),
  },
  {
    name: 'getSharePreviewStreamWithRange',
    call: (s, range, ifRange) => s.getSharePreviewStreamWithRange('f-1', range, '1.2.3.4', ifRange),
  },
];

describe.each(entries)('A-16 $name 的 416 出口', ({ call }) => {
  it.each([
    ['语法错误', 'bytes=abc'],
    ['起点越界', 'bytes=500-600'],
    ['多段 Range', 'bytes=0-9,20-29'],
    ['单位不支持', 'items=0-9'],
  ])('%s 抛 416 而非回退 200', async (_label, range) => {
    const service = makeService();
    await expect(call(service, range)).rejects.toBeInstanceOf(RangeNotSatisfiableException);
  });

  it('416 携带完整长度，供控制器生成正确的 Content-Range', async () => {
    const service = makeService();
    await expect(call(service, 'bytes=500-600')).rejects.toMatchObject({ total: 100 });
  });

  it('If-Range 不匹配优先返回 null（200 全量），不抛 416', async () => {
    const service = makeService();
    await expect(call(service, 'bytes=500-600', '"stale-etag"')).resolves.toBeNull();
  });
});