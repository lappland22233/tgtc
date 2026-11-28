import { describe, expect, it } from 'vitest';
import {
  extractOAuthCode,
  classifyOAuthCallback,
  defaultGDriveRedirectUri,
} from './gdrive-oauth';

/**
 * A-22：授权向导的纯逻辑此前内联在 1787 行的视图里、零覆盖。
 * 这里锁定两类契约：授权码清洗（用户粘贴整条 URL 也要能用），
 * 以及回调准入的 state 防串号与阶段去重（安全门禁，放宽会让伪造回调被接受）。
 */

describe('extractOAuthCode', () => {
  it('裸 code 原样返回并去空白', () => {
    expect(extractOAuthCode('  4/0AbCdEf  ')).toBe('4/0AbCdEf');
  });

  it('完整回调 URL 取出 code', () => {
    expect(extractOAuthCode('https://app.example.com/admin/storage-backends/gdrive-callback?state=n1&code=4%2F0AbC&scope=drive'))
      .toBe('4/0AbC');
  });

  it('只粘贴 query 串也能取出 code', () => {
    expect(extractOAuthCode('state=n1&code=abc123&scope=drive')).toBe('abc123');
  });

  it('code 在 fragment 之前截断，不会把 # 后的内容带进来', () => {
    expect(extractOAuthCode('state=n1&code=abc123#frag')).toBe('abc123');
  });

  it('URL 解析失败时回退正则，仍取出并解码 code', () => {
    expect(extractOAuthCode('http://[bad/?code=a%2Fb')).toBe('a/b');
  });

  it('含 code= 但取不到值时退回原串（不静默丢输入）', () => {
    expect(extractOAuthCode('code=')).toBe('code=');
  });

  it('不含 code= 的输入原样返回', () => {
    expect(extractOAuthCode('plain-token')).toBe('plain-token');
  });
});

describe('defaultGDriveRedirectUri', () => {
  it('按当前站点 origin 推导固定回调路径', () => {
    expect(defaultGDriveRedirectUri('https://app.example.com'))
      .toBe('https://app.example.com/admin/storage-backends/gdrive-callback');
  });
});

describe('classifyOAuthCallback 准入门禁', () => {
  const ok = { status: 'success', code: 'c1', state: 'n1' };

  it('state 一致且处于授权中 → 接受 code', () => {
    expect(classifyOAuthCallback(ok, 'n1', 'authorizing')).toEqual({ kind: 'code', code: 'c1' });
  });

  it('state 不一致一律忽略（防串号/伪造回调）', () => {
    expect(classifyOAuthCallback(ok, 'other', 'authorizing')).toEqual({ kind: 'ignore' });
  });

  it('本次没有 nonce（未发起授权）时忽略任何回调', () => {
    expect(classifyOAuthCallback(ok, '', 'authorizing')).toEqual({ kind: 'ignore' });
  });

  it('回调缺 state 时忽略', () => {
    expect(classifyOAuthCallback({ status: 'success', code: 'c1' }, 'n1', 'authorizing')).toEqual({ kind: 'ignore' });
  });

  it.each(['exchanging', 'success'] as const)('处于 %s 阶段忽略重复投递', (phase) => {
    expect(classifyOAuthCallback(ok, 'n1', phase)).toEqual({ kind: 'ignore' });
  });

  it('error 回调在门禁通过后返回错误文案', () => {
    expect(classifyOAuthCallback({ status: 'error', state: 'n1', error: 'access_denied' }, 'n1', 'authorizing'))
      .toEqual({ kind: 'error', message: 'access_denied' });
  });

  it('error 缺文案时回退「用户取消授权」', () => {
    expect(classifyOAuthCallback({ status: 'error', state: 'n1' }, 'n1', 'authorizing'))
      .toEqual({ kind: 'error', message: '用户取消授权' });
  });

  it('error 回调同样受 state 门禁约束', () => {
    expect(classifyOAuthCallback({ status: 'error', state: 'bad' }, 'n1', 'authorizing')).toEqual({ kind: 'ignore' });
  });

  it('success 但无 code 时忽略（不推进兑换）', () => {
    expect(classifyOAuthCallback({ status: 'success', state: 'n1' }, 'n1', 'authorizing')).toEqual({ kind: 'ignore' });
  });

  it('未知 status 忽略', () => {
    expect(classifyOAuthCallback({ status: 'weird', state: 'n1' }, 'n1', 'authorizing')).toEqual({ kind: 'ignore' });
  });
});