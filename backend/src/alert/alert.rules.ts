import { AlertLevel } from '../common/entities/alert.entity';
import { ConfigCacheService } from '../common/services/config-cache.service';
import { SEC_CONFIG_KEYS } from '../admin/security-config.defaults';

/** 预聚合指标（来自 access_log_metrics_1min 表） */
export interface AggregatedMetrics {
  totalRequests: number;
  qpsAvg: number;
  error5xxCount: number;
  error4xxCount: number;
  totalBandwidth: number;
  p95Duration: number;
  uniqueIps: number;
}

/** 告警规则定义 */
export interface AlertRule {
  id: string;
  name: string;
  level: AlertLevel;
  cooldownMinutes: number;
  evaluate: (metrics: AggregatedMetrics) => Promise<string | null>;
}

/** 评估结果 */
export interface AlertRuleEvaluation {
  ruleId: string;
  level: AlertLevel;
  title: string;
  message: string;
  context: Record<string, any>;
}

/**
 * 预聚合指标的时间窗口（秒）。access_log_metrics_1min 按 1 分钟窗口聚合，
 * 带宽 Mbps 换算依赖该窗口，集中定义为常量避免硬编码假设（P2）。
 */
const AGGREGATION_WINDOW_SECONDS = 60;

/**
 * 根据 ConfigCacheService 动态创建告警规则
 * 所有流量/错误阈值和冷却时间均可通过管理面板「安全配置→告警阈值配置」热更新
 *
 * 性能：所有配置项在创建时通过单次 Promise.all 并行读取（P3），
 * 规则闭包捕获解析后的数值；配置非法（NaN）时回退到默认值。
 */
