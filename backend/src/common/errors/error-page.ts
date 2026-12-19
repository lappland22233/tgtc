/**
 * 统一 HTML 错误页：后端在浏览器导航场景下替代原始 JSON 错误体。
 *
 * 分流规则（与前端 Axios/API Key/媒体流的 JSON 契约兼容）：
 * - 页面/静态域（非 /api、/media/*、/files/public/*）：一律返回 HTML 错误页；
 * - API 域：仅当 Accept 包含 text/html（浏览器导航、跨站表单 POST）返回 HTML 错误页，
 *   其余请求继续返回原 JSON 契约。
 *
 * 安全约束：独立 HTML 不加载脚本/外部资源；不回显原始 URL 与异常消息；
 * 仅输出固定文案及经过校验/转义的数字秒数与 requestId，避免反射型 XSS 与信息泄露。
 */
import { Response } from 'express';

export type ErrorPageKind =
  | 'notFound'
  | 'forbidden'
  | 'rateLimited'
  | 'serverError'
  | 'requestError';

export type ErrorPageTone = 'brand' | 'danger' | 'warning';

export interface ErrorPageOptions {
  /** 429 场景的建议等待秒数（由 Retry-After / retryAfterMs 推导） */
  retryAfterSeconds?: number;
  /** 5xx 场景的请求关联 ID（用于用户反馈问题） */
  requestId?: string;
  /** 请求方法：POST 等非安全方法不展示“重新加载”，避免点击后把原请求变成 GET */
  method?: string;
}

export interface ErrorPageModel {
  status: number;
  kind: ErrorPageKind;
  title: string;
  description: string;
  tips: string[];
  tone: ErrorPageTone;
  /** 附加提示：429 等待秒数或 5xx 错误编号 */
  meta?: string;
  /** 是否展示“重新加载”链接（429 / 5xx） */
  canReload: boolean;
  /** 是否展示“前往登录”链接（403） */
  showLogin: boolean;
}

const SITE_TITLE = '文件分发系统';
const ERROR_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'self'";

type RequestLike = {
  headers?: Record<string, string | string[] | undefined>;
  originalUrl?: string;
  url?: string;
};

/**
 * 取原始请求 pathname（重写前）：main.ts 会改写 req.url 但保留 req.originalUrl。
 * 返回 null 表示请求信息不足（例如旧测试替身），调用方应回退 JSON 契约。
 */
export function resolveOriginalPathname(req: Partial<RequestLike> | null | undefined): string | null {
  const raw = req?.originalUrl ?? req?.url;
  if (typeof raw !== 'string' || raw.length === 0) return null;
  return raw.split('#')[0].split('?')[0];
}

/** API 域：/api、/api/*、/media/*、/files/public/*（后两者在 main.ts 被重写为 /api/files/...） */
export function isApiDomainRequest(req: Partial<RequestLike> | null | undefined): boolean {
  const pathname = resolveOriginalPathname(req);
  if (pathname === null) return false;
  return (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname.startsWith('/media/') ||
    pathname.startsWith('/files/public/')
  );
}

/**
 * 是否使用 HTML 错误页响应：
 * - 非 API 域：始终 HTML；
 * - API 域：仅浏览器导航（Accept 包含 text/html）时 HTML；
 * - 请求信息缺失：false（保持原 JSON 契约，避免影响单测与编程调用）。
 */
export function shouldRenderHtmlError(req: Partial<RequestLike> | null | undefined): boolean {
  const pathname = resolveOriginalPathname(req);
  if (pathname === null) return false;

  if (!isApiDomainRequest(req)) return true;

  return acceptsHtml(req?.headers?.accept);
}

