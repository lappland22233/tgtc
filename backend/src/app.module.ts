import { Module, OnApplicationShutdown } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
import { createDatabaseOptions } from './database/database.config';
import { AuthModule } from './auth/auth.module';
import { UserModule } from './user/user.module';
import { FileModule } from './file/file.module';
import { FolderModule } from './folder/folder.module';
import { ShareModule } from './share/share.module';
import { AdminModule } from './admin/admin.module';
import { AppConfigModule } from './config/config.module';
import { TasksModule } from './tasks/tasks.module';
import { ConfigCacheModule } from './common/services/config-cache.module';
import { RateLimitModule } from './common/services/rate-limit.module';
import { AuditModule } from './common/services/audit.module';
import { DirectoryNamespaceModule } from './common/services/directory-namespace.module';
import { StreamResponderModule } from './common/services/stream-responder.module';
import { AccessLogModule } from './common/access-log.module';
import { JobsModule } from './jobs/jobs.module';
import { PeriodicTaskModule } from './jobs/periodic-task.module';
import { AccountPoolCoreModule } from './telegram-account-pool/account-pool-core.module';
import { shutdownBcryptPool } from './common/utils/bcrypt-pool';
import { AlertModule } from './alert/alert.module';
import { TelegramModule } from './telegram/telegram.module';
import { SecurityModule } from './security/security.module';
import { TagModule } from './tag/tag.module';
import { PublicConfigModule } from './public-config/public-config.module';
import { HealthModule } from './health/health.module';
import { ApiKeyModule } from './api-key/api-key.module';
import { TelegramBotModule } from './telegram-bot/telegram-bot.module';
import { TelegramAccountPoolModule } from './telegram-account-pool/telegram-account-pool.module';
import { TelegramAccountsModule } from './telegram-accounts/telegram-accounts.module';
import { TelegramMirrorModule } from './telegram-mirror/telegram-mirror.module';
import { StorageModule } from './storage/storage.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
    }),
    ScheduleModule.forRoot(),
    TypeOrmModule.forRoot(createDatabaseOptions()),
    AuthModule,
    UserModule,
    FileModule,
    FolderModule,
    ShareModule,
    AdminModule,
    AppConfigModule,
    TasksModule,
    ConfigCacheModule,
    RateLimitModule,
    AuditModule,
    DirectoryNamespaceModule,
    StreamResponderModule,
    AccessLogModule,
    PeriodicTaskModule,
    AccountPoolCoreModule,
    JobsModule,
    AlertModule,
    SecurityModule,
    TagModule,
    PublicConfigModule,
    HealthModule,
    TelegramModule,
    ApiKeyModule,
    TelegramBotModule,
    TelegramAccountPoolModule,
    // 账号池后台管理（账号 CRUD、凭据加密托管、三层开关）与镜像规则/任务
    TelegramAccountsModule,
    TelegramMirrorModule,
    // 可插拔存储后端（S3 / WebDAV / Google Drive 账号池）；TG 链路不受影响
    StorageModule,
  ],
})
export class AppModule implements OnApplicationShutdown {
  onApplicationShutdown(): void {
    // bcrypt worker 池是模块单例（非 provider），在此显式收尾
    shutdownBcryptPool();
  }
}
