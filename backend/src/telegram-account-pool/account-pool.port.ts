import type { AccountPoolCounterKey, AccountPoolSnapshot, TelegramAccountConfig } from './telegram-account-pool.types';

/**
 * A-08：复制/中继域对账号池的**只读 + 计数**窄端口。
 *
 * 此前 ReplicationClaimSweeper / RelayCapability / ReplicaTargetResolver / FileCopy
 * 直接注入 TelegramAccountPoolService，导致「复制事实」与「账号生命周期」在模块层
 * 互相牵住，无法拆分（复制侧依赖池，池模块又要装配复制侧 → 环）。
 *
 * 实测这四个服务用到的池能力只有下面四项，故以端口替代整服务依赖：
 * 复制域不再 import 池服务，模块拆分的前置条件就此解除。
 * 由账号池模块用 `useExisting` 把真实服务绑定到该 token。
 */
export const ACCOUNT_POOL_PORT = 'ACCOUNT_POOL_PORT';

export interface AccountPoolPort {
  isActive(): boolean;
  snapshot(): AccountPoolSnapshot;
  getConfig(accountId: string): TelegramAccountConfig | null;
  bumpCounter(key: AccountPoolCounterKey, delta?: number): void;
}