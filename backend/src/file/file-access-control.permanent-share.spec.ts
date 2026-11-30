import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';
import { FileAccessControlService } from './file-access-control.service';
import { FileAccessType } from '../common/entities/file.entity';
import {
  ShareLink,
  ShareLinkStatus,
  ShareTargetType,
} from '../common/entities/share-link.entity';
import { UserRole, type User } from '../common/entities/user.entity';

/**
 * 「生成永久公开链接」必须清空**权威侧**约束。
 *
 * 事故背景：约束的执行点（`assertShareUsable`、`enforceAccessConstraints`）只读
 * legacy ShareLink（token = 文件 ID），而 `createDownloadLink('permanent')` 历史实现
 * 只更新 File 表就返回 `token: id`。于是曾设过密码/次数/时效的文件，用户点
 * 「生成永久公开链接」后拿到的 /s/<fileId> 仍会索要密码或报「次数已用尽」。
 *
 * 本用例锁定四条不变量：
 * 1) 两侧（File 镜像 + ShareLink 权威）同事务清空；
 * 2) 判定取并集——File 已干净但 legacy 行仍带约束时也必须清（否则缺陷自我维持）；
 * 3) 软删的 legacy 行要一并恢复，否则 302 后的 /s/<id> 仍然 404；
 * 4) 已经干净且公开的文件不重复写库，也不凭空物化分享行。
 */
const fileId = '33333333-3333-4333-8333-333333333333';
const owner = { id: 'u-owner', role: UserRole.USER } as User;

function makeHarness(file: Record<string, unknown>, legacy: Record<string, unknown> | null) {
  const updateCalls: Array<{ entity: unknown; patch: Record<string, unknown> }> = [];
  const fileRepo: any = {
    findOne: jest.fn(async () => ({ ...file })),
    update: jest.fn(async () => undefined),
  };
  const shareRepo: any = {
    findOne: jest.fn(async () => (legacy ? { ...legacy } : null)),
    update: jest.fn(async () => ({ affected: 1 })),
  };
  fileRepo.manager = {
    transaction: jest.fn(async (cb: (m: unknown) => Promise<unknown>) => cb({
      getRepository: (entity: unknown) => {
        if (entity === ShareLink) {
          updateCalls.push({ entity, patch: {} });
          return {
            update: async (_where: unknown, patch: Record<string, unknown>) => {
              updateCalls[updateCalls.length - 1].patch = patch;
              return { affected: 1 };
            },
          };
        }
        updateCalls.push({ entity, patch: {} });
        return {
          update: async (_id: unknown, patch: Record<string, unknown>) => {
            updateCalls[updateCalls.length - 1].patch = patch;
            return { affected: 1 };
          },
        };
      },
    })),
  };
  fileRepo.manager.getRepository = (entity: unknown) => (entity === ShareLink ? shareRepo : fileRepo);

  const service = Object.create(FileAccessControlService.prototype) as FileAccessControlService;
  Object.assign(service, {
    fileRepository: fileRepo,
    auditService: { log: jest.fn() },
  });
  (service as any).legacyShareRepo = () => shareRepo;
  return { service, fileRepo, shareRepo, updateCalls };
}

const baseFile = {
  id: fileId,
  uploaderId: owner.id,
  accessType: FileAccessType.PRIVATE,
  password: 'hashed',
  maxAccessCount: 3,
  currentAccessCount: 2,
  expiresIn: 24,
  expiresStartAt: new Date('2026-01-01T00:00:00Z'),
};

function legacyRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'share-legacy',
    token: fileId,
    targetType: ShareTargetType.FILE,
    targetId: fileId,
    password: 'hashed',
    maxAccessCount: 3,
    currentAccessCount: 2,
    expiresIn: 24,
    expiresStartAt: new Date('2026-01-01T00:00:00Z'),
    status: ShareLinkStatus.ACTIVE,
    isDeleted: false,
    ...overrides,
  };
}

function patchesFor(updateCalls: Array<{ entity: unknown; patch: Record<string, unknown> }>) {
  const filePatch = updateCalls.find(c => c.entity !== ShareLink)?.patch ?? {};
  const sharePatch = updateCalls.find(c => c.entity === ShareLink)?.patch;
  return { filePatch, sharePatch };
}

