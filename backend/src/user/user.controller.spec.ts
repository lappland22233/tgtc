import { HttpException } from '@nestjs/common';
import { UserController } from './user.controller';

describe('UserController.changePassword 限流状态码', () => {
  it('触发限流时抛 429（与分享入口统一）而非 400', async () => {
    const userService = { changePassword: jest.fn() };
    const rateLimitService = {
      checkAndIncrement: jest.fn()
        .mockResolvedValueOnce({ allowed: false, waitMinutes: 2 })
        .mockResolvedValueOnce({ allowed: true, waitMinutes: 0 }),
    };
    const controller = new UserController(userService as any, rateLimitService as any);

    try {
      await controller.changePassword(
        { id: 'u-1' } as any,
        { oldPassword: 'old-pass', newPassword: 'new-pass' } as any,
        { headers: {}, ip: '127.0.0.1' } as any,
      );
      throw new Error('expected HttpException');
    } catch (error) {
      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(429);
      expect((error as HttpException).message).toContain('密码修改尝试过于频繁');
    }
    expect(userService.changePassword).not.toHaveBeenCalled();
  });

  it('未触发限流时正常调用密码修改', async () => {
    const userService = { changePassword: jest.fn().mockResolvedValue(undefined) };
    const rateLimitService = {
      checkAndIncrement: jest.fn().mockResolvedValue({ allowed: true, waitMinutes: 0 }),
    };
    const controller = new UserController(userService as any, rateLimitService as any);

    await expect(controller.changePassword(
      { id: 'u-1' } as any,
      { oldPassword: 'old-pass', newPassword: 'new-pass' } as any,
      { headers: {}, ip: '127.0.0.1' } as any,
    )).resolves.toEqual({ message: '密码修改成功' });
    expect(userService.changePassword).toHaveBeenCalledWith('u-1', 'old-pass', 'new-pass');
  });
});