/** 按 RFC 语义解析 Accept 是否真正接受 text/html（忽略 q=0 的显式拒绝） */
export function acceptsHtml(acceptRaw: string | string[] | undefined | null): boolean {
  const raw = Array.isArray(acceptRaw)
    ? acceptRaw.join(',')
    : typeof acceptRaw === 'string'
      ? acceptRaw
      : '';
  if (!raw) return false;

  for (const part of raw.split(',')) {
    const segments = part.split(';').map((segment) => segment.trim().toLowerCase());
    if (segments[0] !== 'text/html') continue;
    let quality = 1;
    for (const param of segments.slice(1)) {
      const eq = param.indexOf('=');
      if (eq === -1) continue;
      if (param.slice(0, eq).trim() !== 'q') continue;
      const parsed = Number(param.slice(eq + 1).trim());
      quality = Number.isFinite(parsed) ? parsed : 0;
    }
    if (quality > 0) return true;
  }
  return false;
}

/** 秒数归一化：0 也按 1 秒处理，与 Retry-After 响应头保持同口径；上限 24h 避免异常大值 */
function normalizeRetryAfterSeconds(value: unknown): number | undefined {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Math.min(86400, Math.max(1, Math.ceil(parsed)));
}

/** 将 retryAfterMs 转为与 Retry-After 头一致的秒数（合法非负值；0 归一为 1） */
export function retryAfterSecondsFromMs(value: unknown): number | undefined {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  return normalizeRetryAfterSeconds(ms / 1000);
}

/** 追加 Vary 值（保留已有值、忽略大小写去重；Vary: * 时不改动） */
export function appendVaryHeader(res: Response, value: string): void {
  const existingRaw = typeof res.getHeader === 'function' ? res.getHeader('Vary') : undefined;
  const existing = Array.isArray(existingRaw)
    ? existingRaw.join(',')
    : typeof existingRaw === 'string'
      ? existingRaw
      : '';
  const tokens = existing.split(',').map((token) => token.trim()).filter(Boolean);
  if (tokens.includes('*')) return;
  if (!tokens.some((token) => token.toLowerCase() === value.toLowerCase())) tokens.push(value);
  res.setHeader('Vary', tokens.join(', '));
}

function normalizeRequestId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(trimmed) ? trimmed : undefined;
}

