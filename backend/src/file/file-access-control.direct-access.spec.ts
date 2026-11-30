import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { FileAccessControlService } from './file-access-control.service';
import { FileAccessType } from '../common/entities/file.entity';
import { ShareTargetType } from '../common/entities/share-link.entity';

/**
 * 公开直链/媒体入口必须按**权威侧**判定约束。
 *
 * 事故链路：`PATCH /shares/:id` 可以给 legacy 行（token = 文件 ID）设密码
 * （`listMyShares` 不过滤 legacy 行，且其 `creatorId = file.uploaderId`）。
 * 而 `getPublicFileContentStreamWithAccess` / `getPublicMediaFile` 历史上只读
 * File 镜像 —— `/s/<id>` 会要求密码，公开直链却零凭据可取字节。
 *
 * 本用例锁定：只要权威侧带任意约束，两个直链入口一律拒绝；无约束则放行，
 * 且**不得**为无约束文件凭空物化分享行。
 */
const fileId = '55555555-5555-4555-8555-555555555555';

function makeService(legacy: Record<string, unknown> | null) {
  const shareRepo: any = { findOne: jest.fn(async () => (legacy ? { ...legacy } : null)) };
  const service = Object.create(FileAccessControlService.prototype) as FileAccessControlService;
  (service as any).legacyShareRepo = () => shareRepo;
  return { service, shareRepo };
}

const publicFile = {
  id: fileId,
  uploaderId: 'u-owner',
  accessType: FileAccessType.PUBLIC,
  // File 镜像刻意保持干净：这正是历史写入路径造成的失真形态
  password: null,
  maxAccessCount: -1,
  expiresIn: null,
  expiresStartAt: null,
} as never;

function legacy(overrides: Record<string, unknown> = {}) {
  return {
    id: 'share-legacy',
    token: fileId,
    targetType: ShareTargetType.FILE,
    targetId: fileId,
    password: null,
    maxAccessCount: -1,
    expiresIn: null,
    expiresStartAt: null,
    ...overrides,
  };
}

describe('rejectIfConstrainedForDirectAccess', () => {
  it('权威侧设了密码时拒绝直链（File 镜像干净也不得放行）', async () => {
    const { service } = makeService(legacy({ password: '$2b$hashed' }));
    await expect(service.rejectIfConstrainedForDirectAccess(publicFile)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('权威侧设了次数限制时拒绝直链', async () => {
    const { service } = makeService(legacy({ maxAccessCount: 5, currentAccessCount: 0 }));
    await expect(service.rejectIfConstrainedForDirectAccess(publicFile)).rejects.toThrow(/次数或有效期/);
  });

  it('权威侧设了有效期时拒绝直链', async () => {
    const { service } = makeService(legacy({ expiresIn: 12, expiresStartAt: new Date() }));
    await expect(service.rejectIfConstrainedForDirectAccess(publicFile)).rejects.toThrow(/次数或有效期/);
  });

  it('正向对照：两侧都无约束时放行', async () => {
    const { service } = makeService(legacy());
    await expect(service.rejectIfConstrainedForDirectAccess(publicFile)).resolves.toBeUndefined();
  });

  it('正向对照：无 legacy 行时放行（不为无约束文件物化分享行）', async () => {
    const { service, shareRepo } = makeService(null);
    await expect(service.rejectIfConstrainedForDirectAccess(publicFile)).resolves.toBeUndefined();
    // 只读查询，不得产生任何写入
    expect(Object.keys(shareRepo)).toEqual(['findOne']);
  });

  it('maxAccessCount=0 视为不限次数（与 enforceAccessConstraints 同口径）', async () => {
    const { service } = makeService(legacy({ maxAccessCount: 0 }));
    await expect(service.rejectIfConstrainedForDirectAccess(publicFile)).resolves.toBeUndefined();
  });
});
