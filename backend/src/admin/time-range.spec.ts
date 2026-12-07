import { parseTimeRange } from './time-range';

/**
 * A-12 拆分时把两处 parseTimeRange 合成一个共享工具。
 * 关键不变量：统计口径默认 24h、导出口径默认 7d —— 历史上就是不同默认值，
 * 合并成一个默认值会静默改变导出的数据范围，故 fallback 必须显式保留。
 */
describe('parseTimeRange（共享时间范围工具）', () => {
  const FIXED_NOW = new Date('2026-06-15T12:00:00.000Z').getTime();
  const HOUR = 3600 * 1000;

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['1h', 1],
    ['24h', 24],
    ['7d', 168],
    ['30d', 720],
  ])('%s 解析为 %i 小时前', (range, hours) => {
    expect(parseTimeRange(range).getTime()).toBe(FIXED_NOW - hours * HOUR);
    expect(parseTimeRange(range, '7d').getTime()).toBe(FIXED_NOW - hours * HOUR);
  });

  it('未知范围默认回退 24h（统计口径）', () => {
    expect(parseTimeRange('bogus').getTime()).toBe(FIXED_NOW - 24 * HOUR);
    expect(parseTimeRange('').getTime()).toBe(FIXED_NOW - 24 * HOUR);
  });

  it('未知范围在导出口径回退 7d，不得被统计默认值覆盖', () => {
    expect(parseTimeRange('bogus', '7d').getTime()).toBe(FIXED_NOW - 168 * HOUR);
    expect(parseTimeRange('', '7d').getTime()).toBe(FIXED_NOW - 168 * HOUR);
  });
});