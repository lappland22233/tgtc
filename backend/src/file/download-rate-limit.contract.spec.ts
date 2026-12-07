import { HttpStatus } from '@nestjs/common';
import { DOWNLOAD_ERROR_CODES, DownloadResourceException } from './download-resource-coordinator.service';

/**
 * 下载入口限流必须可被客户端与运维同时识别。
 *
 * 历史实现抛裸 HttpException(429)：
 * - 客户端拿不到 Retry-After / X-Tgtc-Error-Code，IDM/aria2 会立即重连并持续加深锁定；
 * - 线上没有任何日志，无法把「被限流」与「回源慢」区分开。
 *
 * 本用例锁定响应契约（状态码 / 错误码 / Retry-After / body.errorCode），
 * 并配正向对照：普通回源拒绝的错误码不能被限流码污染。
 */
describe('下载入口限流错误契约', () => {
  it('429 携带 Retry-After 与 X-Tgtc-Error-Code，且 body 带 errorCode', () => {
    const error = new DownloadResourceException({
      status: HttpStatus.TOO_MANY_REQUESTS,
      errorCode: DOWNLOAD_ERROR_CODES.RATE_LIMITED,
      message: '下载过于频繁，请在 1 分钟后重试',
      scope: 'system',
      retryAfterMs: 60_000,
    });

    expect(error.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(error.errorCode).toBe(DOWNLOAD_ERROR_CODES.RATE_LIMITED);
    expect(error.retryAfterMs).toBe(60_000);

    const body = error.getResponse() as Record<string, unknown>;
    expect(body.errorCode).toBe(DOWNLOAD_ERROR_CODES.RATE_LIMITED);
    expect(body.code).toBe(DOWNLOAD_ERROR_CODES.RATE_LIMITED);
    expect(body.retryAfterMs).toBe(60_000);
  });

  it('正向对照：回源拥堵仍使用自己的错误码，不复用限流码', () => {
    const busy = new DownloadResourceException({
      status: HttpStatus.SERVICE_UNAVAILABLE,
      errorCode: DOWNLOAD_ERROR_CODES.SERVER_BUSY,
      message: '服务器繁忙',
      scope: 'upstream',
      retryAfterMs: 5_000,
    });
    expect(busy.errorCode).toBe(DOWNLOAD_ERROR_CODES.SERVER_BUSY);
    expect(busy.errorCode).not.toBe(DOWNLOAD_ERROR_CODES.RATE_LIMITED);
  });
});
