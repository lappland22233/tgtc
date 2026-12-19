import {
  acceptsHtml,
  appendVaryHeader,
  isApiDomainRequest,
  renderErrorPage,
  resolveErrorPageModel,
  retryAfterSecondsFromMs,
  sendHtmlErrorResponse,
  shouldRenderHtmlError,
} from './error-page';

describe('error-page 分流判定', () => {
  it('非 API 域一律返回 HTML（无论 Accept 与方法）', () => {
    expect(shouldRenderHtmlError({ originalUrl: '/wp-admin', headers: { accept: '*/*' } })).toBe(true);
    expect(shouldRenderHtmlError({ originalUrl: '/.env' })).toBe(true);
    expect(shouldRenderHtmlError({ originalUrl: '/unknown?x=1', headers: {} })).toBe(true);
  });

  it('API 域仅 Accept 包含 text/html 时返回 HTML', () => {
    expect(shouldRenderHtmlError({ originalUrl: '/api/nope', headers: { accept: 'text/html,application/xhtml+xml' } }))
      .toBe(true);
    expect(shouldRenderHtmlError({
      originalUrl: '/api/nope',
      headers: { accept: 'application/json, text/plain, */*' },
    })).toBe(false);
    expect(shouldRenderHtmlError({ originalUrl: '/api', headers: {} })).toBe(false);
  });

  it('媒体直链按原始路径（originalUrl）归入 API 域协商', () => {
    const rewritten = { originalUrl: '/media/abc', url: '/api/files/media/abc' };
    expect(isApiDomainRequest(rewritten)).toBe(true);
    expect(shouldRenderHtmlError({ ...rewritten, headers: { accept: 'text/html' } })).toBe(true);
    expect(shouldRenderHtmlError({ ...rewritten, headers: { accept: 'image/avif,image/webp,*/*' } })).toBe(false);
    expect(isApiDomainRequest({ originalUrl: '/files/public/abc' })).toBe(true);
    expect(shouldRenderHtmlError({
      originalUrl: '/files/public/abc',
      headers: { accept: 'application/json' },
    })).toBe(false);
  });

  it('请求信息缺失时兜底 JSON 契约', () => {
    expect(shouldRenderHtmlError(undefined)).toBe(false);
    expect(shouldRenderHtmlError({})).toBe(false);
    expect(shouldRenderHtmlError(null)).toBe(false);
  });

  it('支持数组形式的 Accept 头', () => {
    expect(shouldRenderHtmlError({ originalUrl: '/api/x', headers: { accept: ['text/html', 'application/json'] } }))
      .toBe(true);
  });

  it('Accept 解析忽略 q=0 的显式拒绝，q>0 才视为接受 HTML', () => {
    expect(acceptsHtml('text/html;q=0, application/json')).toBe(false);
    expect(shouldRenderHtmlError({ originalUrl: '/api/x', headers: { accept: 'text/html;q=0' } })).toBe(false);
    expect(acceptsHtml('application/json, text/html;q=0.5')).toBe(true);
    expect(acceptsHtml('text/html ; q = 0')).toBe(false);
    expect(acceptsHtml('*/*')).toBe(false);
    expect(acceptsHtml(undefined)).toBe(false);
  });
});

describe('error-page 每类错误的独立模型', () => {
  it('404/403/429/5xx 拥有不同的标题、引导与行动配置', () => {
    const notFound = resolveErrorPageModel(404);
    const forbidden = resolveErrorPageModel(403);
    const rateLimited = resolveErrorPageModel(429);
    const serverError = resolveErrorPageModel(500);

    expect(notFound.title).toBe('页面不存在');
    expect(forbidden.title).toBe('访问被拒绝');
    expect(rateLimited.title).toBe('请求过于频繁');
    expect(serverError.title).toBe('服务暂时不可用');
    expect(new Set([notFound.title, forbidden.title, rateLimited.title, serverError.title]).size).toBe(4);
    expect(new Set([notFound.tone, forbidden.tone, rateLimited.tone]).size).toBe(3);

    expect(notFound.canReload).toBe(false);
    expect(notFound.tips.join('')).toContain('地址栏');
    expect(forbidden.showLogin).toBe(true);
    expect(forbidden.tips.join('')).toContain('站内页面');
    expect(rateLimited.canReload).toBe(true);
    expect(rateLimited.tips.join('')).toContain('排队');
    expect(serverError.canReload).toBe(true);
    expect(serverError.tips.join('')).toContain('错误编号');
  });

  it('429 仅展示合法的等待秒数（0 值与 Retry-After 头同口径归一为 1 秒）', () => {
    expect(resolveErrorPageModel(429, { retryAfterSeconds: 7 }).meta).toContain('7 秒');
    expect(resolveErrorPageModel(429, { retryAfterSeconds: 0 }).meta).toContain('1 秒');
    expect(retryAfterSecondsFromMs(0)).toBe(1);
    expect(retryAfterSecondsFromMs(1500)).toBe(2);
    expect(retryAfterSecondsFromMs(100_000_000)).toBe(86400);
    expect(retryAfterSecondsFromMs(-1)).toBeUndefined();
    expect(retryAfterSecondsFromMs(Number.NaN)).toBeUndefined();
    expect(resolveErrorPageModel(429, { retryAfterSeconds: -1 }).meta).toBe('请稍等片刻后重试。');
    expect(resolveErrorPageModel(429, { retryAfterSeconds: Number.NaN }).meta).toBe('请稍等片刻后重试。');
  });

  it('5xx 仅接受安全的 requestId，拒绝注入内容', () => {
    expect(resolveErrorPageModel(500, { requestId: 'abc-123' }).meta).toContain('abc-123');
    expect(resolveErrorPageModel(500, { requestId: '<script>alert(1)</script>' }).meta)
      .toBe('服务端已记录本次异常，请稍后重试。');
  });

  it('其他 4xx 落通用请求失败变体', () => {
    const model = resolveErrorPageModel(400);
    expect(model.kind).toBe('requestError');
    expect(model.title).toBe('请求无法完成');
    expect(model.tone).toBe('warning');
  });
});

