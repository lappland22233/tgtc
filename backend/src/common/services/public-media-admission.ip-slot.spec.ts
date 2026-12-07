import { HttpException, HttpStatus } from '@nestjs/common';
import {
  PublicMediaAdmissionService,
  MEDIA_CONCURRENCY_PER_IP,
  PUBLIC_MEDIA_SMALL_FILE_THRESHOLD_BYTES,
} from './public-media-admission.service';

/**
 * A-13：per-IP 媒体并发计数原先放控制器模块级 Map，实例间串状态、测试无法隔离。
 * 迁入 admission 服务后必须保持三条语义：小文件免槽、大文件 per-IP 上限、release 幂等。
 */
describe('PublicMediaAdmissionService per-IP 并发槽（A-13）', () => {
  const ip = '198.51.100.7';

  it('小文件免槽：超过 per-IP 上限也不拒绝，且不计数', () => {
    const service = new PublicMediaAdmissionService();
    const slots = Array.from({ length: MEDIA_CONCURRENCY_PER_IP + 4 }, () =>
      service.acquireIpSlot(ip, PUBLIC_MEDIA_SMALL_FILE_THRESHOLD_BYTES - 1));
    expect(slots).toHaveLength(MEDIA_CONCURRENCY_PER_IP + 4);
    expect(service.getActiveIpConnections(ip)).toBe(0);
    slots.forEach((slot) => slot.release());
    expect(service.getActiveIpConnections(ip)).toBe(0);
  });

  it('恰好阈值字节即占槽，第 N+1 个请求 429', () => {
    const service = new PublicMediaAdmissionService();
    for (let i = 0; i < MEDIA_CONCURRENCY_PER_IP; i++) {
      service.acquireIpSlot(ip, PUBLIC_MEDIA_SMALL_FILE_THRESHOLD_BYTES);
    }
    expect(service.getActiveIpConnections(ip)).toBe(MEDIA_CONCURRENCY_PER_IP);
    expect(() => service.acquireIpSlot(ip, PUBLIC_MEDIA_SMALL_FILE_THRESHOLD_BYTES)).toThrow(HttpException);
    try {
      service.acquireIpSlot(ip, PUBLIC_MEDIA_SMALL_FILE_THRESHOLD_BYTES);
    } catch (error) {
      expect((error as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    }
  });

  it('release 幂等：重复释放不会把计数减成负数或误放他人槽位', () => {
    const service = new PublicMediaAdmissionService();
    const slot = service.acquireIpSlot(ip, PUBLIC_MEDIA_SMALL_FILE_THRESHOLD_BYTES);
    slot.release();
    slot.release();
    slot.release();
    expect(service.getActiveIpConnections(ip)).toBe(0);

    const other = service.acquireIpSlot(ip, PUBLIC_MEDIA_SMALL_FILE_THRESHOLD_BYTES);
    slot.release();
    expect(service.getActiveIpConnections(ip)).toBe(1);
    other.release();
  });

  it('不同 IP 各自独立计数，互不挤占', () => {
    const service = new PublicMediaAdmissionService();
    for (let i = 0; i < MEDIA_CONCURRENCY_PER_IP; i++) {
      service.acquireIpSlot(ip, PUBLIC_MEDIA_SMALL_FILE_THRESHOLD_BYTES);
    }
    expect(() => service.acquireIpSlot('203.0.113.9', PUBLIC_MEDIA_SMALL_FILE_THRESHOLD_BYTES)).not.toThrow();
    expect(service.getActiveIpConnections('203.0.113.9')).toBe(1);
  });

  it('实例之间不共享计数（模块级 Map 改实例字段的核心收益）', () => {
    const a = new PublicMediaAdmissionService();
    const b = new PublicMediaAdmissionService();
    for (let i = 0; i < MEDIA_CONCURRENCY_PER_IP; i++) {
      a.acquireIpSlot(ip, PUBLIC_MEDIA_SMALL_FILE_THRESHOLD_BYTES);
    }
    expect(b.getActiveIpConnections(ip)).toBe(0);
    expect(() => b.acquireIpSlot(ip, PUBLIC_MEDIA_SMALL_FILE_THRESHOLD_BYTES)).not.toThrow();
  });

  it('释放后槽位可被重新占用，无泄漏', () => {
    const service = new PublicMediaAdmissionService();
    for (let round = 0; round < 3; round++) {
      const slots = Array.from({ length: MEDIA_CONCURRENCY_PER_IP }, () =>
        service.acquireIpSlot(ip, PUBLIC_MEDIA_SMALL_FILE_THRESHOLD_BYTES));
      slots.forEach((slot) => slot.release());
      expect(service.getActiveIpConnections(ip)).toBe(0);
    }
  });
});