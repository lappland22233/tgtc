import { startGDriveCacheLeaseRenewal, GDRIVE_CACHE_LEASE_MS } from './gdrive-cache-backoff';

/**
 * A-03：网页上传与 Bot 直链此前各写一份完全相同的续期定时器，现收敛为一份。
 * 关键不变量：周期为 lease 一半且不低于 30s、unref、续期失败不外抛。
 */
describe('startGDriveCacheLeaseRenewal（共享续期定时器）', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('按 lease 一半的周期调用续期', async () => {
    const renew = jest.fn(async () => undefined);
    const timer = startGDriveCacheLeaseRenewal(renew);
    const period = Math.max(30_000, Math.floor(GDRIVE_CACHE_LEASE_MS / 2));
    expect(period).toBe(GDRIVE_CACHE_LEASE_MS / 2);

    await jest.advanceTimersByTimeAsync(period);
    expect(renew).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(period * 2);
    expect(renew).toHaveBeenCalledTimes(3);
    clearInterval(timer);
  });

  it('续期抛错被吞掉，后续周期照常执行', async () => {
    const renew = jest.fn()
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValue(undefined);
    const timer = startGDriveCacheLeaseRenewal(renew);
    const period = Math.max(30_000, Math.floor(GDRIVE_CACHE_LEASE_MS / 2));
    await jest.advanceTimersByTimeAsync(period * 2);
    expect(renew).toHaveBeenCalledTimes(2);
    clearInterval(timer);
  });

  it('clearInterval 后不再续期', async () => {
    const renew = jest.fn(async () => undefined);
    const timer = startGDriveCacheLeaseRenewal(renew);
    clearInterval(timer);
    await jest.advanceTimersByTimeAsync(GDRIVE_CACHE_LEASE_MS * 2);
    expect(renew).not.toHaveBeenCalled();
  });
});
