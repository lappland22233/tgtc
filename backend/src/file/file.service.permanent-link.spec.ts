import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { FileService } from './file.service';
import { FileAccessControlService } from './file-access-control.service';
import { FileAccessType } from '../common/entities/file.entity';
import { ShareLink, ShareLinkStatus, ShareTargetType } from '../common/entities/share-link.entity';
import { UserRole, type User } from '../common/entities/user.entity';

/**
 * 端到端回归：`createDownloadLink('permanent')` 之后，`/s/<fileId>` 必须真的可用。
 *
 * 这是原缺陷的**用户可见症状**：曾设过密码/次数限制的文件点「生成永久公开链接」，
 * 拿到的 url 走 legacy 链路仍命中旧约束。单测若只断言「File 表被清空」会在旧实现下
 * 通过（旧实现正是只改 File 表），因此这里断言的是 **ShareLink 权威侧**。
 */
const fileId = '44444444-4444-4444-8444-444444444444';
const owner = { id: 'u-owner', role: UserRole.USER } as User;

function makeHarness(file: Record<string, unknown>, legacy: Record<string, unknown> | null) {
  const fileRepo: any = {
    findOne: jest.fn(async () => ({ ...file })),
    update: jest.fn(async () => undefined),
  };
  const shareRepo: any = {
    findOne: jest.fn(async () => (legacy ? { ...legacy } : null)),
    update: jest.fn(async () => ({ affected: 1 })),
    create: jest.fn((x: Record<string, unknown>) => x),
    save: jest.fn(async (x: Record<string, unknown>) => x),
  };
  fileRepo.manager = {
    transaction: jest.fn(async (cb: (m: unknown) => Promise<unknown>) => cb({
      getRepository: (entity: unknown) => (entity === ShareLink ? shareRepo : fileRepo),
    })),
  };

  const accessControl = Object.create(FileAccessControlService.prototype) as FileAccessControlService;
  Object.assign(accessControl, { fileRepository: fileRepo, auditService: { log: jest.fn() } });
  (accessControl as any).legacyShareRepo = () => shareRepo;

  const service = Object.create(FileService.prototype) as FileService;
  Object.assign(service, {
    logger: new Logger('PermanentLinkSpec'),
    fileRepository: fileRepo,
    shareLinkRepository: shareRepo,
    accessControl,
    configService: { get: jest.fn(() => 'https://example.test') },
    auditService: { log: jest.fn() },
    assertFileWritable: jest.fn(() => undefined),
  });
  return { service, fileRepo, shareRepo, accessControl };
}

const constrainedFile = {
  id: fileId,
  uploaderId: owner.id,
  accessType: FileAccessType.PRIVATE,
  password: 'hashed-password',
  maxAccessCount: 5,
  currentAccessCount: 5,
  expiresIn: 12,
  expiresStartAt: new Date('2026-01-01T00:00:00Z'),
  isDeleted: false,
};

const constrainedLegacy = {
  id: 'share-legacy-1',
  token: fileId,
  targetType: ShareTargetType.FILE,
  targetId: fileId,
  password: 'hashed-password',
  maxAccessCount: 5,
  currentAccessCount: 5,
  expiresIn: 12,
  expiresStartAt: new Date('2026-01-01T00:00:00Z'),
  status: ShareLinkStatus.ACTIVE,
  isDeleted: false,
};

describe('createDownloadLink(permanent) 后 legacy 入口必须可用', () => {
  it('返回 token=fileId，且 ShareLink 权威侧的密码/次数/时效全部清空', async () => {
    const { service, shareRepo } = makeHarness(constrainedFile, constrainedLegacy);
    const result = await service.createDownloadLink(fileId, owner, 'permanent');

    expect(result.token).toBe(fileId);
    expect(result.expiresIn).toBeNull();
    expect(result.maxAccessCount).toBe(-1);
    expect(result.url).toContain(`/files/public/${fileId}`);

    // 关键断言：约束执行点读的是 ShareLink，必须不带任何旧约束
    const shareUpdate = shareRepo.update.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(shareUpdate).toBeDefined();
    expect(shareUpdate.password).toBeNull();
    expect(shareUpdate.maxAccessCount).toBe(-1);
    expect(shareUpdate.currentAccessCount).toBe(0);
    expect(shareUpdate.expiresIn).toBeNull();
    expect(shareUpdate.expiresStartAt).toBeNull();
    expect(shareUpdate.isDeleted).toBe(false);
  });

  it('正向对照：limit <= 0 的旧数据不再被误判为「次数已用尽」', async () => {
    // 历史脏数据形态：File 侧已干净，但 legacy 行仍带 maxAccessCount=5
    const cleanFile = {
      ...constrainedFile,
      accessType: FileAccessType.PUBLIC,
      password: null,
      maxAccessCount: -1,
      currentAccessCount: 0,
      expiresIn: null,
      expiresStartAt: null,
    };
    const { service, shareRepo } = makeHarness(cleanFile, constrainedLegacy);
    await service.createDownloadLink(fileId, owner, 'permanent');

    const shareUpdate = shareRepo.update.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(shareUpdate).toBeDefined();
    expect(shareUpdate.maxAccessCount).toBe(-1);
  });
});