export async function createAlertRules(configCache: ConfigCacheService): Promise<AlertRule[]> {
  const getNum = async (key: string, defaultVal: string): Promise<number> => {
    const parsed = parseFloat(await configCache.get(key, defaultVal));
    return Number.isFinite(parsed) ? parsed : parseFloat(defaultVal);
  };
  const getInt = async (key: string, defaultVal: string): Promise<number> => {
    const parsed = parseInt(await configCache.get(key, defaultVal), 10);
    return Number.isFinite(parsed) ? parsed : parseInt(defaultVal, 10);
  };

  // 并行读取全部阈值与冷却配置（原实现为 12 次串行 await）
  const [
    qpsWarning,
    qpsCritical,
    bandwidthMbps,
    err5xxRate,
    err5xxSpike,
    err4xxSpike,
    cooldownQpsWarn,
    cooldownQpsCrit,
    cooldownBandwidth,
    cooldown5xxRate,
    cooldown5xxSpike,
    cooldown4xxSpike,
  ] = await Promise.all([
    // 流量告警阈值
    getNum(SEC_CONFIG_KEYS.ALERT_QPS_WARNING, '100'),
    getNum(SEC_CONFIG_KEYS.ALERT_QPS_CRITICAL, '300'),
    getNum(SEC_CONFIG_KEYS.ALERT_BANDWIDTH_MBPS, '100'),
    // 错误告警阈值
    getNum(SEC_CONFIG_KEYS.ALERT_5XX_RATE, '0.1'),
    getNum(SEC_CONFIG_KEYS.ALERT_5XX_SPIKE, '50'),
    getNum(SEC_CONFIG_KEYS.ALERT_4XX_SPIKE, '200'),
    // 冷却时间
    getInt(SEC_CONFIG_KEYS.ALERT_COOLDOWN_QPS_WARN, '10'),
    getInt(SEC_CONFIG_KEYS.ALERT_COOLDOWN_QPS_CRIT, '5'),
    getInt(SEC_CONFIG_KEYS.ALERT_COOLDOWN_BANDWIDTH, '10'),
    getInt(SEC_CONFIG_KEYS.ALERT_COOLDOWN_5XX_RATE, '15'),
    getInt(SEC_CONFIG_KEYS.ALERT_COOLDOWN_5XX_SPIKE, '5'),
    getInt(SEC_CONFIG_KEYS.ALERT_COOLDOWN_4XX_SPIKE, '10'),
  ]);

  return [
    // ===== 流量告警 =====
    {
      id: 'TRAFFIC_QPS',
      name: 'QPS 偏高',
      level: AlertLevel.WARNING,
      cooldownMinutes: cooldownQpsWarn,
      evaluate: async (m) => {
        return m.qpsAvg > qpsWarning
          ? `当前 QPS: ${m.qpsAvg.toFixed(1)}，阈值: ${qpsWarning}，请求数: ${m.totalRequests}/min`
          : null;
      },
    },
    {
      id: 'TRAFFIC_QPS_CRIT',
      name: 'QPS 严重偏高',
      level: AlertLevel.CRITICAL,
      cooldownMinutes: cooldownQpsCrit,
      evaluate: async (m) => {
        return m.qpsAvg > qpsCritical
          ? `当前 QPS: ${m.qpsAvg.toFixed(1)}，阈值: ${qpsCritical}，请求数: ${m.totalRequests}/min`
          : null;
      },
    },
    {
      id: 'TRAFFIC_BANDWIDTH',
      name: '带宽偏高',
      level: AlertLevel.WARNING,
      cooldownMinutes: cooldownBandwidth,
      evaluate: async (m) => {
        const mbps = Number(m.totalBandwidth) / (AGGREGATION_WINDOW_SECONDS * 1024 * 1024);
        return mbps > bandwidthMbps ? `带宽: ${mbps.toFixed(1)} Mbps，阈值: ${bandwidthMbps} Mbps` : null;
      },
    },

    // ===== 错误告警 =====
    {
      id: 'ERROR_5XX_RATE',
      name: '5xx 错误率偏高',
      level: AlertLevel.CRITICAL,
      cooldownMinutes: cooldown5xxRate,
      evaluate: async (m) => {
        if (m.totalRequests === 0) return null;
        const rate = m.error5xxCount / m.totalRequests;
        return rate > err5xxRate
          ? `5xx: ${m.error5xxCount}/${m.totalRequests} (${(rate * 100).toFixed(1)}%)，阈值: ${(err5xxRate * 100).toFixed(1)}%`
          : null;
      },
    },
    {
      id: 'ERROR_5XX_SPIKE',
      name: '5xx 错误激增',
      level: AlertLevel.WARNING,
      cooldownMinutes: cooldown5xxSpike,
      evaluate: async (m) => {
        return m.error5xxCount > err5xxSpike
          ? `5xx 错误: ${m.error5xxCount} 次，阈值: ${err5xxSpike} 次`
          : null;
      },
    },
    {
      id: 'ERROR_404_SPIKE',
      name: '404 错误激增',
      level: AlertLevel.WARNING,
      cooldownMinutes: cooldown4xxSpike,
      evaluate: async (m) => {
        return m.error4xxCount > err4xxSpike
          ? `4xx 错误: ${m.error4xxCount} 次，阈值: ${err4xxSpike} 次`
          : null;
      },
    },

    // ===== 安全告警（由 attack-detection processor 触发） =====
    {
      id: 'SEC_IP_FLOOD',
      name: '单IP高频访问',
      level: AlertLevel.CRITICAL,
      cooldownMinutes: 5,
      evaluate: async () => null,
    },
    {
      id: 'SEC_BRUTE_FORCE',
      name: '登录爆破',
      level: AlertLevel.CRITICAL,
      cooldownMinutes: 15,
      evaluate: async () => null,
    },
    {
      id: 'SEC_ABNORMAL_DOWNLOAD',
      name: '异常下载',
      level: AlertLevel.WARNING,
      cooldownMinutes: 30,
      evaluate: async () => null,
    },

    // ===== Bot 账号池告警（由 TelegramAccountPoolAlertService 按运行状态触发，非流量指标驱动） =====
    // 这些规则的 evaluate 恒为 null：触发条件依赖账号池运行态（冷却/回退率/复制失败），
    // 由池模块周期性采集后走 `AlertEngineService.createAlerts()`；此处仅声明级别与冷却。
    {
      id: 'BOT_POOL_ALL_UNAVAILABLE',
      name: 'Bot 账号池全部不可用',
      level: AlertLevel.CRITICAL,
      cooldownMinutes: 5,
      evaluate: async () => null,
    },
    {
      id: 'BOT_POOL_FALLBACK_RATE',
      name: 'Bot 账号池回退率偏高',
      level: AlertLevel.WARNING,
      cooldownMinutes: 15,
      evaluate: async () => null,
    },
    {
      id: 'BOT_REPLY_FAILING',
      name: 'Bot 入站回复失败',
      level: AlertLevel.WARNING,
      cooldownMinutes: 15,
      evaluate: async () => null,
    },

    // ===== 副本扩散（策略 B：用户账号中继）告警 =====
    // 与账号池同构：evaluate 恒为 null，触发条件由 `TelegramAccountPoolAlertService`
    // 采集「中继能力快照 / 轮次增量 / 观测降级标记 / 大文件覆盖率」后走 createAlerts 触发；
    // 此处只声明级别与冷却（冷却值是运维排障节奏的下限，不是可调阈值）。
    {
      id: 'RELAY_NOT_READY',
      name: '用户账号中继未就绪',
      level: AlertLevel.CRITICAL,
      cooldownMinutes: 60,
      evaluate: async () => null,
    },
    {
      id: 'RELAY_FAILURE_BURST',
      name: '用户账号中继持续失败',
      level: AlertLevel.WARNING,
      cooldownMinutes: 15,
      evaluate: async () => null,
    },
    {
      id: 'RELAY_CLAIM_TIMEOUT_BURST',
      name: '中继成功但无人认领副本',
      level: AlertLevel.WARNING,
      cooldownMinutes: 15,
      evaluate: async () => null,
    },
    {
      id: 'LARGE_FILE_COVERAGE_DEGRADED',
      name: '大文件副本覆盖率退化',
      level: AlertLevel.WARNING,
      cooldownMinutes: 360,
      evaluate: async () => null,
    },
    {
      id: 'REPLICATION_OBSERVABILITY_GAP',
      name: '副本扩散观测数据缺失',
      level: AlertLevel.WARNING,
      cooldownMinutes: 120,
      evaluate: async () => null,
    },

    // ===== 文件镜像备份告警（由 TelegramMirrorAlertService 按任务状态触发） =====
    // 与账号池同构：evaluate 恒为 null，触发条件由镜像模块周期采集后走 createAlerts。
    // 阈值为保守默认值，必须在预发布基线测试后冻结并写入灰度记录。
    {
      id: 'MIRROR_FAILURE_STREAK',
      name: '镜像连续失败',
      level: AlertLevel.CRITICAL,
      cooldownMinutes: 15,
      evaluate: async () => null,
    },
    {
      id: 'MIRROR_SUCCESS_RATE_LOW',
      name: '镜像备份成功率偏低',
      level: AlertLevel.WARNING,
      cooldownMinutes: 30,
      evaluate: async () => null,
    },
    {
      id: 'MIRROR_USER_SESSION_EXPIRED',
      name: '镜像用户账号 session 失效',
      level: AlertLevel.WARNING,
      cooldownMinutes: 60,
      evaluate: async () => null,
    },
    {
      id: 'MIRROR_TARGET_PERMISSION_LOST',
      name: '镜像备份群权限丢失',
      level: AlertLevel.CRITICAL,
      cooldownMinutes: 30,
      evaluate: async () => null,
    },
    {
      id: 'MIRROR_MAIN_CHAT_UNAVAILABLE',
      name: '镜像主群搬运不可用',
      level: AlertLevel.CRITICAL,
      cooldownMinutes: 30,
      evaluate: async () => null,
    },
    {
      id: 'MIRROR_QUEUE_BACKLOG',
      name: '镜像任务队列积压',
      level: AlertLevel.WARNING,
      cooldownMinutes: 30,
      evaluate: async () => null,
    },
    {
      id: 'MIRROR_BACKUP_STALLED',
      name: '主文件成功但备份长期未完成',
      level: AlertLevel.WARNING,
      cooldownMinutes: 60,
      evaluate: async () => null,
    },
    {
      id: 'MIRROR_NO_ENABLED_RULES',
      name: '镜像已开启但没有启用中的规则',
      level: AlertLevel.CRITICAL,
      cooldownMinutes: 120,
      evaluate: async () => null,
    },

    // ===== 可插拔存储后端告警（由 StorageBackendsService 按容量状态触发） =====
    // 与账号池同构：evaluate 恒为 null，GDrive 存储池全部账号配额耗尽/不可调度时
    // 由配额刷新 cron 与上传选号失败路径走 createAlerts 触发；此处只声明级别与冷却。
    {
      id: 'STORAGE_CAPACITY_EXHAUSTED',
      name: '存储池容量耗尽',
      level: AlertLevel.CRITICAL,
      cooldownMinutes: 30,
      evaluate: async () => null,
    },

    // ===== Google 双写积压（由 GDriveCacheRetryService 每轮扫描后触发） =====
    {
      id: 'GDRIVE_CACHE_BACKLOG',
      name: 'Google 双写积压',
      level: AlertLevel.WARNING,
      cooldownMinutes: 30,
      evaluate: async () => null,
    },

    // ===== 运维基础设施告警（由 OpsObservationService 进程内定时触发） =====
    // 刻意不挂在 Bull 上：Redis 挂掉时队列任务全部停摆，若观测本身也在队列里
    // 就永远看不到故障。这三条是 dead-man switch，必须由进程内定时器驱动。
    {
      id: 'OPS_DISK_LOW',
      name: '缓存/上传盘余量不足',
      level: AlertLevel.CRITICAL,
      cooldownMinutes: 30,
      evaluate: async () => null,
    },
    {
      id: 'OPS_UPLOAD_QUEUE_BACKLOG',
      name: '上传/校验队列积压',
      level: AlertLevel.WARNING,
      cooldownMinutes: 30,
      evaluate: async () => null,
    },
    {
      id: 'OPS_SCHEDULER_STALLED',
      name: '任务调度停摆（Redis 不可用或消费者不前进）',
      level: AlertLevel.CRITICAL,
      cooldownMinutes: 15,
      evaluate: async () => null,
    },
    {
      id: 'OPS_PERIODIC_TASK_STALLED',
      name: '进程内周期任务停摆（内存清理/租约/待结算不再推进）',
      level: AlertLevel.CRITICAL,
      cooldownMinutes: 15,
      evaluate: async () => null,
    },
  ];
}

