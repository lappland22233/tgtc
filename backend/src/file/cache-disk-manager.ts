/**
 * 缓存磁盘管理器（FileCacheService 拆分出的非 Nest provider 类）
 *
 * 职责：
 * - 缓存路径解析与 fileId 校验（防路径穿越）。
 * - 目录总大小统计 / 磁盘空间检查（`.tmp`/`.spool` 跳过）。
 * - LRU 淘汰与 fileAccessMap 容量约束。
 * - 过期缓存清理（TTL）与失效文件的批量删除。
 * - 容量准备（超限/磁盘不足时先尝试 LRU 淘汰）。
 *
 * 设计说明：
 * - 不持有配置阈值（由调用方传入），保持无状态可复用。
 * - fileAccessMap 由 FileCacheService 持有并传入（会话协调器共用同一实例）。
 */
import { promises as fsp } from 'fs';
import * as path from 'path';

/**
 * 目录所在卷的可用字节数；无法探测时返回 null。
 *
 * 用 bavail（无特权进程实际可用的块数）而非 bfree（物理剩余块数）：
 * bfree 会把为 root/保留块计作可用，导致「看起来有空间实则写入 ENOSPC」。
 * 供磁盘余量告警与缓存容量判断共用同一口径。
 */
export function freeDiskBytes(dir: string): number | null {
  try {
    const { statfsSync } = require('fs');
    const stats = statfsSync(dir);
    const availBlocks = stats.bavail > 0 ? stats.bavail : 0;
    return stats.bsize * availBlocks;
  } catch {
    return null;
  }
}

export class CacheDiskManager {
  /**
   * 内存维护的缓存总大小（G4-03）。
   * - null = 尚未同步（首次需要时做一次全目录扫描初始化）。
   * - 之后每次 发布/淘汰/清理/失效 都在内存增量增减，容量判断 O(1)，
   *   避免每次冷未命中全目录 readdir+stat。
   */
  private cachedSizeBytes: number | null = null;
  /** 首次全目录扫描的 in-flight Promise，避免并发重复扫描 */
  private scanPromise: Promise<number> | null = null;
  /** 扫描完成前登记的发布增量（fileId → size），扫描结束后与目录结果去重合并 */
  private pendingRegistered = new Map<string, number>();
  /** 扫描完成前登记的删除（fileId），扫描结果若仍包含该文件则扣减 */
  private pendingUnregistered = new Set<string>();

  constructor(private readonly cacheDir: string) {}

  getCachePath(fileId: string): string {
    return path.join(this.cacheDir, fileId);
  }