/** 按状态码生成每种错误各自独立的文案与行动建议模型 */
export function resolveErrorPageModel(
  status: number,
  options: ErrorPageOptions = {},
): ErrorPageModel {
  if (status === 404) {
    return {
      status,
      kind: 'notFound',
      title: '页面不存在',
      description: '你访问的地址不存在、已失效，或输入有误。',
      tips: [
        '检查地址栏中的链接是否拼写正确、是否完整。',
        '从首页或站内导航重新进入所需页面。',
        '如果是他人分享的链接，请向分享者确认链接是否仍然有效。',
      ],
      tone: 'brand',
      canReload: false,
      showLogin: false,
    };
  }

  if (status === 403) {
    return {
      status,
      kind: 'forbidden',
      title: '访问被拒绝',
      description: '请求未通过安全校验，或当前入口无权访问。',
      tips: [
        '请从站内页面重新发起操作，不要使用旧的或跨站的请求。',
        '刷新登录状态后重试；若账号权限不足，请联系管理员。',
      ],
      tone: 'danger',
      canReload: false,
      showLogin: true,
    };
  }

  if (status === 429) {
    const retryAfterSeconds = normalizeRetryAfterSeconds(options.retryAfterSeconds);
    return {
      status,
      kind: 'rateLimited',
      title: '请求过于频繁',
      description: '操作触发了访问限流，请稍候再试。',
      tips: [
        '避免连续刷新或重复提交，等待一段时间后再操作。',
        '如果正在排队下载或上传，请保留页面并等待队列放行。',
      ],
      tone: 'warning',
      meta: retryAfterSeconds !== undefined
        ? `建议等待约 ${retryAfterSeconds} 秒后重试。`
        : '请稍等片刻后重试。',
      canReload: true,
      showLogin: false,
    };
  }

  if (status >= 500) {
    const requestId = normalizeRequestId(options.requestId);
    return {
      status,
      kind: 'serverError',
      title: '服务暂时不可用',
      description: '服务器处理请求时发生异常，本次错误已记录日志，请稍后重试。',
      tips: [
        '稍等片刻后刷新页面或重新发起操作。',
        '若问题持续出现，请携带错误编号联系管理员排查。',
      ],
      tone: 'danger',
      meta: requestId ? `错误编号：${requestId}` : '服务端已记录本次异常，请稍后重试。',
      canReload: true,
      showLogin: false,
    };
  }

  return {
    status,
    kind: 'requestError',
    title: '请求无法完成',
    description: '请求内容无法被处理，请检查操作后重试。',
    tips: [
      '确认提交的内容与格式符合要求。',
      '返回上一页或首页后重新操作。',
    ],
    tone: 'warning',
    canReload: false,
    showLogin: false,
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function statusIconSvg(kind: ErrorPageKind): string {
  switch (kind) {
    case 'notFound':
      return '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8"/>';
    case 'forbidden':
      return '<circle cx="12" cy="12" r="9"/><path d="m5.7 5.7 12.6 12.6"/>';
    case 'rateLimited':
      return '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>';
    case 'serverError':
      return '<path d="M10.3 4.2 2.4 17.4A2 2 0 0 0 4.1 20.5h15.8a2 2 0 0 0 1.7-3.1L13.7 4.2a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4M12 16.5h.01"/>';
    default:
      return '<circle cx="12" cy="12" r="9"/><path d="M12 8v4M12 16h.01"/>';
  }
}

function renderActions(model: ErrorPageModel, showReload: boolean): string {
  const links: string[] = [];
  if (showReload) {
    // href="" 会以 GET 重新请求当前地址，不依赖脚本，也不回显未受信任的 URL；
    // 仅在 GET/HEAD 等安全方法下展示，避免 POST 表单错误页点击后变成 GET 探测。
    links.push('<a class="btn btn-primary" href="">重新加载</a>');
    links.push('<a class="btn btn-outline" href="/">返回首页</a>');
  } else {
    links.push('<a class="btn btn-primary" href="/">返回首页</a>');
    if (model.showLogin) {
      links.push('<a class="btn btn-outline" href="/login">前往登录</a>');
    }
  }
  return links.join('');
}

function isSafeReloadMethod(method: string | undefined): boolean {
  if (method === undefined) return true;
  const upper = method.toUpperCase();
  return upper === 'GET' || upper === 'HEAD';
}

/** 生成完整 HTML 错误页文档（纯函数，便于测试） */
export function renderErrorPage(status: number, options: ErrorPageOptions = {}): string {
  const model = resolveErrorPageModel(status, options);
  const showReload = model.canReload && isSafeReloadMethod(options.method);
  const safeTitle = escapeHtml(`${model.status} ${model.title} - ${SITE_TITLE}`);
  const titleHtml = escapeHtml(model.title);
  const descriptionHtml = escapeHtml(model.description);
  const metaHtml = model.meta ? `<p class="meta">${escapeHtml(model.meta)}</p>` : '';
  const tipsHtml = model.tips
    .map((tip) => `<li>${escapeHtml(tip)}</li>`)
    .join('');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="${ERROR_PAGE_CSP}">
<title>${safeTitle}</title>
<style>
:root {
  color-scheme: light dark;
  --canvas: #f6f5ef;
  --surface: #fffefa;
  --text: #202923;
  --muted: #59645e;
  --border: #e3e6df;
  --accent: #006b5b;
  --on-accent: #ffffff;
  --danger: #d13212;
  --warning: #8c6a00;
  --info: #0e7490;
  --shadow: 0 2px 8px rgba(32, 41, 35, 0.08);
}
@media (prefers-color-scheme: dark) {
  :root {
    --canvas: #1b211e;
    --surface: #242927;
    --text: #edf2ee;
    --muted: #b2beb7;
    --border: #3a463e;
    --accent: #65dcc5;
    --on-accent: #102c25;
    --danger: #e8604c;
    --warning: #c7a830;
    --info: #22d3ee;
    --shadow: 0 2px 8px rgba(0, 0, 0, 0.4);
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  min-height: 100vh;
  min-height: 100dvh;
  display: flex;
  flex-direction: column;
  background: var(--canvas);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif;
  line-height: 1.5;
}
.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 16px;
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  color: var(--text);
  font-size: 16px;
  font-weight: 700;
  text-decoration: none;
}
.brand-mark {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  flex: none;
  border-radius: 9px;
  background: var(--accent);
  color: var(--on-accent);
}
.brand-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.shell {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 8px 16px 32px;
}
.card {
  width: 100%;
  max-width: 560px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  padding: 32px 20px;
  border: 1px solid var(--border);
  border-radius: 16px;
  background: var(--surface);
  box-shadow: var(--shadow);
  text-align: center;
}
.icon-wrap {
  display: grid;
  place-items: center;
  width: 56px;
  height: 56px;
  border-radius: 16px;
  background: color-mix(in srgb, var(--tone) 10%, transparent);
  color: var(--tone);
}
.tone-brand { --tone: var(--accent); }
.tone-danger { --tone: var(--danger); }
.tone-warning { --tone: var(--warning); }
.status-code {
  margin: 4px 0 0;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 0.08em;
  color: var(--muted);
}
h1 {
  margin: 0;
  font-size: 24px;
  font-weight: 700;
  line-height: 1.3;
}
.desc {
  margin: 0;
  font-size: 14px;
  color: var(--text);
  opacity: 0.85;
}
.meta {
  margin: 0;
  padding: 8px 12px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--tone) 10%, transparent);
  color: var(--tone);
  font-size: 13px;
  font-weight: 600;
  word-break: break-word;
}
.tips {
  margin: 4px 0 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
  text-align: left;
}
.tips li {
  position: relative;
  padding-left: 18px;
  font-size: 13px;
  color: var(--muted);
}
.tips li::before {
  content: "";
  position: absolute;
  left: 4px;
  top: 0.55em;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--tone);
}
.actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 10px;
  margin-top: 8px;
  width: 100%;
}
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 44px;
  padding: 10px 20px;
  border-radius: 8px;
  border: 1px solid transparent;
  font-size: 14px;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
}
.btn-primary {
  background: var(--accent);
  color: var(--on-accent);
}
.btn-outline {
  border-color: var(--border);
  color: var(--text);
  background: transparent;
}
@media (min-width: 481px) {
  .topbar { padding: 20px 32px; }
  .card { padding: 40px 32px; gap: 14px; }
}
@media (pointer: coarse) {
  .btn { min-height: 44px; }
}
</style>
</head>
<body>
<header class="topbar">
  <a class="brand" href="/">
    <span class="brand-mark" aria-hidden="true">
      <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10 2L17 6v8l-7 4-7-4V6l7-4zM10 10l7-4m-7 10v8m0-8L3 6"/></svg>
    </span>
    <span class="brand-name">${SITE_TITLE}</span>
  </a>
</header>
<main class="shell">
  <section class="card" aria-labelledby="error-title">
    <div class="icon-wrap tone-${model.tone}" aria-hidden="true">
      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${statusIconSvg(model.kind)}</svg>
    </div>
    <p class="status-code">HTTP ${model.status}</p>
    <h1 id="error-title">${titleHtml}</h1>
    <p class="desc">${descriptionHtml}</p>
    ${metaHtml}
    <ul class="tips">${tipsHtml}</ul>
    <div class="actions">${renderActions(model, showReload)}</div>
  </section>
</main>
</body>
</html>`;
}

/**
 * 发送 HTML 错误响应：设置安全头与状态码，保留已写入的结构化错误头
 * （Retry-After / X-Tgtc-Error-Code / X-Request-Id 等）。
 */
export function sendHtmlErrorResponse(
  res: Response,
  status: number,
  options: ErrorPageOptions = {},
): void {
  const html = renderErrorPage(status, options);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', ERROR_PAGE_CSP);
  // 错误页可能按 Accept 与 JSON 分支协商，显式声明缓存按 Accept 区分，避免跨格式串台
  appendVaryHeader(res, 'Accept');
  res.status(status).send(html);
}
