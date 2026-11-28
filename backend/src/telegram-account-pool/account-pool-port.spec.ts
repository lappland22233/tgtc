import { readFileSync } from 'fs';
import { join } from 'path';
import { ACCOUNT_POOL_PORT } from './account-pool.port';

/**
 * A-08：复制/中继域必须只依赖账号池窄端口，不得 import 池服务本身。
 * 一旦有人图省事改回直连，模块拆分就会重新成环——这条守卫把该退路挡在 CI。
 */
const REPLICATION_FILES = [
  'replication-claim-sweeper.service.ts',
  'relay-capability.service.ts',
  'replica-target.resolver.ts',
  'file-copy.service.ts',
];

describe('账号池窄端口（A-08 依赖倒置）', () => {
  it.each(REPLICATION_FILES)('%s 不 import 账号池服务', (file) => {
    const source = readFileSync(join(__dirname, file), 'utf8');
    expect(source).not.toMatch(/from '\.\/telegram-account-pool\.service'/);
    expect(source).toContain('ACCOUNT_POOL_PORT');
  });

  it.each(REPLICATION_FILES)('%s 用 @Inject(ACCOUNT_POOL_PORT) 装配', (file) => {
    const source = readFileSync(join(__dirname, file), 'utf8');
    expect(source).toContain('@Inject(ACCOUNT_POOL_PORT)');
  });

  it('账号池模块把真实服务绑定到端口 token', () => {
    const source = readFileSync(join(__dirname, 'telegram-account-pool.module.ts'), 'utf8');
    expect(source).toContain(`provide: ${ACCOUNT_POOL_PORT}`);
    expect(source).toContain('useExisting: TelegramAccountPoolService');
  });
});
