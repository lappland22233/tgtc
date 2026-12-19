import { GlobalExceptionFilter } from './http-exception.filter';
import { ForbiddenException, HttpException, HttpStatus } from '@nestjs/common';

describe('GlobalExceptionFilter', () => {
  let filter: GlobalExceptionFilter;
  let res: any;
  let req: any;
  let host: any;

  const makeResponse = (headersSent: boolean) => {
    const r: any = {
      headersSent,
      writableEnded: false,
      destroyed: false,
      end: jest.fn(),
      destroy: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      send: jest.fn(),
      setHeader: jest.fn(),
    };
    return r;
  };

  beforeEach(() => {
    filter = new GlobalExceptionFilter();
    req = { method: 'GET', originalUrl: '/api/foo', url: '/api/foo' };
    res = makeResponse(false);
    host = {
      switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }),
    };
  });

  it('G9-08: when headersSent, ends the response instead of leaving connection hanging', () => {
    res.headersSent = true;
    res.writableEnded = false;
    filter.catch(new Error('boom'), host);
    expect(res.end).toHaveBeenCalled();
    expect(res.destroy).not.toHaveBeenCalled();
  });

  it('G9-08: destroys the response when it is not writable (already ended)', () => {
    res.headersSent = true;
    res.writableEnded = true;
    filter.catch(new Error('boom'), host);
    expect(res.end).not.toHaveBeenCalled();
    expect(res.destroy).not.toHaveBeenCalled(); // writableEnded -> early return
  });

  it('G9-09: thrown non-Error value produces 500 + requestId + logs String(exception)', () => {
    const loggerSpy = jest.spyOn((filter as any).logger, 'error').mockImplementation(() => {});
    filter.catch('plain string thrown', host);
    expect(res.status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 500, data: null }));
    expect(res.setHeader).toHaveBeenCalledWith('X-Request-Id', expect.any(String));
    const logged = loggerSpy.mock.calls.map((c) => c[0]).join(' ');
    expect(logged).toContain('非 Error 异常');
    expect(logged).toContain('plain string thrown');
    loggerSpy.mockRestore();
  });

  it('returns 4xx message for client HttpException', () => {
    const ex = new HttpException('bad input', HttpStatus.BAD_REQUEST);
    filter.catch(ex, host);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ message: 'bad input', data: null }));
  });

  it('preserves strict upload budget retry metadata in response headers and body', () => {
    const ex = new HttpException(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        // 上传磁盘预算同时写 code 与 errorCode，两者同值：业务码不得依赖顶层数字 code
        code: 'UPLOAD_DISK_BUDGET_BUSY',
        errorCode: 'UPLOAD_DISK_BUDGET_BUSY',
        retryAfterMs: 5000,
        message: '服务器正在依次处理另一份大文件，本文件已自动排队，请保持页面打开',
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
    filter.catch(ex, host);

    expect(res.status).toHaveBeenCalledWith(HttpStatus.TOO_MANY_REQUESTS);
    expect(res.setHeader).toHaveBeenCalledWith('X-Tgtc-Error-Code', 'UPLOAD_DISK_BUDGET_BUSY');
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '5');
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      code: 429,
      data: null,
      errorCode: 'UPLOAD_DISK_BUDGET_BUSY',
      retryAfterMs: 5000,
      message: '服务器正在依次处理另一份大文件，本文件已自动排队，请保持页面打开',
    }));
  });

  it('prefers errorCode over legacy code when both are present', () => {
    const ex = new HttpException(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        code: 'LEGACY_BUSINESS_CODE',
        errorCode: 'PRIMARY_BUSINESS_CODE',
        retryAfterMs: 3000,
        message: '双写优先级',
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
    filter.catch(ex, host);

    expect(res.setHeader).toHaveBeenCalledWith('X-Tgtc-Error-Code', 'PRIMARY_BUSINESS_CODE');
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '3');
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ errorCode: 'PRIMARY_BUSINESS_CODE' }));
  });

  it('returns generic 500 + requestId for 5xx HttpException without leaking message', () => {
    const loggerSpy = jest.spyOn((filter as any).logger, 'error').mockImplementation(() => {});
    const ex = new HttpException('internal path /etc/secrets', HttpStatus.INTERNAL_SERVER_ERROR);
    filter.catch(ex, host);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ message: '服务器内部错误', data: null }));
    // 内部细节只进服务端日志
    expect(loggerSpy.mock.calls.map((c) => c[0]).join(' ')).toContain('/etc/secrets');
    loggerSpy.mockRestore();
  });

  it('页面域非 API 路径（含未知/扫描路径）返回 404 HTML 错误页而非 JSON', () => {
    req = { method: 'GET', originalUrl: '/wp-admin', url: '/wp-admin', headers: { accept: '*/*' } };
    const ex = new HttpException('Cannot GET /wp-admin', HttpStatus.NOT_FOUND);
    filter.catch(ex, host);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).not.toHaveBeenCalled();
    expect(res.send).toHaveBeenCalledWith(expect.stringContaining('页面不存在'));
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'text/html; charset=utf-8');
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(res.setHeader).toHaveBeenCalledWith('Vary', 'Accept');
  });

  it('API 域浏览器导航（Accept: text/html）的 CSRF 403 返回 HTML 且不回显异常原文', () => {
    req = {
      method: 'POST',
      originalUrl: '/api/auth/login',
      url: '/api/auth/login',
      headers: { accept: 'text/html,application/xhtml+xml' },
    };
    filter.catch(new ForbiddenException('跨站请求被拒绝'), host);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).not.toHaveBeenCalled();
    expect(res.send).toHaveBeenCalledWith(expect.stringContaining('访问被拒绝'));
    expect(res.send.mock.calls[0][0]).not.toContain('跨站请求被拒绝');
  });

  it('API 域默认 JSON Accept 保持原 JSON 契约不变', () => {
    req = {
      method: 'GET',
      originalUrl: '/api/nope',
      url: '/api/nope',
      headers: { accept: 'application/json, text/plain, */*' },
    };
    filter.catch(new HttpException('Cannot GET /api/nope', HttpStatus.NOT_FOUND), host);

    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 404, data: null }));
    expect(res.send).not.toHaveBeenCalled();
    expect(res.setHeader).toHaveBeenCalledWith('Vary', 'Accept');
  });

  it('429 浏览器导航返回 HTML 并展示等待秒数，保留结构化错误头', () => {
    req = {
      method: 'GET',
      originalUrl: '/api/files/search',
      url: '/api/files/search',
      headers: { accept: 'text/html' },
    };
    const ex = new HttpException(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        errorCode: 'DOWNLOAD_RATE_LIMITED',
        retryAfterMs: 5000,
        message: '下载过于频繁',
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
    filter.catch(ex, host);

    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '5');
    expect(res.setHeader).toHaveBeenCalledWith('X-Tgtc-Error-Code', 'DOWNLOAD_RATE_LIMITED');
    expect(res.send).toHaveBeenCalledWith(expect.stringContaining('5 秒'));
  });

  it('5xx 浏览器导航返回 HTML 错误页：包含 requestId、不泄漏内部细节', () => {
    const loggerSpy = jest.spyOn((filter as any).logger, 'error').mockImplementation(() => {});
    req = {
      method: 'GET',
      originalUrl: '/api/nope',
      url: '/api/nope',
      headers: { accept: 'text/html' },
    };
    filter.catch(new HttpException('internal path /etc/secrets', HttpStatus.INTERNAL_SERVER_ERROR), host);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).not.toHaveBeenCalled();
    const html = res.send.mock.calls[0][0] as string;
    expect(html).toContain('服务暂时不可用');
    expect(html).toContain('错误编号：');
    expect(html).not.toContain('/etc/secrets');
    expect(res.setHeader).toHaveBeenCalledWith('X-Request-Id', expect.any(String));
    expect(loggerSpy.mock.calls.map((c) => c[0]).join(' ')).toContain('/etc/secrets');
    loggerSpy.mockRestore();
  });
});
