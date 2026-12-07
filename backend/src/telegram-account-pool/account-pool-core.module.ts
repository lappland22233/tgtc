import { Global, Module } from '@nestjs/common';
import { TelegramAccountClientService } from './telegram-account-client.service';
import { TelegramAccountPoolService } from './telegram-account-pool.service';
import { ACCOUNT_POOL_PORT } from './account-pool.port';

/**
 * A-08：账号池**内核**（账号生命周期 + Bot HTTP 客户端 + 只读端口绑定）。
 *
 * 单独成全局模块，是为了让复制/中继模块能拿到 ACCOUNT_POOL_PORT 与账号客户端，
 * 而**不必 import 账号池编排模块**——后者要装配复制侧，双向 import 即成环。
 *
 * 依赖方向：内核 → 无（只依赖 ConfigService 与全局 PeriodicTaskRegistry）；
 * 复制模块 → 内核（经全局导出）；编排模块 → 复制模块 + 内核。单向无环。
 */
@Global()
@Module({
  providers: [
    TelegramAccountPoolService,
    TelegramAccountClientService,
    { provide: ACCOUNT_POOL_PORT, useExisting: TelegramAccountPoolService },
  ],
  exports: [TelegramAccountPoolService, TelegramAccountClientService, ACCOUNT_POOL_PORT],
})
export class AccountPoolCoreModule {}