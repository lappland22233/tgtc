import type { Request } from 'express';

/**
 * 是否应以 Secure 属性下发 Cookie。
 *
 * 只信任 `SECURE_COOKIE=true` 或 Express 的 `req.secure`（由受信代理与
 * `trust proxy` 配置推导），不直接读取 `x-forwarded-proto`——后者可由任意
 * 客户端伪造，且绕过 `TRUST_PROXY_HOPS` 的受信边界。
 */
export function isSecureRequest(req: Pick<Request, 'secure'>): boolean {
  return process.env.SECURE_COOKIE === 'true' || req.secure === true;
}
