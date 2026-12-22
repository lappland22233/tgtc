import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { FileController } from './file.controller';
import { UserRole } from '../common/entities/user.entity';
import { DOWNLOAD_ERROR_CODES, DownloadResourceException } from './download-resource-coordinator.service';

describe('FileController.createDownloadTaskBatch', () => {
  const user = { id: 'user-1', role: UserRole.USER } as any;
  const readyA = {
    id: '11111111-1111-4111-8111-111111111111',
    originalName: 'a.bin',
    size: 10,
    uploadVersion: 1,
    status: 'ready',
  };
  const readyB = {
    id: '22222222-2222-4222-8222-222222222222',
    originalName: 'b.bin',
    size: 20,
    uploadVersion: 2,
    status: 'ready',
  };

  function makeController() {
    const fileService = { findOne: jest.fn() };
    const rateLimitService = {
      checkAndIncrement: jest.fn().mockResolvedValue({ allowed: true, waitMinutes: 1 }),
    };
    const configCacheService = {
      get: jest.fn(async (_key: string, fallback: string) => fallback),
    };
    const downloadTasks = {
      createDeferredBatch: jest.fn((inputs: Array<{ fileId: string }>) => ({
        batchId: 'batch-1',
        views: inputs.map((input, index) => ({
          taskId: `task-${index + 1}`,
          status: 'pending',
          fileId: input.fileId,
        })),
      })),
    };
    const fileCacheService = {
      downloadTaskRetentionMs: 900_000,
      isNoCacheMode: jest.fn(() => false),
    };
    const controller = new FileController(
      fileService as any,
      {} as any,
      rateLimitService as any,
      configCacheService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      downloadTasks as any,
      fileCacheService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    return { controller, fileService, rateLimitService, downloadTasks };
  }

  const req = { headers: {}, ip: '203.0.113.8' } as any;

  it('逐文件校验：不可读文件记为该项错误，其余文件进入 pending 批次', async () => {
    const { controller, fileService, downloadTasks } = makeController();
    fileService.findOne.mockImplementation(async (id: string) => {
      if (id === readyA.id) return readyA;
      throw new ForbiddenException('无权下载该文件');
    });

    const result = await controller.createDownloadTaskBatch(
      user,
      req,
      { fileIds: [readyA.id, readyB.id] },
    );

    expect(result.batchId).toBe('batch-1');
    expect(result.items).toEqual([
      expect.objectContaining({ fileId: readyA.id, taskId: 'task-1', status: 'pending' }),
      expect.objectContaining({
        fileId: readyB.id,
        status: 'error',
        errorCode: 'DOWNLOAD_FILE_UNAVAILABLE',
      }),
    ]);
    expect(downloadTasks.createDeferredBatch).toHaveBeenCalledTimes(1);
    expect(downloadTasks.createDeferredBatch.mock.calls[0][0]).toHaveLength(1);
  });

  it('全部文件不可下载时不创建批次', async () => {
    const { controller, fileService, downloadTasks } = makeController();
    fileService.findOne.mockRejectedValue(new BadRequestException('文件尚未就绪，暂时无法下载'));

    const result = await controller.createDownloadTaskBatch(user, req, { fileIds: [readyA.id] });
    expect(result).toEqual({
      batchId: null,
      items: [expect.objectContaining({ fileId: readyA.id, status: 'error' })],
    });
    expect(downloadTasks.createDeferredBatch).not.toHaveBeenCalled();
  });

  it('超过动态批大小时把服务端错误原样抛出', async () => {
    const { controller, fileService, downloadTasks } = makeController();
    fileService.findOne.mockImplementation(async (id: string) => (id === readyA.id ? readyA : readyB));
    downloadTasks.createDeferredBatch.mockImplementation(() => {
      throw new BadRequestException('单次批量下载最多 50 个文件');
    });

    await expect(controller.createDownloadTaskBatch(
      user,
      req,
      { fileIds: [readyA.id, readyB.id] },
    )).rejects.toThrow('单次批量下载最多 50 个文件');
  });

  it('批量创建计入一次下载入口限流', async () => {
    const { controller, fileService, rateLimitService } = makeController();
    fileService.findOne.mockResolvedValue(readyA);
    rateLimitService.checkAndIncrement.mockResolvedValue({ allowed: false, waitMinutes: 2 });

    await expect(controller.createDownloadTaskBatch(user, req, { fileIds: [readyA.id] }))
      .rejects.toBeInstanceOf(DownloadResourceException);
    try {
      await controller.createDownloadTaskBatch(user, req, { fileIds: [readyA.id] });
    } catch (error) {
      expect((error as DownloadResourceException).errorCode).toBe(DOWNLOAD_ERROR_CODES.RATE_LIMITED);
    }
  });
});
