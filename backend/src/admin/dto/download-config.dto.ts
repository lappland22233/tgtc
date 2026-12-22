import { IsBoolean, IsIn, IsInt, IsNumber, IsOptional, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { UPSTREAM_QUEUE_POLICIES, type UpstreamQueuePolicy } from '../../common/constants/download-config';

/**
 * 下载资源调度配置（FILE_DOWNLOAD_*）。
 * 全部可选：只提交需要变更的字段，热更新只影响后续任务的准入判断。
 */
export class DownloadConfigDto {
  /** 全部在途任务未写入预约总上限（GB，0 = 仅受物理空间约束） */
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(10000)
  maxReservedGB?: number;

  /** 上游冷回源的全局权重预算（1-128；按有效 Bot 数自动扩缩容） */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(128)
  maxConcurrentUpstreams?: number;

  /** 等待队列容量（磁盘与上游共用） */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10000)
  queueCapacity?: number;

  /** 排队等待上限（秒） */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(86400)
  queueTimeoutSeconds?: number;

  /** spool 最后一个消费者离开后的复用宽限期（秒） */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(3600)
  spoolGraceSeconds?: number;

  /** 有界滚动缓冲直通的窗口大小（MB，1-4）：值越小内存占用越低、吞吐越依赖上游速度 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(4)
  directWindowMB?: number;

  /** 直接下载端点（非任务化）允许的有限等待上限（秒），0 表示不等待 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(600)
  directWaitSeconds?: number;

  /** 下载任务状态保留时间（秒） */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(60)
  @Max(86400)
  taskRetentionSeconds?: number;

  /**
   * 上游等待项选择策略：
   * - `strict_fifo`：严格 FIFO（紧急回退，保持既有行为）；
   * - `bounded_fit`：前 N 个等待项内适配优先，避免大文件队首长期阻塞小文件。
   */
  @IsOptional()
  @IsIn(UPSTREAM_QUEUE_POLICIES)
  upstreamQueuePolicy?: UpstreamQueuePolicy;

  /** 全局权重预算自动扩缩容开关（关闭后预算只由人工设置） */
  @IsOptional()
  @IsBoolean()
  autoCapacityEnabled?: boolean;

  /**
   * 下载优先使用 Premium 用户账号（MTProto）回源。
   *
   * 临时能力：关闭即回到纯 Bot 链路，用于 30 天后一键回退。
   */
  @IsOptional()
  @IsBoolean()
  preferUserAccount?: boolean;

  /** 单 user 账号同时开出的 MTProto 回源流上限（1-32） */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(32)
  userStreamMaxConcurrency?: number;

  /** user 账号瞬时失败（network / other）的冷却时长（秒，1-600） */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(600)
  userFailureCooldownSeconds?: number;

  /** 单次批量下载允许的文件数（1-200） */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  maxBatchFiles?: number;

  /** 全进程同时活跃的流式下载响应上限（8-4096） */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(8)
  @Max(4096)
  maxActiveStreams?: number;

  /** 单个登录用户同时活跃的下载响应上限（1-64） */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(64)
  maxActiveStreamsPerUser?: number;

  /** 单个匿名 IP 同时活跃的下载响应上限（1-128） */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(128)
  maxActiveStreamsPerIp?: number;

  /** 单个用户未交接的 queued/streamable 任务上限（1-64） */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(64)
  maxActiveTasksPerUser?: number;
}