  /** UUID 格式 + 路径穿越双重校验 */
  validateFileId(fileId: string): void {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(fileId)) {
      throw new Error(`非法的 fileId: ${fileId}`);
    }
    const resolved = path.resolve(this.cacheDir, fileId);
    // 含分隔符前缀校验，防止兄弟目录绕过 startsWith
    if (resolved !== this.cacheDir && !resolved.startsWith(this.cacheDir + path.sep)) {
      throw new Error(`路径穿越攻击: ${fileId}`);
    }
  }

  /** 获取缓存目录总大小（跳过 .tmp / .spool 临时文件）——O(1) 内存计数 */
  async getTotalCacheSize(): Promise<number> {
    if (this.cachedSizeBytes !== null) return this.cachedSizeBytes;
    if (!this.scanPromise) {
      this.scanPromise = this.finishInitialScan();
    }
    return this.scanPromise;
  }

  /**
   * 同步读取内存中的已发布缓存总量（供资源协调器的缓存逻辑容量预约使用）。
   * 返回 null 表示尚未完成首次全目录扫描；调用方应保守处理（按容量已满计并尽快触发扫描）。
   */
  getTotalCacheSizeSync(): number | null {
    return this.cachedSizeBytes;
  }

  /** 全目录扫描统计已发布缓存（仅在内存计数缺失时执行一次） */
  private async scanCacheEntries(): Promise<Map<string, number>> {
    const entries = new Map<string, number>();
    try {
      const files = await fsp.readdir(this.cacheDir);
      for (const f of files) {
        if (f.endsWith('.tmp') || f.endsWith('.spool')) continue;
        try {
          const stat = await fsp.stat(path.join(this.cacheDir, f));
          entries.set(f, stat.size);
        } catch { /* skip */ }
      }
    } catch {
      // 目录尚不存在时按空目录处理
    }
    return entries;
  }

  /** 完成首次扫描：目录总量 + 扫描窗口内的发布/删除，避免把计数写成仅含新文件 */
  private async finishInitialScan(): Promise<number> {
    const scanned = await this.scanCacheEntries();
    let total = 0;
    for (const size of scanned.values()) total += size;
    for (const [fileId, size] of this.pendingRegistered) {
      if (!scanned.has(fileId)) total += size;
    }
    for (const fileId of this.pendingUnregistered) {
      const scannedSize = scanned.get(fileId);
      if (scannedSize !== undefined) total -= scannedSize;
    }
    this.pendingRegistered.clear();
    this.pendingUnregistered.clear();
    this.cachedSizeBytes = Math.max(0, total);
    return this.cachedSizeBytes;
  }

  /** 记录一次缓存发布（rename 完成后），增量维护内存总大小（G4-03） */
  registerCache(fileId: string, size: number): void {
    if (this.cachedSizeBytes === null) {
      this.pendingRegistered.set(fileId, size);
      this.pendingUnregistered.delete(fileId);
      return;
    }
    this.cachedSizeBytes += size;
  }

  /** 从内存计数中扣减某文件的占用（淘汰/清理/失效/过期删除时调用） */
  unregisterCache(fileId: string, size?: number): void {
    if (this.cachedSizeBytes === null) {
      this.pendingUnregistered.add(fileId);
      this.pendingRegistered.delete(fileId);
      return;
    }
    this.cachedSizeBytes = Math.max(0, this.cachedSizeBytes - (size ?? 0));
  }

  /** 检查磁盘空间是否充足 */
  hasEnoughDiskSpace(minFreeDiskBytes: number): boolean {
    const freeBytes = freeDiskBytes(this.cacheDir);
    if (freeBytes === null) {
      // 无法获取磁盘信息时保守判定为空间不足（走 spool/直通），
      // 避免在磁盘不可用时乐观放行导致写入失败（G4-07）。
      this.warnOnStatfsFailure();
      return false;
    }
    return freeBytes >= minFreeDiskBytes;
  }

  /** 告警抑制：避免 statfs 持续失败时每次调用都刷一条 warn */
  private statfsWarned = false;

  private warnOnStatfsFailure(): void {
    if (this.statfsWarned) return;
    this.statfsWarned = true;
    // eslint-disable-next-line no-console
    console.warn(`[CacheDiskManager] statfs 失败，无法获取缓存盘剩余空间，将按空间不足处理（走 spool/直通）`);
  }

  /**
   * LRU 淘汰：按最近访问时间从远到近逐个删除缓存文件，
   * 直到释放足够的空间或没有更多可淘汰文件。
   * @returns 被淘汰的文件数
   */
  async evictLRU(
    targetFreeBytes: number,
    fileAccessMap: Map<string, number>,
    isPinned?: (fileId: string) => boolean,
  ): Promise<number> {
    let evicted = 0;

    try {
      const files = await fsp.readdir(this.cacheDir);
      // 收集所有缓存文件的访问时间和大小
      const entries: { name: string; accessTime: number; size: number }[] = [];
      for (const f of files) {
        if (f.endsWith('.tmp') || f.endsWith('.spool')) continue; // 跳过构建/重放临时文件
        // 正在被读取（follower / Range / 预热目标）或正在构建的缓存不淘汰：
        // Windows 下删除打开中的文件会失败（EBUSY），且会让在途下载中断
        if (isPinned?.(f)) continue;
        try {
          const stat = await fsp.stat(path.join(this.cacheDir, f));
          const accessTime = fileAccessMap.get(f) || stat.atimeMs;
          entries.push({ name: f, accessTime, size: stat.size });
        } catch {
          continue;
        }
      }

      // 按访问时间升序排列（最久未访问的排前面）
      entries.sort((a, b) => a.accessTime - b.accessTime);

      // 逐个淘汰直到空间充足（目标：释放 targetFreeBytes 字节）
      let freedBytes = 0;
      for (const entry of entries) {
        if (freedBytes >= targetFreeBytes) break;
        // 收集候选后、真正删除前可能有新读者 pin 住该文件，与 TTL 清理同样二次确认。
        if (isPinned?.(entry.name)) continue;
        try {
          await fsp.unlink(path.join(this.cacheDir, entry.name));
          fileAccessMap.delete(entry.name);
          freedBytes += entry.size;
          evicted++;
          this.unregisterCache(entry.name, entry.size);
        } catch {
          continue;
        }
      }
    } catch {
      // 淘汰过程失败不影响主流程
    }

    return evicted;
  }

  /** fileAccessMap 容量上限，超过则淘汰最久未访问的条目，杜绝无界增长 */
  static readonly ACCESS_MAP_MAX = 100000;

  /** 约束 fileAccessMap 规模：超限时从最久未访问的条目开始删除 */
  pruneAccessMap(fileAccessMap: Map<string, number>): void {
    if (fileAccessMap.size <= CacheDiskManager.ACCESS_MAP_MAX) return;
    // Map 按插入序迭代；先按访问时间升序排列再删除最旧的若干条
    const entries = [...fileAccessMap.entries()].sort((a, b) => a[1] - b[1]);
    const removeCount = fileAccessMap.size - CacheDiskManager.ACCESS_MAP_MAX;
    for (let i = 0; i < removeCount; i++) {
      fileAccessMap.delete(entries[i][0]);
    }
  }

  /**
   * LRU 淘汰节流窗口（G4-03）：冷未命中频繁触发时，同一窗口内只执行一次全目录
   * LRU 淘汰，其余请求直接按容量不足处理（走 spool），避免每次冷下载都阻塞在
   * readdir+stat+sort 上。
   */
  static readonly EVICT_THROTTLE_MS = 1000;

  /** 最近一次实际执行 LRU 淘汰的时间戳（0 = 尚未执行） */
  private lastEvictAt = 0;

  /**
   * 容量准备：超限 / 磁盘不足时尝试 LRU 淘汰（带节流），仍不满足则返回 false（走 spool）。
   * 容量判断基于 O(1) 内存计数，淘汰通过 evictLRU 更新同一计数，无需二次全目录扫描。
   */
  async prepareCacheCapacity(
    expectedSize: number,
    maxCacheSizeBytes: number,
    minFreeDiskBytes: number,
    fileAccessMap: Map<string, number>,
    isPinned?: (fileId: string) => boolean,
  ): Promise<boolean> {
    const totalSize = await this.getTotalCacheSize();
    if (totalSize + expectedSize > maxCacheSizeBytes) {
      if (this.shouldEvict()) {
        await this.evictLRU(totalSize + expectedSize - maxCacheSizeBytes, fileAccessMap, isPinned);
      }
      if ((await this.getTotalCacheSize()) + expectedSize > maxCacheSizeBytes) return false;
    }
    if (!this.hasEnoughDiskSpace(minFreeDiskBytes)) {
      if (this.shouldEvict()) {
        await this.evictLRU(Math.max(expectedSize, minFreeDiskBytes), fileAccessMap, isPinned);
      }
      if (!this.hasEnoughDiskSpace(minFreeDiskBytes)) return false;
    }
    return true;
  }

  /** 是否允许执行一次 LRU 淘汰（节流窗口内返回 false） */
  private shouldEvict(): boolean {
    const now = Date.now();
    if (now - this.lastEvictAt < CacheDiskManager.EVICT_THROTTLE_MS) return false;
    this.lastEvictAt = now;
    return true;
  }

  /**
   * 定时清理过期缓存（TTL）并同步清理 fileAccessMap 中已不存在的条目。
   * @returns 清理的文件数
   */
  async cleanupExpiredCache(
    cacheTtlMs: number,
    fileAccessMap: Map<string, number>,
    isBuilding: (fileId: string) => boolean,
    isPinned?: (fileId: string) => boolean,
    isActiveTemporaryFile?: (fullPath: string) => boolean,
  ): Promise<number> {
    const files = await fsp.readdir(this.cacheDir);
    const now = Date.now();
    let cleaned = 0;
    const surviving = new Set<string>();
    for (const f of files) {
      const fullPath = path.join(this.cacheDir, f);
      try {
        const stat = await fsp.stat(fullPath);
        if ((f.endsWith('.tmp') && isBuilding(f.slice(0, -4))) || isActiveTemporaryFile?.(fullPath)) {
          // 活动 spool/build 临时文件以随机后缀命名；按协调器登记的绝对路径保护，不能按 TTL 删除。
          surviving.add(f);
        } else if (isPinned?.(f)) {
          // 正在被读取的缓存：即使过期也保留，避免中断在途下载（下一轮清理再处理）
          surviving.add(f);
        } else if (now - stat.mtimeMs > cacheTtlMs) {
          // stat 之后可能有新 build/spool 或缓存读者登记；unlink 前再次确认保护状态。
          if (
            (f.endsWith('.tmp') && isBuilding(f.slice(0, -4)))
            || isActiveTemporaryFile?.(fullPath)
            || isPinned?.(f)
          ) {
            surviving.add(f);
            continue;
          }
          await fsp.unlink(fullPath);
          fileAccessMap.delete(f); // 同步清理 LRU 记录，防止 Map 泄漏
          if (!f.endsWith('.tmp') && !f.endsWith('.spool')) {
            this.unregisterCache(f, stat.size);
          }
          cleaned++;
        } else {
          surviving.add(f);
        }
      } catch {
        // 文件可能已被删除
      }
    }
    // 清理 fileAccessMap 中已不存在于磁盘的条目（被外部删除/淘汰的文件）
    for (const id of fileAccessMap.keys()) {
      if (!surviving.has(id)) fileAccessMap.delete(id);
    }
    return cleaned;
  }

  /** 失效文件：删除正式缓存 + 所有同名临时副本（幂等） */
  async unlinkAllCacheFiles(fileId: string, options?: { requireCommittedRemoval: boolean }): Promise<void> {
    const cachePath = this.getCachePath(fileId);
    // 正式缓存删除前记录大小，供内存计数扣减（G4-03）
    let cacheSize: number | undefined;
    try {
      const stat = await fsp.stat(cachePath);
      cacheSize = stat.size;
    } catch { /* 不存在则忽略 */ }
    await Promise.all([
      fsp.unlink(cachePath).catch((error: NodeJS.ErrnoException) => {
        if (options?.requireCommittedRemoval && error.code !== 'ENOENT') throw error;
      }),
      fsp.unlink(cachePath + '.tmp').catch(() => {}),
      fsp.unlink(cachePath + '.spool').catch(() => {}),
    ]);
    // 活动会话的临时文件命名是 `<cachePath>.<randomUUID>.tmp|.spool`（见 CacheSessionCoordinator），
    // 历史实现只删固定后缀，导致进程崩溃后的孤儿文件永远不会被这一步回收。
    await this.removeTempSiblings(cachePath);
    if (cacheSize !== undefined) this.unregisterCache(fileId, cacheSize);
  }

  /** 删除 `<cachePath>.<uuid>.tmp|.spool` 形式的临时兄弟文件（幂等，失败仅忽略） */
  private async removeTempSiblings(cachePath: string): Promise<void> {
    const dir = path.dirname(cachePath);
    const base = path.basename(cachePath);
    let entries: string[];
    try {
      entries = await fsp.readdir(dir);
    } catch {
      return;
    }
    const targets = entries.filter(
      (name) => name.startsWith(`${base}.`) && (name.endsWith('.tmp') || name.endsWith('.spool')),
    );
    await Promise.all(targets.map((name) => fsp.unlink(path.join(dir, name)).catch(() => {})));
  }
}
