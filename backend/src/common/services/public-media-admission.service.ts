import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

export interface PublicMediaAdmission {
  release(): void;
}

export const PUBLIC_MEDIA_MAX_CONCURRENT_RESPONSES = 128;

/** 严格小于 20MB 的图床资源不占 per-IP 并发槽 */
export const PUBLIC_MEDIA_SMALL_FILE_THRESHOLD_BYTES = 20_000_000;
/** 同 IP 最大并发媒体连接数（20MB 及以上） */
export const MEDIA_CONCURRENCY_PER_IP = 4;

/**
 * Process-wide upper bound for public media responses. Per-IP limits alone do not
 * bound slow responses, and rate limits can be crossed over multiple windows.
 */
@Injectable()
export class PublicMediaAdmissionService {
  private activeResponses = 0;
  private readonly activeByIp = new Map<string, number>();

  acquire(): PublicMediaAdmission {
    if (this.activeResponses >= PUBLIC_MEDIA_MAX_CONCURRENT_RESPONSES) {
      throw new HttpException(
        {
          statusCode: HttpStatus.SERVICE_UNAVAILABLE,
          code: 'PUBLIC_MEDIA_CAPACITY_EXHAUSTED',
          message: '公开媒体连接繁忙，请稍后重试',
        },
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    this.activeResponses += 1;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.activeResponses = Math.max(0, this.activeResponses - 1);
      },
    };
  }

  getActiveResponses(): number {
    return this.activeResponses;
  }

  /**
   * per-IP 并发槽。小文件免槽（图床场景高频短请求），大文件占槽防刷带宽。
   * 免槽时返回的 release 是幂等空操作，调用方无需分支。
   */
  acquireIpSlot(ip: string, sizeBytes: number): PublicMediaAdmission {
    if (sizeBytes < PUBLIC_MEDIA_SMALL_FILE_THRESHOLD_BYTES) return { release: () => {} };

    const current = this.activeByIp.get(ip) ?? 0;
    if (current >= MEDIA_CONCURRENCY_PER_IP) {
      throw new HttpException('媒体并发连接过多，请稍后再试', HttpStatus.TOO_MANY_REQUESTS);
    }
    this.activeByIp.set(ip, current + 1);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        const remaining = Math.max(0, (this.activeByIp.get(ip) ?? 0) - 1);
        if (remaining > 0) this.activeByIp.set(ip, remaining);
        else this.activeByIp.delete(ip);
      },
    };
  }

  getActiveIpConnections(ip: string): number {
    return this.activeByIp.get(ip) ?? 0;
  }
}