describe('error-page 渲染与安全约束', () => {
  it('输出自包含 HTML、严格 CSP、不包含脚本或外链资源', () => {
    const html = renderErrorPage(404);
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<meta http-equiv="Content-Security-Policy"');
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/(?:src|href)="https?:\/\//i);
    expect(html).toContain('HTTP 404');
    expect(html).toContain('页面不存在');
  });

  it('四类状态生成各自不同的页面内容', () => {
    const pages = [404, 403, 429, 500].map((s) => renderErrorPage(s));
    expect(new Set(pages).size).toBe(4);
    expect(renderErrorPage(403)).toContain('前往登录');
    expect(renderErrorPage(429)).toContain('重新加载');
    expect(renderErrorPage(429, { retryAfterSeconds: 5 })).toContain('5 秒');
    expect(renderErrorPage(500, { requestId: 'rid-1' })).toContain('rid-1');
  });

  it('POST 等非安全方法的 429/5xx 不展示会变成 GET 的“重新加载”链接', () => {
    const postRateLimited = renderErrorPage(429, { method: 'POST', retryAfterSeconds: 5 });
    expect(postRateLimited).not.toContain('重新加载');
    expect(postRateLimited).toContain('返回首页');

    const postServerError = renderErrorPage(500, { method: 'POST', requestId: 'rid-2' });
    expect(postServerError).not.toContain('重新加载');
    expect(postServerError).toContain('返回首页');

    const getServerError = renderErrorPage(500, { method: 'GET', requestId: 'rid-2' });
    expect(getServerError).toContain('重新加载');
  });

  it('不回显原始路径与异常文本等不可信输入', () => {
    const html = renderErrorPage(500, { requestId: '"><img src=x onerror=alert(1)>' });
    expect(html).not.toContain('<img');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('恶意路径');
  });

  it('sendHtmlErrorResponse 设置状态码、安全头并保留已有结构化头', () => {
    const headers: Record<string, string> = { 'Retry-After': '5', 'X-Tgtc-Error-Code': 'RATE_LIMITED' };
    const res: any = {
      setHeader: jest.fn((name: string, value: string) => {
        headers[name] = value;
      }),
      status: jest.fn().mockReturnThis(),
      send: jest.fn(),
    };

    sendHtmlErrorResponse(res, 429, { retryAfterSeconds: 5 });

    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.send).toHaveBeenCalledWith(expect.stringContaining('HTTP 429'));
    expect(headers['Content-Type']).toContain('text/html');
    expect(headers['Cache-Control']).toBe('no-store');
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['Referrer-Policy']).toBe('no-referrer');
    expect(headers['Vary']).toBe('Accept');
    expect(headers['Retry-After']).toBe('5');
    expect(headers['X-Tgtc-Error-Code']).toBe('RATE_LIMITED');
  });

  it('appendVaryHeader 保留已有值并去重，Vary: * 时保持不变', () => {
    const headers: Record<string, string> = {};
    let vary = 'Origin';
    const res: any = {
      getHeader: jest.fn((name: string) => (name.toLowerCase() === 'vary' ? vary : undefined)),
      setHeader: jest.fn((name: string, value: string) => {
        headers[name] = value;
        if (name.toLowerCase() === 'vary') vary = value;
      }),
    };

    appendVaryHeader(res, 'Accept');
    expect(headers['Vary']).toBe('Origin, Accept');
    appendVaryHeader(res, 'accept');
    expect(headers['Vary']).toBe('Origin, Accept');

    vary = '*';
    appendVaryHeader(res, 'Accept');
    expect(headers['Vary']).toBe('Origin, Accept');
  });
});
