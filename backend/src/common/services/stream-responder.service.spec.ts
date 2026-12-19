import { PassThrough, Writable } from 'stream';
import { Response } from 'express';
import { StreamResponderService } from './stream-responder.service';

/**
 * 最小响应替身：只实现 send() 用到的表面。
 * 用真实 Writable 承载 pipeline，flushHeaders 记录一次显式刷头。
 */
class FakeResponse extends Writable {
  headersSent = false;
  flushed = false;
  statusCode = 200;
  readonly headers: Record<string, string> = {};
  readonly chunks: Buffer[] = [];

  flushHeaders(): void {
    this.flushed = true;
    this.headersSent = true;
  }

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  set(field: string | Record<string, string>, value?: string): this {
    if (typeof field === 'string') this.headers[field] = String(value);
    else Object.assign(this.headers, field);
    return this;
  }

  _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.chunks.push(Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(String(chunk)));
    callback();
  }
}

describe('StreamResponderService 头部时序', () => {
  const service = new StreamResponderService();

  it('流未吐字节时 206 头部已刷出，body 仍为空', async () => {
    const res = new FakeResponse();
    const stream = new PassThrough();
    const sending = service.send({
      res: res as unknown as Response,
      stream,
      status: 206,
      range: { start: 0, end: 1, total: 4 },
      headers: { 'Content-Type': 'application/octet-stream' },
    });

    await new Promise<void>(resolve => setImmediate(resolve));
    expect(res.flushed).toBe(true);
    expect(res.statusCode).toBe(206);
    expect(res.headers['Content-Range']).toBe('bytes 0-1/4');
    expect(res.chunks).toHaveLength(0);

    stream.end(Buffer.from('ab'));
    await sending;
    expect(Buffer.concat(res.chunks)).toEqual(Buffer.from('ab'));
  });

  it('正向对照：流立即有数据时同样先刷头', async () => {
    const res = new FakeResponse();
    const stream = new PassThrough();
    const sending = service.send({ res: res as unknown as Response, stream, status: 200 });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(res.flushed).toBe(true);
    stream.end(Buffer.from('xy'));
    await sending;
    expect(Buffer.concat(res.chunks)).toEqual(Buffer.from('xy'));
  });
});

describe('StreamResponderService handleError 错误页分流', () => {
  const service = new StreamResponderService();

  function makeErrorResponse(headersSent = false) {
    const r: any = {
      headersSent,
      destroyed: false,
      statusCode: 200,
      headers: {} as Record<string, string>,
      set(field: string | Record<string, string>, value?: string) {
        if (typeof field === 'string') r.headers[field] = String(value);
        else Object.assign(r.headers, field);
        return r;
      },
      setHeader(name: string, value: string) {
        r.headers[name] = String(value);
      },
      status(code: number) {
        r.statusCode = code;
        return r;
      },
      json: jest.fn(),
      send: jest.fn(),
      destroy: jest.fn(),
    };
    return r;
  }

  function makeReq(originalUrl: string, accept: string) {
    return {
      method: 'GET',
      originalUrl,
      url: originalUrl,
      headers: { accept },
    } as any;
  }

  it('API 域浏览器导航（Accept: text/html）返回 HTML 错误页', () => {
    const res = makeErrorResponse();
    const err = Object.assign(new Error('跨站请求被拒绝'), { status: 403 });
    service.handleError(res, err, '下载失败', makeReq('/api/files/f1', 'text/html'));

    expect(res.statusCode).toBe(403);
    expect(res.json).not.toHaveBeenCalled();
    expect(res.send).toHaveBeenCalledWith(expect.stringContaining('访问被拒绝'));
    expect(res.headers['Content-Type']).toContain('text/html');
  });

  it('媒体/JSON 客户端保持 JSON 契约不变', () => {
    const res = makeErrorResponse();
    const err = Object.assign(new Error('文件不存在'), { status: 404 });
    service.handleError(res, err, '媒体文件访问失败', makeReq('/media/f1', '*/*'));

    expect(res.statusCode).toBe(404);
    expect(res.send).not.toHaveBeenCalled();
    expect(res.headers['Vary']).toBe('Accept');
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      code: 404,
      data: null,
      message: '文件不存在',
    }));
  });

  it('416 浏览器导航保留 Content-Range 通配头并返回统一模型', () => {
    const res = makeErrorResponse();
    const err = Object.assign(new Error('Range Not Satisfiable'), { status: 416, total: 1024 });
    service.handleError(res, err, '媒体文件访问失败', makeReq('/api/files/f1/preview', 'text/html'));

    expect(res.statusCode).toBe(416);
    expect(res.headers['Content-Range']).toBe('bytes */1024');
    expect(res.send).toHaveBeenCalledWith(expect.stringContaining('请求无法完成'));
  });

  it('5xx 浏览器导航返回 HTML：包含错误编号、不泄漏原始错误', () => {
    const loggerSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {});
    const res = makeErrorResponse();
    const err = Object.assign(new Error('internal /etc/secrets'), { status: 500 });
    service.handleError(res, err, '下载失败', makeReq('/media/f1', 'text/html'));

    expect(res.statusCode).toBe(500);
    expect(res.json).not.toHaveBeenCalled();
    const html = res.send.mock.calls[0][0] as string;
    expect(html).toContain('服务暂时不可用');
    expect(html).toContain('错误编号：');
    expect(html).not.toContain('/etc/secrets');
    expect(res.headers['X-Request-Id']).toBeTruthy();
    loggerSpy.mockRestore();
  });

  it('headersSent 时保持中断连接行为不变', () => {
    const res = makeErrorResponse(true);
    service.handleError(res, new Error('boom'), '下载失败', makeReq('/media/f1', 'text/html'));

    expect(res.destroy).toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
    expect(res.send).not.toHaveBeenCalled();
  });
});
