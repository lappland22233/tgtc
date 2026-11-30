import { HttpException, HttpStatus } from '@nestjs/common';
import { UploadConcurrencyService, UPLOAD_USER_CONCURRENCY_LIMIT } from './upload-concurrency.service';

/**
 * A-13：每用户并发上传计数原为控制器模块级 Map。迁入服务后语义必须不变：
 * 达上限 429、release 幂等、用户之间互不挤占。
 */
describe('UploadConcurrencyService（A-13）', () => {
  it('达到上限后拒绝，返回 429', () => {
    const service = new UploadConcurrencyService();
    for (let i = 0; i < UPLOAD_USER_CONCURRENCY_LIMIT; i++) service.acquire('u-1');
    expect(service.getActive('u-1')).toBe(UPLOAD_USER_CONCURRENCY_LIMIT);
    try {
      service.acquire('u-1');
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    }
  });

  it('release 幂等：重复释放不会释放他人名额', () => {
    const service = new UploadConcurrencyService();
    const first = service.acquire('u-1');
    const second = service.acquire('u-1');
    first();
    first();
    expect(service.getActive('u-1')).toBe(1);
    second();
    expect(service.getActive('u-1')).toBe(0);
  });

  it('不同用户各自独立计数', () => {
    const service = new UploadConcurrencyService();
    for (let i = 0; i < UPLOAD_USER_CONCURRENCY_LIMIT; i++) service.acquire('u-1');
    expect(() => service.acquire('u-2')).not.toThrow();
    expect(service.getActive('u-2')).toBe(1);
  });

  it('实例之间不共享计数', () => {
    const a = new UploadConcurrencyService();
    const b = new UploadConcurrencyService();
    for (let i = 0; i < UPLOAD_USER_CONCURRENCY_LIMIT; i++) a.acquire('u-1');
    expect(b.getActive('u-1')).toBe(0);
    expect(() => b.acquire('u-1')).not.toThrow();
  });

  it('释放后可重新占用，计数归零不留残留键', () => {
    const service = new UploadConcurrencyService();
    for (let round = 0; round < 3; round++) {
      const releases = Array.from({ length: UPLOAD_USER_CONCURRENCY_LIMIT }, () => service.acquire('u-1'));
      releases.forEach((release) => release());
      expect(service.getActive('u-1')).toBe(0);
    }
  });
});