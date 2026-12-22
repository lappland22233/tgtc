import { createHash } from 'crypto';
import { ShareController } from './share.controller';

/**
 * SEC-103 回归：分享密码校验的响应体不得再携带访问凭证。
 * 验证通过后的 access JWT 仅写入 HttpOnly `share_access` Cookie（C-02 路径不变），
 * 响应体不含任何令牌字段。
 */
describe('ShareController.verifyPassword（SEC-103）', () => {
  function makeController() {
    const shareService = {
      verifyPassword: jest.fn(),
    };
    const controller = new ShareController(
      shareService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    return { controller, shareService };
  }

  function makeRequest() {
    return { cookies: {}, headers: {}, ip: '203.0.113.7' } as any;
  }

  function makeResponse() {
    return { cookie: jest.fn() } as any;
  }

  it('验证成功后凭据仅写入 HttpOnly Cookie，响应体不再返回 accessJwt', async () => {
    const { controller, shareService } = makeController();
    shareService.verifyPassword.mockResolvedValue({ accessJwt: 'signed-access-jwt' });
    const res = makeResponse();

    const result = await controller.verifyPassword(
      'tok123456789',
      { password: 'correct-horse' } as any,
      makeRequest(),
      res,
    );

    // Cookie 下发路径保持不变（HttpOnly）
    expect(res.cookie).toHaveBeenCalledWith(
      'share_access',
      'signed-access-jwt',
      expect.objectContaining({ httpOnly: true }),
    );
    // 响应体不含访问凭证
    expect(result).not.toHaveProperty('accessJwt');
    expect(JSON.stringify(result)).not.toContain('signed-access-jwt');
    expect(result).toEqual({ verified: true });
  });
});

describe('ShareController.previewShareWithMediaTicket 限流键安全', () => {
  function makeController() {
    const shareService = {
      getSharePreviewStreamForMediaTicket: jest.fn(),
    };
    const rateLimitService = {
      checkAndIncrement: jest.fn().mockResolvedValue({ allowed: true, waitMinutes: 1 }),
    };
    const configCacheService = {
      get: jest.fn(async () => '60'),
    };
    const streamResponder = {
      send: jest.fn(),
      handleError: jest.fn(),
    };
    const mediaTicketService = {
      verify: jest.fn(),
    };
    const controller = new ShareController(
      shareService as any,
      {} as any,
      rateLimitService as any,
      configCacheService as any,
      streamResponder as any,
      mediaTicketService as any,
      {} as any,
    );
    return { controller, shareService, rateLimitService, streamResponder, mediaTicketService };
  }

  const req = () => ({ cookies: {}, headers: {}, ip: '203.0.113.7' }) as any;
  const res = () => ({} as any);

  it('随机非法 ticket 不会进入持久化限流键：只写固定每 IP 键，且先验签再限流', async () => {
    const { controller, mediaTicketService, rateLimitService, streamResponder } = makeController();
    mediaTicketService.verify.mockImplementation(() => {
      throw new Error('bad ticket');
    });

    await controller.previewShareWithMediaTicket('random-1', req(), res());
    await controller.previewShareWithMediaTicket('random-2', req(), res());

    expect(mediaTicketService.verify).toHaveBeenCalledTimes(2);
    expect(rateLimitService.checkAndIncrement).toHaveBeenCalledTimes(2);
    for (const call of rateLimitService.checkAndIncrement.mock.calls) {
      expect(call[0]).toBe('share_preview_ticket:203.0.113.7');
      expect(call[0]).not.toContain('random-');
    }
    expect(mediaTicketService.verify.mock.invocationCallOrder[0])
      .toBeLessThan(rateLimitService.checkAndIncrement.mock.invocationCallOrder[0]);
    expect(streamResponder.handleError).toHaveBeenCalled();
    expect(streamResponder.send).not.toHaveBeenCalled();
  });

  it('缺失 ticket 同样计入固定每 IP 键', async () => {
    const { controller, mediaTicketService, rateLimitService } = makeController();
    mediaTicketService.verify.mockImplementation(() => {
      throw new Error('missing ticket');
    });

    await controller.previewShareWithMediaTicket(undefined as any, req(), res());

    expect(mediaTicketService.verify).toHaveBeenCalledWith('');
    expect(rateLimitService.checkAndIncrement.mock.calls[0][0]).toBe('share_preview_ticket:203.0.113.7');
  });

  it('合法票据按票据摘要限流，不再使用固定失败键', async () => {
    const { controller, mediaTicketService, rateLimitService, shareService, streamResponder } = makeController();
    const ticket = 'valid.ticket.value';
    mediaTicketService.verify.mockReturnValue({
      scope: 'share', purpose: 'preview', subject: 'share-1', fileId: 'f1', uploadVersion: 1, nonce: 'n1',
    });
    shareService.getSharePreviewStreamForMediaTicket.mockRejectedValue(new Error('stream failed'));

    await controller.previewShareWithMediaTicket(ticket, req(), res());

    const expectedKey = `share_preview:203.0.113.7:${createHash('sha256').update(ticket).digest('hex')}`;
    expect(rateLimitService.checkAndIncrement).toHaveBeenCalledWith(
      expectedKey,
      'share_access',
      180,
      60_000,
      60_000,
    );
    expect(rateLimitService.checkAndIncrement).not.toHaveBeenCalledWith(
      'share_preview_ticket:203.0.113.7',
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(streamResponder.handleError).toHaveBeenCalled();
  });
});

describe('ShareController.assertShareRateLimit 结构化退避', () => {
  it('超限时 retryAfterMs 将 waitMinutes 按分钟换算为毫秒', async () => {
    const rateLimitService = {
      checkAndIncrement: jest.fn().mockResolvedValue({ allowed: false, waitMinutes: 2 }),
    };
    const configCacheService = { get: jest.fn(async () => '60') };
    const controller = new ShareController(
      { getSharePublicInfo: jest.fn() } as any,
      {} as any,
      rateLimitService as any,
      configCacheService as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const req = { cookies: {}, headers: {}, ip: '203.0.113.7', socket: { remoteAddress: '203.0.113.7' } } as any;

    await expect(controller.getSharePublicInfo('share-token-123', req)).rejects.toMatchObject({
      errorCode: 'DOWNLOAD_RATE_LIMITED',
      retryAfterMs: 120_000,
      status: 429,
    });
    const key = rateLimitService.checkAndIncrement.mock.calls[0][0] as string;
    expect(key).not.toContain('share-token-123');
    expect(key).toMatch(/^share:203\.0\.113\.7:[0-9a-f]{64}$/);
  });
});

describe('ShareController 批量任务访客 Cookie 滑动续期', () => {
  it('查询分享任务时用同一 visitor 值刷新 Cookie TTL', async () => {
    const shareService = {
      getUsableShareLink: jest.fn().mockResolvedValue({ id: 'link-1', password: null }),
      assertShareFileDownloadable: jest.fn(),
    };
    const downloadTasks = {
      claimPendingActivation: jest.fn().mockReturnValue('not-pending'),
      activate: jest.fn(),
      refresh: jest.fn().mockReturnValue({ taskId: 'task-1', status: 'pending' }),
      getTaskFileInfo: jest.fn().mockReturnValue({ fileId: 'f1' }),
    };
    const controller = new ShareController(
      shareService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      downloadTasks as any,
    );
    const visitor = 'v'.repeat(32);
    const req = { cookies: { share_visitor: visitor }, headers: {}, ip: '203.0.113.7' } as any;
    const res = { cookie: jest.fn() } as any;

    const result = await controller.getShareDownloadTask('share-token', 'task-1', req, res);

    expect(result).toMatchObject({ taskId: 'task-1', status: 'pending' });
    expect(res.cookie).toHaveBeenCalledWith(
      'share_visitor',
      visitor,
      expect.objectContaining({ httpOnly: true, maxAge: 5 * 60 * 1000 }),
    );
  });
});

describe('ShareController.createShareDownloadTasks', () => {
  const readyFile = {
    id: '11111111-1111-4111-8111-111111111111',
    originalName: 'ok.bin',
    size: 12,
    uploadVersion: 1,
  };

  function makeController() {
    const shareService = {
      getShareDownloadTaskTargets: jest.fn(),
    };
    const rateLimitService = {
      checkAndIncrement: jest.fn().mockResolvedValue({ allowed: true, waitMinutes: 1 }),
    };
    const configCacheService = {
      get: jest.fn(async (_key: string, fallback: string) => fallback),
    };
    const downloadTasks = {
      createDeferredBatch: jest.fn((inputs: Array<{ fileId: string }>) => ({
        batchId: 'share-batch-1',
        views: inputs.map((input, index) => ({
          taskId: `share-task-${index + 1}`,
          status: 'pending',
          fileId: input.fileId,
        })),
      })),
    };
    const controller = new ShareController(
      shareService as any,
      {} as any,
      rateLimitService as any,
      configCacheService as any,
      {} as any,
      {} as any,
      downloadTasks as any,
    );
    return { controller, shareService, downloadTasks };
  }

  const req = { cookies: {}, headers: {}, ip: '203.0.113.7' } as any;
  const res = { cookie: jest.fn() } as any;

  it('部分文件失败时仍为其余文件创建 pending 批次', async () => {
    const { controller, shareService, downloadTasks } = makeController();
    shareService.getShareDownloadTaskTargets.mockResolvedValue({
      link: { id: 'link-1' },
      files: [readyFile],
      items: [
        { fileId: readyFile.id, file: readyFile, status: 'pending' },
        {
          fileId: '22222222-2222-4222-8222-222222222222',
          status: 'error',
          errorCode: 'DOWNLOAD_FILE_UNAVAILABLE',
          message: '文件不属于此分享',
        },
      ],
    });

    const result = await controller.createShareDownloadTasks(
      'share-token',
      { fileIds: [readyFile.id, '22222222-2222-4222-8222-222222222222'] },
      req,
      res,
    );

    expect(result.batchId).toBe('share-batch-1');
    expect(result.items).toEqual([
      expect.objectContaining({ fileId: readyFile.id, taskId: 'share-task-1', status: 'pending' }),
      expect.objectContaining({
        fileId: '22222222-2222-4222-8222-222222222222',
        status: 'error',
      }),
    ]);
    expect(downloadTasks.createDeferredBatch.mock.calls[0][0]).toHaveLength(1);
  });

  it('全部文件不可下载时不创建批次', async () => {
    const { controller, shareService, downloadTasks } = makeController();
    shareService.getShareDownloadTaskTargets.mockResolvedValue({
      link: { id: 'link-1' },
      files: [],
      items: [{
        fileId: readyFile.id,
        status: 'error',
        errorCode: 'DOWNLOAD_FILE_UNAVAILABLE',
        message: '文件已被删除',
      }],
    });

    await expect(controller.createShareDownloadTasks(
      'share-token',
      { fileIds: [readyFile.id] },
      req,
      res,
    )).resolves.toEqual({
      batchId: null,
      items: [expect.objectContaining({ fileId: readyFile.id, status: 'error' })],
    });
    expect(downloadTasks.createDeferredBatch).not.toHaveBeenCalled();
  });
});
