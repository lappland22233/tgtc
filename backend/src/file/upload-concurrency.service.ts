import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

/** G2-16：每用户并发上传数上限。防止单用户并发大量上传挤占带宽与磁盘。 */
export const UPLOAD_USER_CONCURRENCY_LIMIT = 3;

/**
 * 每用户并发上传准入。单实例内存计数，不跨进程共享（保守方案，避免引入分布式状态）。
 * 计数放实例字段而非模块级 Map：测试可独立构造，实例间不串状态。
 */
@Injectable()
export class UploadConcurrencyService {
  private readonly activeByUser = new Map<string, number>();

  acquire(userId: string): () => void {
    const current = this.activeByUser.get(userId) ?? 0;
    if (current >= UPLOAD_USER_CONCURRENCY_LIMIT) {
      throw new HttpException('上传并发过多，请等待现有上传完成', HttpStatus.TOO_MANY_REQUESTS);
    }
    this.activeByUser.set(userId, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.activeByUser.get(userId) ?? 1) - 1;
      if (remaining > 0) this.activeByUser.set(userId, remaining);
      else this.activeByUser.delete(userId);
    };
  }

  getActive(userId: string): number {
    return this.activeByUser.get(userId) ?? 0;
  }
}