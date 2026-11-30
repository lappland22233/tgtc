import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { AdminAnalyticsService } from './admin-analytics.service';
import { AdminConfigService } from './admin-config.service';
import { SystemConfig } from '../common/entities/system-config.entity';
import { BannedIP } from '../common/entities/banned-ip.entity';
import { File } from '../common/entities/file.entity';
import { User } from '../common/entities/user.entity';
import { FileAccessLog } from '../common/entities/file-access-log.entity';
import { AccessLog } from '../common/entities/access-log.entity';
import { AuditLog } from '../common/entities/audit-log.entity';
import { Alert } from '../common/entities/alert.entity';
import { ExportService } from './export.service';
import { FileVerifyService } from './file-verify.service';
import { FileVerifyTask } from '../common/entities/file-verify-task.entity';
import { BullQueueModule } from '../jobs/bull-queue.module';
import { FileModule } from '../file/file.module';
import { MailerModule } from '../mailer/mailer.module';
import { AlertModule } from '../alert/alert.module';
// 可插拔存储后端：FileVerifyService 的非 TG 对象校验入口
import { StorageModule } from '../storage/storage.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([SystemConfig, BannedIP, File, User, FileAccessLog, AccessLog, AuditLog, Alert, FileVerifyTask]),
    BullQueueModule,
    FileModule,
    MailerModule,
    StorageModule,
    forwardRef(() => AlertModule),
  ],
  controllers: [AdminController],
  providers: [AdminService, AdminAnalyticsService, AdminConfigService, ExportService, FileVerifyService],
  exports: [AdminService, AdminAnalyticsService, AdminConfigService, FileVerifyService],
})
export class AdminModule {}
