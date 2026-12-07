/**
 * Google 缓存双写（网页上传 files / Bot 直链 grants）共用的重试策略。
 *
 * 只用常量而不是环境变量：重试节奏属于实现细节，暴露成配置只会扩大运维面。
 */
export const GDRIVE_CACHE_LEASE_MS = 10 * 60 * 1000;
export const GDRIVE_CACHE_BACKOFF_BASE_MS = 5 * 60 * 1000;
export const GDRIVE_CACHE_BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;
export const GDRIVE_CACHE_BACKLOG_THRESHOLD = 5;

/** 第 n 次失败后的等待时长：5min 起，指数退避，上限 6h */
export function gdriveCacheBackoffMs(attempts: number): number {
  const n = Math.max(1, Math.floor(attempts) || 1);
  return Math.min(GDRIVE_CACHE_BACKOFF_MAX_MS, GDRIVE_CACHE_BACKOFF_BASE_MS * 2 ** (n - 1));
}

/**
 * A-03：上传期间的租约续期定时器。
 *
 * 行级 lease 只有 10 分钟，大文件传输常超过它；不续期会让重试扫描抢到仍在跑的行，
 * 并发上传同一对象并在完成后互相覆盖 objectRef、留下孤儿。
 * 网页上传（files）与 Bot 直链（grants）此前各写一份完全相同的实现，此处收敛为一份。
 *
 * 周期取 lease 的一半且不低于 30s；定时器 unref，不阻止进程退出。
 * 续期失败只吞掉——下一轮会再试，租约真过期时由 CAS 抢占负责收敛。
 */
export function startGDriveCacheLeaseRenewal(renew: () => Promise<unknown>): NodeJS.Timeout {
  const timer = setInterval(() => {
    void renew().catch(() => undefined);
  }, Math.max(30_000, Math.floor(GDRIVE_CACHE_LEASE_MS / 2)));
  timer.unref?.();
  return timer;
}
