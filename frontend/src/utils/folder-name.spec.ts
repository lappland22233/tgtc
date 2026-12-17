import { describe, expect, it } from 'vitest';
import {
  FOLDER_NAME_FORBIDDEN_CHARS,
  MAX_FOLDER_SEGMENT_LENGTH,
  validateFolderSegment,
  validateRelativePath,
} from './folder-name';

describe('validateFolderSegment - 最小安全黑名单', () => {
  it('拒绝空名称与纯空白名称', () => {
    expect(validateFolderSegment('')).toBe('目录名不能为空');
    expect(validateFolderSegment('   ')).toContain('纯空白');
  });

  it('拒绝保留名 "." 与 ".."', () => {
    expect(validateFolderSegment('.')).toContain('保留名称');
    expect(validateFolderSegment('..')).toContain('保留名称');
  });

  it(`长度超过 ${MAX_FOLDER_SEGMENT_LENGTH} 被拒绝，等于上限允许`, () => {
    expect(validateFolderSegment('a'.repeat(MAX_FOLDER_SEGMENT_LENGTH))).toBeNull();
    expect(validateFolderSegment('a'.repeat(MAX_FOLDER_SEGMENT_LENGTH + 1))).toContain('255');
  });

  it.each(['<', '>', '"', "'", '/', '\\', ':', '*', '?', '|'])('拒绝 HTML 敏感字符、Windows 非法字符或路径分隔符 %s', (ch) => {
    expect(validateFolderSegment(`a${ch}b`)).toContain('非法字符');
  });

  it('拒绝 Windows 保留设备名（不区分大小写、忽略扩展名）', () => {
    for (const name of ['CON', 'con', 'CON.txt', 'NUL', 'aux.pdf', 'COM1', 'lpt9.bak']) {
      expect(validateFolderSegment(name)).toContain('Windows 保留设备名');
    }
  });

  it('拒绝控制字符（\\n \\t NUL DEL），并转义展示', () => {
    expect(validateFolderSegment('a\nb')).toContain('\\u000A');
    expect(validateFolderSegment('a\tb')).toContain('\\u0009');
    expect(validateFolderSegment('a\u0000b')).toContain('\\u0000');
    expect(validateFolderSegment('a\u007Fb')).toContain('\\u007F');
  });

  it('放行原白名单之外的字符：emoji、Unicode 标点与 ; + ! ~', () => {
    for (const name of [
      '🎉 测试 (2026)',
      '📁【重要】资料',
      'a;b',
      'a+b',
      'a!b',
      'a~b',
      '……—–「」',
    ]) {
      expect(validateFolderSegment(name)).toBeNull();
    }
  });

  it('放行中文、空格、括号与 @ # % $ &', () => {
    for (const name of ['文档', 'My Files 2026', '报告(2026)（最终版）#1&备份$5%', 'a[1]{b}@c', '全角\u3000空格\uFF0E点']) {
      expect(validateFolderSegment(name)).toBeNull();
    }
  });

  it('禁止字符正则与规则一致（用于前后端同步核对）', () => {
    expect(FOLDER_NAME_FORBIDDEN_CHARS.test('a<b')).toBe(true);
    expect(FOLDER_NAME_FORBIDDEN_CHARS.test('a:b')).toBe(true);
    expect(FOLDER_NAME_FORBIDDEN_CHARS.test('a;b')).toBe(false);
  });
});

describe('validateRelativePath - 相对路径逐段校验', () => {
  it('空段数组视为合法', () => {
    expect(validateRelativePath([])).toEqual({ ok: true });
  });

  it('返回首个违规段与位置', () => {
    const res = validateRelativePath(['正常目录', '🎉 子目录', 'a<b', 'a/b']);
    expect(res.ok).toBe(false);
    expect(res.segment).toBe('a<b');
    expect(res.index).toBe(2);
    expect(res.reason).toContain('非法字符');
  });

  it('允许 emoji 与标点目录段', () => {
    expect(validateRelativePath(['🎉 活动', 'A+B; C'])).toEqual({ ok: true });
  });
});
