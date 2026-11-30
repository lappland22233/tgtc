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
