import { Module } from '@nestjs/common';
import { TelegramAccountPoolModule } from '../telegram-account-pool/telegram-account-pool.module';
import { TelegramMirrorModule } from '../telegram-mirror/telegram-mirror.module';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TelegramModule } from '../telegram/telegram.module';
import { FileModule } from '../file/file.module';
import { StorageModule } from '../storage/storage.module';
import { TelegramBotFileGrant } from '../common/entities/telegram-bot-file-grant.entity';
import { File } from '../common/entities/file.entity';
import { AlertModule } from '../alert/alert.module';
import { TelegramBotDailyUsage } from '../common/entities/telegram-bot-daily-usage.entity';
import { TelegramBotWhitelist } from '../common/entities/telegram-bot-whitelist.entity';
import { TelegramBotUserQuota } from '../common/entities/telegram-bot-user-quota.entity';
import { TelegramBotInboundTask } from '../common/entities/telegram-bot-inbound-task.entity';
import { TelegramBotUserBan } from '../common/entities/telegram-bot-user-ban.entity';
import { TelegramBotTokenCryptoService } from './telegram-bot-token-crypto.service';
import { TelegramBotConfigService } from './telegram-bot-config.service';
import { TelegramBotQuotaService } from './telegram-bot-quota.service';
import { TelegramBotGrantService } from './telegram-bot-grant.service';
import { TelegramBotAdminService } from './telegram-bot-admin.service';
import { TelegramBotCommandMenuService } from './telegram-bot-command-menu.service';
import { TelegramBotDispatchService } from './telegram-bot-dispatch.service';
import { BotMessageDeliveryService } from './bot-message-delivery.service';
import { BotCommandHandlerService } from './bot-command-handler.service';
import { TelegramBotPollingService } from './telegram-bot-polling.service';
import { TelegramBotPublicController } from './telegram-bot-public.controller';
import { TelegramBotAdminController } from './telegram-bot-admin.controller';
import { BotTransferTrackerService } from './bot-transfer-tracker.service';
import { TelegramBotInboundQueueService } from './telegram-bot-inbound-queue.service';
import { TelegramBotOperationsController } from './telegram-bot-operations.controller';
import { TelegramBotOperationsService } from './telegram-bot-operations.service';
import { GDriveCacheRetryService } from './gdrive-cache-retry.service';

/**
 * Telegram Bot 文件直链模块。
 *
 * 与既有 `TelegramModule`（出站文件存储）解耦：本模块负责入站长轮询、
 * document 提取、配额判定、直链签发与匿名下载端点。
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      TelegramBotFileGrant, TelegramBotDailyUsage, TelegramBotWhitelist, TelegramBotUserQuota, TelegramBotInboundTask, TelegramBotUserBan, File,
    ]),
    TelegramModule,
    // 复用 FileModule 导出的 FileCacheService（Range/断点续传与本地缓存）
    FileModule,
    // 多账号（Bot 账号池）：入站归属登记、副本扩散与按负载回源；未启用时不影响原链路
    TelegramAccountPoolModule,
    // 镜像备份触发（入站文件在 grant 持久化后入队；未启用时零开销）
    TelegramMirrorModule,
    // 可插拔存储路由（纯 Google 存储模式直传与直读回源）
    StorageModule,
    // Google 双写积压告警
    AlertModule,
  ],
  controllers: [TelegramBotPublicController, TelegramBotAdminController, TelegramBotOperationsController],
  providers: [
    TelegramBotTokenCryptoService,
    TelegramBotConfigService,
    TelegramBotQuotaService,
    TelegramBotGrantService,
    TelegramBotAdminService,
    TelegramBotCommandMenuService,
    TelegramBotInboundQueueService,
    TelegramBotOperationsService,
    TelegramBotDispatchService,
    BotMessageDeliveryService,
    BotCommandHandlerService,
    TelegramBotPollingService,
    BotTransferTrackerService,
    GDriveCacheRetryService,
  ],
  exports: [TelegramBotConfigService, TelegramBotGrantService, BotTransferTrackerService],
})
export class TelegramBotModule {}
