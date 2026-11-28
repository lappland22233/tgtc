/**
 * A-22：GDrive 授权向导中可独立验证的纯逻辑。
 *
 * 这三段是向导里最容易出错、也最需要测试覆盖的部分：
 * 回调地址推导、授权码清洗（用户可能粘贴整条回调 URL）、
 * 以及回调结果的准入判定（state 防串号 + 阶段去重，属安全门禁）。
 * 弹窗/BroadcastChannel 生命周期仍留在视图内，依赖真实浏览器才能验证。
 */

export const GDRIVE_OAUTH_RESULT_TYPE = 'TGTC_GDRIVE_OAUTH_RESULT';
export const GDRIVE_OAUTH_STORAGE_KEY = 'tgtc_gdrive_oauth_event';

export type OAuthPhase = 'idle' | 'authorizing' | 'exchanging' | 'success';

export interface OAuthCallbackData {
  status: string;
  code?: string;
  state?: string;
  error?: string;
}

export type OAuthCallbackDecision =
  | { kind: 'ignore' }
  | { kind: 'error'; message: string }
  | { kind: 'code'; code: string };

export function defaultGDriveRedirectUri(origin: string): string {
  return `${origin}/admin/storage-backends/gdrive-callback`;
}

/** 用户可能粘贴整条回调 URL 或 query 串，这里统一取出 code 参数 */
export function extractOAuthCode(input: string): string {
  const trimmed = input.trim();
  if (trimmed.includes('code=')) {
    try {
      const url = trimmed.startsWith('http://') || trimmed.startsWith('https://')
        ? new URL(trimmed)
        : new URL(`http://localhost/?${trimmed}`);
      const code = url.searchParams.get('code');
      if (code) return code.trim();
    } catch {
      const match = trimmed.match(/[?&]code=([^&#]+)/);
      if (match && match[1]) return decodeURIComponent(match[1]).trim();
    }
  }
  return trimmed;
}

/**
 * 回调准入：已在兑换/已成功则忽略重复投递；state 必须与本次授权一致（防串号/伪造）。
 * 通过门禁后才允许调用方停止弹窗观察并推进流程。
 */
export function classifyOAuthCallback(
  data: OAuthCallbackData,
  expectedNonce: string,
  phase: OAuthPhase,
): OAuthCallbackDecision {
  if (phase === 'exchanging' || phase === 'success') return { kind: 'ignore' };
  if (!expectedNonce || expectedNonce !== data.state) return { kind: 'ignore' };
  if (data.status === 'error') {
    return { kind: 'error', message: data.error || '用户取消授权' };
  }
  if (data.status === 'success' && data.code) {
    return { kind: 'code', code: data.code };
  }
  return { kind: 'ignore' };
}