/**
 * 同步获取所有告警规则的元数据（不含阈值评估逻辑）
 * 用于 AlertService.getRules() 返回给前端展示
 */
export function getAlertRuleMetadata() {
  return [
    { id: 'TRAFFIC_QPS', name: 'QPS 偏高', level: AlertLevel.WARNING },
    { id: 'TRAFFIC_QPS_CRIT', name: 'QPS 严重偏高', level: AlertLevel.CRITICAL },
    { id: 'TRAFFIC_BANDWIDTH', name: '带宽偏高', level: AlertLevel.WARNING },
    { id: 'ERROR_5XX_RATE', name: '5xx 错误率偏高', level: AlertLevel.CRITICAL },
    { id: 'ERROR_5XX_SPIKE', name: '5xx 错误激增', level: AlertLevel.WARNING },
    { id: 'ERROR_404_SPIKE', name: '404 错误激增', level: AlertLevel.WARNING },
    { id: 'SEC_IP_FLOOD', name: '单IP高频访问', level: AlertLevel.CRITICAL },
    { id: 'SEC_BRUTE_FORCE', name: '登录爆破', level: AlertLevel.CRITICAL },
    { id: 'SEC_ABNORMAL_DOWNLOAD', name: '异常下载', level: AlertLevel.WARNING },
    { id: 'BOT_POOL_ALL_UNAVAILABLE', name: 'Bot 账号池全部不可用', level: AlertLevel.CRITICAL },
    { id: 'BOT_POOL_FALLBACK_RATE', name: 'Bot 账号池回退率偏高', level: AlertLevel.WARNING },
    { id: 'BOT_REPLY_FAILING', name: 'Bot 入站回复失败', level: AlertLevel.WARNING },
    { id: 'RELAY_NOT_READY', name: '用户账号中继未就绪', level: AlertLevel.CRITICAL },
    { id: 'RELAY_FAILURE_BURST', name: '用户账号中继持续失败', level: AlertLevel.WARNING },
    { id: 'RELAY_CLAIM_TIMEOUT_BURST', name: '中继成功但无人认领副本', level: AlertLevel.WARNING },
    { id: 'LARGE_FILE_COVERAGE_DEGRADED', name: '大文件副本覆盖率退化', level: AlertLevel.WARNING },
    { id: 'REPLICATION_OBSERVABILITY_GAP', name: '副本扩散观测数据缺失', level: AlertLevel.WARNING },
    { id: 'MIRROR_FAILURE_STREAK', name: '镜像连续失败', level: AlertLevel.CRITICAL },
    { id: 'MIRROR_SUCCESS_RATE_LOW', name: '镜像备份成功率偏低', level: AlertLevel.WARNING },
    { id: 'MIRROR_USER_SESSION_EXPIRED', name: '镜像用户账号 session 失效', level: AlertLevel.WARNING },
    { id: 'MIRROR_TARGET_PERMISSION_LOST', name: '镜像备份群权限丢失', level: AlertLevel.CRITICAL },
    { id: 'MIRROR_MAIN_CHAT_UNAVAILABLE', name: '镜像主群搬运不可用', level: AlertLevel.CRITICAL },
    { id: 'MIRROR_QUEUE_BACKLOG', name: '镜像任务队列积压', level: AlertLevel.WARNING },
    { id: 'MIRROR_BACKUP_STALLED', name: '主文件成功但备份长期未完成', level: AlertLevel.WARNING },
    { id: 'MIRROR_NO_ENABLED_RULES', name: '镜像已开启但没有启用中的规则', level: AlertLevel.CRITICAL },
    { id: 'STORAGE_CAPACITY_EXHAUSTED', name: '存储池容量耗尽', level: AlertLevel.CRITICAL },
    { id: 'GDRIVE_CACHE_BACKLOG', name: 'Google 双写积压', level: AlertLevel.WARNING },
    { id: 'OPS_DISK_LOW', name: '缓存/上传盘余量不足', level: AlertLevel.CRITICAL },
    { id: 'OPS_UPLOAD_QUEUE_BACKLOG', name: '上传/校验队列积压', level: AlertLevel.WARNING },
    { id: 'OPS_SCHEDULER_STALLED', name: '任务调度停摆（Redis 不可用或消费者不前进）', level: AlertLevel.CRITICAL },
    { id: 'OPS_PERIODIC_TASK_STALLED', name: '进程内周期任务停摆（内存清理/租约/待结算不再推进）', level: AlertLevel.CRITICAL },
  ];
}
