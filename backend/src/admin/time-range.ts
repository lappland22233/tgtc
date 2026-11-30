const RANGE_HOURS: Record<string, number> = { '1h': 1, '24h': 24, '7d': 168, '30d': 720 };

/**
 * 时间范围字符串 → 起始时刻。
 *
 * `fallback` 必须显式保留：统计口径默认 24h，导出口径默认 7d，
 * 两者历史上就是不同默认值，统一成一个会静默改变导出的数据范围。
 */
export function parseTimeRange(timeRange: string, fallback: '24h' | '7d' = '24h'): Date {
  const hours = RANGE_HOURS[timeRange] ?? RANGE_HOURS[fallback];
  return new Date(Date.now() - hours * 3600 * 1000);
}