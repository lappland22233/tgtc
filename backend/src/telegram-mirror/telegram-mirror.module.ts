import { Logger, Module, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AlertModule } from '../alert/alert.module';
import { BullQueueModule } from '../jobs/bull-queue.module';
import { File } from '../common/entities/file.entity';
import { TelegramBotFileGrant } from '../common/entities/telegram-bot-file-grant.entity';
import { TelegramMirrorRule } from '../common/entities/telegram-mirror-rule.entity';
import { TelegramMirrorTask } from '../common/entities/telegram-mirror-task.entity';
import { TelegramMainChatAnchor } from '../common/entities/telegram-main-chat-anchor.entity';
import { TelegramAccountsModule } from '../telegram-accounts/telegram-accounts.module';
import { TelegramAccountPoolModule } from '../telegram-account-pool/telegram-account-pool.module';
import { TelegramUserModule } from '../telegram-user/telegram-user.module';
import { TelegramMirrorController } from './telegram-mirror.controller';
import { TelegramMirrorConfigService } from './telegram-mirror-config.service';
import { TelegramMirrorTaskService } from './telegram-mirror-task.service';
import { TelegramMirrorSourceService } from './telegram-mirror-source.service';
import { TelegramMainChatAnchorService } from './telegram-main-chat-anchor.service';
import { TelegramUserCopyService } from './telegram-user-copy.service';
import { TelegramMirrorMetricsService } from './telegram-mirror-metrics.service';
import { TelegramMirrorAlertService } from './telegram-mirror-alert.service';
import { TelegramMirrorTriggerService } from './telegram-mirror-trigger.service';
import { TelegramMirrorBackfillService } from './telegram-mirror-backfill.service';
import { TelegramMirrorLazyTriggerService } from './telegram-mirror-lazy-trigger.service';
import { TelegramMirrorProcessor } from './telegram-mirror.processor';
import { PeriodicTaskRegistry } from '../jobs/periodic-task.registry';

/** 镜像告警采集间隔（毫秒） */
const MIRROR_ALERT_INTERVAL_MS = 60_000;

/**
 * 文件镜像备份模块。
 *
 * 依赖方向（单向，无环）：
 * - → `TelegramAccountsModule`（账号主数据、凭据解密、能力开关）
 * - → `TelegramAccountPoolModule`（账号级 Telegram 客户端、副本事实表、账号感知回源）
 * - → `TelegramUserModule`（MTProto 无源复制）
 * - → `BullQueueModule`（`telegram-mirror` 队列与消费者）
 *
 * `TelegramModule` 为 @Global（`TelegramService` 单账号链路）故无需显式导入。
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      TelegramMirrorRule,
      TelegramMirrorTask,
      File,
      TelegramBotFileGrant,
      TelegramMainChatAnchor,
    ]),
    BullQueueModule,
    AlertModule,
    TelegramAccountsModule,
    TelegramAccountPoolModule,
    TelegramUserModule,
  ],
  controllers: [TelegramMirrorController],
  providers: [
    TelegramMirrorConfigService,
    TelegramMirrorTaskService,
    TelegramMirrorSourceService,
    TelegramMainChatAnchorService,
    TelegramUserCopyService,
    TelegramMirrorMetricsService,
    TelegramMirrorAlertService,
    TelegramMirrorTriggerService,
    TelegramMirrorBackfillService,
    // 下载期懒触发补扩散（老文件副本补齐）：只建单、零字节、fail-open
    TelegramMirrorLazyTriggerService,
    TelegramMirrorProcessor,
  ],
  exports: [
    TelegramMirrorConfigService,
    TelegramMirrorTriggerService,
    TelegramMirrorMetricsService,
    // 主群锚点的**只读查询**被下载链路复用（`UserPreferredDownloadService` 需要它
    // 判定「用户账号能否读到这条消息」）。导出的是服务本身，写路径仍只在本模块内。
    TelegramMainChatAnchorService,
    // 供 file 模块在站内下载回源时调用（下载仅「问一声」，不等待结果）
    TelegramMirrorLazyTriggerService,
  ],
})
export class TelegramMirrorModule implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(TelegramMirrorModule.name);
  private stopAlerts: (() => void) | null = null;

  constructor(
    private readonly alerts: TelegramMirrorAlertService,
    private readonly periodic: PeriodicTaskRegistry,
  ) {}

  /**
   * 镜像告警定时采集。
   *
   * 为什么在模块内驱动而不是新增 Bull 队列：单后端实例语义下，一个 unref 定时器
   * 足够且成本更低（与 `TelegramAccountPoolModule` 的告警采集保持一致）。
   * 无论镜像开关是否开启都会采集：任务状态是事实，告警需要能反映「关了开关但仍有积压」。
   */
  onModuleInit(): void {
    this.stopAlerts = this.periodic.register('mirror-alerts', MIRROR_ALERT_INTERVAL_MS, () => this.alerts.runOnce());
    this.logger.log(`镜像告警采集已启用：每 ${MIRROR_ALERT_INTERVAL_MS / 1000}s 一次`);
  }

  onApplicationShutdown(): void {
    this.stopAlerts?.();
    this.stopAlerts = null;
  }
}
