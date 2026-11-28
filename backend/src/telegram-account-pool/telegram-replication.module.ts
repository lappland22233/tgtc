import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { File } from '../common/entities/file.entity';
import { TelegramAccount } from '../common/entities/telegram-account.entity';
import { TelegramFileCopy } from '../common/entities/telegram-file-copy.entity';
import { TelegramMirrorRule } from '../common/entities/telegram-mirror-rule.entity';
import { TelegramReplicationAttempt } from '../common/entities/telegram-replication-attempt.entity';
import { TelegramAccountCredentialModule } from '../telegram-accounts/telegram-account-credential.module';
import { TelegramUserModule } from '../telegram-user/telegram-user.module';
import { FileCopyService } from './file-copy.service';
import { RelayCapabilityService } from './relay-capability.service';
import { ReplicationAttemptService } from './replication-attempt.service';
import { ReplicaTargetResolver } from './replica-target.resolver';
import { ReplicationClaimSweeperService } from './replication-claim-sweeper.service';
import { UserAccountDirectoryService } from './user-account-directory.service';
import { UserRelayService } from './user-relay.service';

/**
 * A-08：复制事实域（副本表 / 扩散轮次 / 中继能力与目标 / 用户账号目录）。
 *
 * 从账号池上帝模块拆出：这里只负责「文件在哪些账号上有副本、扩散到哪一步」，
 * 不参与账号生命周期编排（探测、告警、权重预算仍在编排模块）。
 *
 * 对账号池的依赖一律走 AccountPoolCoreModule 的全局导出
 * （ACCOUNT_POOL_PORT 与账号客户端），**不 import 编排模块**，故无环。
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([TelegramFileCopy, TelegramReplicationAttempt, File, TelegramAccount, TelegramMirrorRule]),
    TelegramUserModule,
    TelegramAccountCredentialModule,
  ],
  providers: [
    FileCopyService,
    ReplicationAttemptService,
    ReplicaTargetResolver,
    ReplicationClaimSweeperService,
    RelayCapabilityService,
    UserAccountDirectoryService,
    UserRelayService,
  ],
  exports: [
    FileCopyService,
    ReplicationAttemptService,
    ReplicaTargetResolver,
    ReplicationClaimSweeperService,
    RelayCapabilityService,
    UserAccountDirectoryService,
    UserRelayService,
  ],
})
export class TelegramReplicationModule {}