import { describe, expect, it } from 'vitest';
import { formatLogTimestamp, formatDateTime, formatDate, formatSize, formatSizeCompact } from './format';

/**
 * A-21：日期格式化此前在多个视图各写一份，且部分实现没有非法日期守卫——
 * 后端返回空串或坏时间戳时直接把 "Invalid Date" 渲染到页面上。
 * 这里锁定权威实现的降级契约：任何非法输入都必须落到占位符，不得泄漏 Invalid Date。
 */
describe('日期格式化的非法输入降级（A-21）', () => {
  const badInputs = ['', 'not-a-date', '2026-13-45T99:99:99Z'];

  it.each(badInputs)('formatLogTimestamp(%s) 返回占位符', (input) => {
    expect(formatLogTimestamp(input)).toBe('—');
  });

  it.each(badInputs)('formatDateTime(%s) 返回占位符', (input) => {
    expect(formatDateTime(input)).toBe('—');
    expect(formatDateTime(input, true)).toBe('—');
  });

  it.each(badInputs)('formatDate(%s) 返回占位符', (input) => {
    expect(formatDate(input)).toBe('-');
  });

  it('null 走各自语义占位符', () => {
    expect(formatDateTime(null)).toBe('—');
    expect(formatDate('')).toBe('-');
  });

  it('合法时间戳按 zh-CN 渲染且不含 Invalid Date', () => {
    const iso = '2026-06-15T12:34:56.000Z';
    for (const out of [formatLogTimestamp(iso), formatDateTime(iso), formatDateTime(iso, true), formatDate(iso)]) {
      expect(out).not.toContain('Invalid');
      expect(out.length).toBeGreaterThan(0);
    }
  });

  it('formatDateTime 的 includeYear 只影响年份，不改变时分', () => {
    const iso = '2026-06-15T12:34:56.000Z';
    const withYear = formatDateTime(iso, true);
    const withoutYear = formatDateTime(iso);
    expect(withYear).toContain('2026');
    expect(withoutYear).not.toContain('2026');
  });
});

describe('两个大小格式化变体刻意不合并', () => {
  it('formatSize 保留两位有效小数，formatSizeCompact 固定一位', () => {
    const bytes = 1.25 * 1024 * 1024;
    expect(formatSize(bytes)).toBe('1.25 MB');
    expect(formatSizeCompact(bytes)).toBe('1.3 MB');
  });

  it('非正数与非法输入统一 0 B', () => {
    for (const input of [0, -1, 'abc', null, undefined]) {
      expect(formatSizeCompact(input as never)).toBe('0 B');
    }
    expect(formatSize(0)).toBe('0 B');
    expect(formatSize('abc')).toBe('0 B');
  });

  it('后端 bigint 序列化成字符串也能解析', () => {
    expect(formatSize(String(2048))).toBe('2 KB');
    expect(formatSizeCompact(String(2048))).toBe('2.0 KB');
  });
});