describe('makePublicWithClearedConstraints', () => {
  it('两侧同事务清空：File 与 legacy ShareLink 都失去密码/次数/时效', async () => {
    const { service, updateCalls } = makeHarness(baseFile, legacyRow());
    const result = await service.makePublicWithClearedConstraints(fileId, owner);

    expect(result.clearedConstraints).toBe(true);
    const { filePatch, sharePatch } = patchesFor(updateCalls);
    expect(filePatch).toMatchObject({
      accessType: FileAccessType.PUBLIC,
      password: null,
      maxAccessCount: -1,
      currentAccessCount: 0,
      expiresIn: null,
      expiresStartAt: null,
    });
    expect(sharePatch).toBeDefined();
    expect(sharePatch).toMatchObject({
      password: null,
      maxAccessCount: -1,
      currentAccessCount: 0,
      expiresIn: null,
      expiresStartAt: null,
      status: ShareLinkStatus.ACTIVE,
      isDeleted: false,
    });
  });

  it('判定取并集：File 已干净但 legacy 行仍带约束时也要清（否则缺陷自我维持）', async () => {
    const cleanFile = {
      ...baseFile,
      accessType: FileAccessType.PUBLIC,
      password: null,
      maxAccessCount: -1,
      currentAccessCount: 0,
      expiresIn: null,
      expiresStartAt: null,
    };
    const { service, updateCalls } = makeHarness(cleanFile, legacyRow());
    const result = await service.makePublicWithClearedConstraints(fileId, owner);

    expect(result.clearedConstraints).toBe(true);
    const { sharePatch } = patchesFor(updateCalls);
    expect(sharePatch).toMatchObject({ password: null, maxAccessCount: -1, expiresIn: null });
  });

  it('软删的 legacy 行必须恢复，否则 /s/<id> 仍然 404', async () => {
    const softDeleted = legacyRow({
      isDeleted: true,
      status: ShareLinkStatus.DISABLED,
      password: null,
      maxAccessCount: -1,
      expiresIn: null,
      expiresStartAt: null,
    });
    const { service, updateCalls } = makeHarness(baseFile, softDeleted);
    await service.makePublicWithClearedConstraints(fileId, owner);

    const { sharePatch } = patchesFor(updateCalls);
    expect(sharePatch).toMatchObject({ isDeleted: false, status: ShareLinkStatus.ACTIVE });
  });

  it('正向对照：已公开且两侧都干净时不写库（不凭空物化分享行）', async () => {
    const cleanFile = {
      ...baseFile,
      accessType: FileAccessType.PUBLIC,
      password: null,
      maxAccessCount: -1,
      currentAccessCount: 0,
      expiresIn: null,
      expiresStartAt: null,
    };
    const cleanLegacy = legacyRow({
      password: null,
      maxAccessCount: -1,
      expiresIn: null,
      expiresStartAt: null,
    });
    const { service, updateCalls, fileRepo } = makeHarness(cleanFile, cleanLegacy);
    const result = await service.makePublicWithClearedConstraints(fileId, owner);

    expect(result.clearedConstraints).toBe(false);
    expect(updateCalls).toHaveLength(0);
    expect(fileRepo.update).not.toHaveBeenCalled();
  });

  it('无 legacy 行时只清 File 镜像，不创建分享行', async () => {
    const { service, updateCalls } = makeHarness(baseFile, null);
    const result = await service.makePublicWithClearedConstraints(fileId, owner);

    expect(result.clearedConstraints).toBe(true);
    const { filePatch } = patchesFor(updateCalls);
    expect(filePatch).toMatchObject({ accessType: FileAccessType.PUBLIC });
    // 事务内只有 File 一次写入
    expect(updateCalls.filter(c => c.entity === ShareLink)).toHaveLength(0);
  });

  it('非所有者且非管理员被拒绝', async () => {
    const { service } = makeHarness(baseFile, legacyRow());
    const stranger = { id: 'u-other', role: UserRole.USER } as User;
    await expect(service.makePublicWithClearedConstraints(fileId, stranger)).rejects.toBeInstanceOf(
      (await import('@nestjs/common')).ForbiddenException,
    );
  });

  it('文件不存在抛 404', async () => {
    const { service } = makeHarness(baseFile, legacyRow());
    (service as any).fileRepository.findOne = jest.fn(async () => null);
    await expect(service.makePublicWithClearedConstraints(fileId, owner)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
