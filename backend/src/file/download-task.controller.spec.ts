import { DownloadTaskController } from './download-task.controller';
import { DOWNLOAD_ERROR_CODES, DownloadResourceException } from './download-resource-coordinator.service';

describe('DownloadTaskController.activateTask', () => {
  const user = { id: 'user-1' } as any;
  const req = { headers: {}, ip: '203.0.113.9' } as any;

  function makeController() {
    const downloadTasks = {
      claimPendingActivation: jest.fn(),
      refresh: jest.fn(),
      activate: jest.fn(),
      releaseActivationClaim: jest.fn(),
    };
    const rateLimitService = {
      checkAndIncrement: jest.fn().mockResolvedValue({ allowed: true, waitMinutes: 1 }),
    };
    const configCacheService = {
      get: jest.fn(async (_key: string, fallback: string) => fallback),
    };
    const controller = new DownloadTaskController(
      downloadTasks as any,
      rateLimitService as any,
      configCacheService as any,
    );
    return { controller, downloadTasks, rateLimitService };
  }

  it('仅真实 pending 激活计一次入口限流', async () => {
    const { controller, downloadTasks, rateLimitService } = makeController();
    downloadTasks.claimPendingActivation.mockReturnValue('claimed');
    downloadTasks.activate.mockReturnValue({ taskId: 'task-1', status: 'streamable' });

    await expect(controller.activateTask('task-1', user, req)).resolves.toEqual({
      taskId: 'task-1',
      status: 'streamable',
    });
    expect(rateLimitService.checkAndIncrement).toHaveBeenCalledTimes(1);
    expect(downloadTasks.releaseActivationClaim).toHaveBeenCalledWith('task-1');
  });

  it('重复激活不计费', async () => {
    const { controller, downloadTasks, rateLimitService } = makeController();
    downloadTasks.claimPendingActivation.mockReturnValue('not-pending');
    downloadTasks.activate.mockReturnValue({ taskId: 'task-1', status: 'streamable' });

    await controller.activateTask('task-1', user, req);
    expect(rateLimitService.checkAndIncrement).not.toHaveBeenCalled();
  });

  it('激活限流返回 RATE_LIMITED', async () => {
    const { controller, downloadTasks, rateLimitService } = makeController();
    downloadTasks.claimPendingActivation.mockReturnValue('claimed');
    rateLimitService.checkAndIncrement.mockResolvedValue({ allowed: false, waitMinutes: 1 });

    await expect(controller.activateTask('task-1', user, req)).rejects.toBeInstanceOf(DownloadResourceException);
    try {
      downloadTasks.claimPendingActivation.mockReturnValue('claimed');
      await controller.activateTask('task-1', user, req);
    } catch (error) {
      expect((error as DownloadResourceException).errorCode).toBe(DOWNLOAD_ERROR_CODES.RATE_LIMITED);
    }
    expect(downloadTasks.activate).not.toHaveBeenCalled();
    expect(downloadTasks.releaseActivationClaim).toHaveBeenCalled();
  });
});
