import { validateEnv } from './env-validation';

/**
 * 全部用例均使用独立配置对象显式传入 validateEnv，
 * 不合并宿主/CI 环境（修复 DB_HOST 被宿主值掩盖导致的断言失败，见 2026-09 CI Quality gates）。
 * 仅「默认参数」契约用例临时替换 process.env，并在 afterEach 统一恢复。
 */
describe('validateEnv', () => {
  const originalEnv = process.env;
  const valid: NodeJS.ProcessEnv = {
    DB_TYPE: 'postgres',
    DB_HOST: 'localhost',
    DB_PORT: '5432',
    DB_USERNAME: 'u',
    DB_PASSWORD: 'p',
    DB_DATABASE: 'd',
    JWT_SECRET: '0123456789abcdef0123456789abcdef',
    TELEGRAM_BOT_TOKEN: '123:abc_DEF-1',
    TELEGRAM_CHAT_ID: '1',
    APP_URL: 'http://localhost',
    NODE_ENV: 'test',
  };

  afterEach(() => {
    process.env = originalEnv;
  });

  it('accepts valid defaults and explicit tuning', () => {
    const env: NodeJS.ProcessEnv = {
      ...valid,
      DB_POOL_SIZE: '10',
      DB_CONNECTION_TIMEOUT_MS: '1',
      DB_STATEMENT_TIMEOUT_MS: '10',
      DB_QUERY_TIMEOUT_MS: '11',
      DB_LOCK_TIMEOUT_MS: '2',
      DB_IDLE_TRANSACTION_TIMEOUT_MS: '3',
      CACHE_TTL_MS: '1',
      FILE_CACHE_NO_CACHE_MODE: 'false',
    };
    expect(() => validateEnv(env)).not.toThrow();
  });

  it('aggregates missing and malformed critical configuration', () => {
    const env: NodeJS.ProcessEnv = {
      ...valid,
      DB_HOST: undefined,
      DB_PORT: '70000',
      JWT_SECRET: 'short',
      TELEGRAM_BOT_TOKEN: 'bad',
      NODE_ENV: 'invalid',
      CACHE_TTL_MS: '0',
      FILE_CACHE_NO_CACHE_MODE: 'yes',
    };
    expect(() => validateEnv(env)).toThrow(
      /DB_HOST 未设置[\s\S]*DB_PORT 不是有效[\s\S]*JWT_SECRET 长度不足[\s\S]*TELEGRAM_BOT_TOKEN 格式错误/,
    );
  });

  it('explicit configuration wins over host environment variables', () => {
    // 模拟 CI/宿主环境注入了合法 DB_HOST/DB_TYPE/SMTP_HOST：
    // 显式配置缺失 DB_HOST 时仍必须报缺失，不被宿主值掩盖（回归 2026-09 CI 失败）；
    // 且显式配置未配置 SMTP 时不应触发任何 SMTP 校验错误。
    const injected = { DB_HOST: '127.0.0.1', DB_TYPE: 'postgres', SMTP_HOST: 'smtp.example.com' };
    Object.assign(process.env, injected);
    try {
      const env: NodeJS.ProcessEnv = { ...valid, DB_HOST: undefined };
      let message = '';
      try {
        validateEnv(env);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain('DB_HOST 未设置');
      expect(message).not.toContain('SMTP_');
      expect(message).not.toContain('DB_TYPE');
    } finally {
      for (const key of Object.keys(injected)) delete process.env[key];
    }
  });

  it('validates database tuning relationships', () => {
    const env: NodeJS.ProcessEnv = {
      ...valid,
      DB_POOL_SIZE: '201',
      DB_CONNECTION_TIMEOUT_MS: '0',
      DB_STATEMENT_TIMEOUT_MS: '10',
      DB_QUERY_TIMEOUT_MS: '5',
      DB_LOCK_TIMEOUT_MS: '20',
    };
    expect(() => validateEnv(env)).toThrow(/DB_POOL_SIZE[\s\S]*DB_QUERY_TIMEOUT_MS[\s\S]*DB_LOCK_TIMEOUT_MS/);
  });

  it('接受下载超时分层的 0=禁用语义', () => {
    const env: NodeJS.ProcessEnv = {
      ...valid,
      FILE_CACHE_BUILD_FIRST_BYTE_TIMEOUT_MS: '210000',
      FILE_CACHE_BUILD_IDLE_TIMEOUT_MS: '150000',
      // 历史实现只接受正数，0 会被静默回退成默认值，使固定总时限无法关闭
      FILE_CACHE_BUILD_TOTAL_TIMEOUT_MS: '0',
      TELEGRAM_FILE_STREAM_TIMEOUT_SECONDS: '180',
    };
    expect(() => validateEnv(env)).not.toThrow();
  });

  it('拒绝非法超时数值，但层级冲突只告警不阻断启动', () => {
    const malformed: NodeJS.ProcessEnv = {
      ...valid,
      FILE_CACHE_BUILD_IDLE_TIMEOUT_MS: '-1',
      FILE_CACHE_BUILD_TOTAL_TIMEOUT_MS: 'abc',
      TELEGRAM_FILE_STREAM_TIMEOUT_SECONDS: '0',
    };
    expect(() => validateEnv(malformed)).toThrow(
      /FILE_CACHE_BUILD_IDLE_TIMEOUT_MS[\s\S]*FILE_CACHE_BUILD_TOTAL_TIMEOUT_MS[\s\S]*TELEGRAM_FILE_STREAM_TIMEOUT_SECONDS/,
    );

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // 总时限小于首字节：外层会先于内层断开，但既有部署可能已自定义其中一项，
      // 因此只高可见度告警，不阻断升级。
      const conflicting: NodeJS.ProcessEnv = {
        ...valid,
        FILE_CACHE_BUILD_FIRST_BYTE_TIMEOUT_MS: '210000',
        FILE_CACHE_BUILD_IDLE_TIMEOUT_MS: '150000',
        FILE_CACHE_BUILD_TOTAL_TIMEOUT_MS: '60000',
      };
      expect(() => validateEnv(conflicting)).not.toThrow();
      expect(warn.mock.calls.flat().join('\n')).toContain('下载超时层级存在冲突');
    } finally {
      warn.mockRestore();
    }
  });

  it('validates complete SMTP configuration', () => {
    const invalid: NodeJS.ProcessEnv = { ...valid, SMTP_HOST: 'smtp', SMTP_PORT: 'bad', SMTP_SECURE: 'yes' };
    expect(() => validateEnv(invalid)).toThrow(
      /SMTP_PORT[\s\S]*SMTP_USER[\s\S]*SMTP_PASSWORD[\s\S]*SMTP_ENCRYPTION_KEY[\s\S]*SMTP_ENCRYPTION_SALT[\s\S]*SMTP_SECURE/,
    );
    const complete: NodeJS.ProcessEnv = {
      ...valid,
      SMTP_HOST: 'smtp',
      SMTP_PORT: '465',
      SMTP_USER: 'u',
      SMTP_PASSWORD: 'p',
      SMTP_ENCRYPTION_KEY: 'a'.repeat(32),
      SMTP_ENCRYPTION_SALT: 'b'.repeat(16),
      SMTP_SECURE: 'TRUE',
    };
    expect(() => validateEnv(complete)).not.toThrow();
  });

  it('rejects placeholder or non-hex SMTP encryption key/salt', () => {
    const placeholder: NodeJS.ProcessEnv = {
      ...valid,
      SMTP_HOST: 'smtp',
      SMTP_PORT: '465',
      SMTP_USER: 'u',
      SMTP_PASSWORD: 'p',
      SMTP_ENCRYPTION_KEY: 'change-me-64位随机hex字符串',
      SMTP_ENCRYPTION_SALT: 'change-me-32位随机hex字符串',
    };
    expect(() => validateEnv(placeholder)).toThrow(/SMTP_ENCRYPTION_KEY[\s\S]*SMTP_ENCRYPTION_SALT/);
    const nonHex: NodeJS.ProcessEnv = { ...placeholder, SMTP_ENCRYPTION_KEY: 'nothex', SMTP_ENCRYPTION_SALT: 'zzz' };
    expect(() => validateEnv(nonHex)).toThrow(/SMTP_ENCRYPTION_KEY[\s\S]*SMTP_ENCRYPTION_SALT/);
  });

  it('rejects placeholder and weak-entropy JWT secrets', () => {
    const placeholder: NodeJS.ProcessEnv = { ...valid, JWT_SECRET: 'your-super-secret-jwt-key-change-in-production' };
    expect(() => validateEnv(placeholder)).toThrow(/JWT_SECRET 疑似占位值/);
    const weak: NodeJS.ProcessEnv = { ...valid, JWT_SECRET: 'x'.repeat(32) };
    expect(() => validateEnv(weak)).toThrow(/JWT_SECRET 熵过低/);
  });

  it('warns but accepts absent APP_URL outside production', () => {
    const env: NodeJS.ProcessEnv = { ...valid };
    delete env.APP_URL;
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    try {
      expect(() => validateEnv(env)).not.toThrow();
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('rejects absent APP_URL in production', () => {
    const env: NodeJS.ProcessEnv = { ...valid, NODE_ENV: 'production' };
    delete env.APP_URL;
    expect(() => validateEnv(env)).toThrow(/APP_URL/);
  });

  it('validates Telegram Bot inbound configuration', () => {
    // 入站启用但未配置初始管理员 → 拒绝（否则无人可维护白名单）
    const missingAdmin: NodeJS.ProcessEnv = { ...valid, TELEGRAM_BOT_UPDATES_ENABLED: 'true' };
    expect(() => validateEnv(missingAdmin)).toThrow(/TELEGRAM_BOT_ADMIN_IDS/);

    const badValues: NodeJS.ProcessEnv = {
      ...valid,
      TELEGRAM_BOT_UPDATES_ENABLED: 'yes',
      TELEGRAM_BOT_ADMIN_IDS: 'abc',
      TELEGRAM_BOT_DAILY_LIMIT: '0',
      TELEGRAM_BOT_LINK_TTL_HOURS: '900',
      TELEGRAM_BOT_QUOTA_TIMEZONE: 'Not/AZone',
      TELEGRAM_BOT_LINK_DOMAIN_MODE: 'random',
      TELEGRAM_BOT_LINK_DOMAIN: 'https://example.com/path',
      TELEGRAM_BOT_ENCRYPTION_KEY: 'short',
      TELEGRAM_BOT_POLL_TIMEOUT_SECONDS: '0',
    };
    expect(() => validateEnv(badValues)).toThrow(
      /TELEGRAM_BOT_UPDATES_ENABLED[\s\S]*TELEGRAM_BOT_ADMIN_IDS[\s\S]*TELEGRAM_BOT_DAILY_LIMIT[\s\S]*TELEGRAM_BOT_LINK_TTL_HOURS[\s\S]*TELEGRAM_BOT_QUOTA_TIMEZONE[\s\S]*TELEGRAM_BOT_LINK_DOMAIN_MODE[\s\S]*TELEGRAM_BOT_LINK_DOMAIN[\s\S]*TELEGRAM_BOT_ENCRYPTION_KEY[\s\S]*TELEGRAM_BOT_POLL_TIMEOUT_SECONDS/,
    );

    const ok: NodeJS.ProcessEnv = {
      ...valid,
      TELEGRAM_BOT_UPDATES_ENABLED: 'true',
      TELEGRAM_BOT_ADMIN_IDS: '123456, 789012',
      TELEGRAM_BOT_DAILY_LIMIT: '10',
      TELEGRAM_BOT_LINK_TTL_HOURS: '24',
      TELEGRAM_BOT_QUOTA_TIMEZONE: 'Asia/Shanghai',
      TELEGRAM_BOT_LINK_DOMAIN_MODE: 'manual',
      TELEGRAM_BOT_LINK_DOMAIN: 'https://text.lappland.top',
      TELEGRAM_BOT_ENCRYPTION_KEY: 'a'.repeat(64),
      TELEGRAM_BOT_POLL_TIMEOUT_SECONDS: '30',
    };
    expect(() => validateEnv(ok)).not.toThrow();
  });

  it('validates Bot 账号池配置，并允许池化模式下省略单账号 Token/Chat', () => {
    // 池化模式：单账号 TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID 降级为可选，
    // 由账号池配置提供账号来源（否则「不配单账号 Token 也能入站/回复」无法落地）。
    const poolOnly: NodeJS.ProcessEnv = {
      ...valid,
      TELEGRAM_BOT_TOKEN: undefined,
      TELEGRAM_CHAT_ID: undefined,
      TELEGRAM_ACCOUNT_POOL_ENABLED: 'true',
      TELEGRAM_ACCOUNT_POOL: JSON.stringify([
        { id: 'bot1', token: '123456:AAA', chatId: '-1001234567890' },
      ]),
    };
    expect(() => validateEnv(poolOnly)).not.toThrow();

    const badPool: NodeJS.ProcessEnv = {
      ...valid,
      TELEGRAM_ACCOUNT_POOL_ENABLED: 'yes',
      TELEGRAM_ACCOUNT_POOL: JSON.stringify([{ token: 'not-a-token', chatId: '' }]),
      TELEGRAM_BOT_TOKENS: 'nope',
      TELEGRAM_ARCHIVE_CHAT_ID: 'group',
      TELEGRAM_USER_RELAY_ENABLED: 'maybe',
    };
    expect(() => validateEnv(badPool)).toThrow(
      /TELEGRAM_ACCOUNT_POOL_ENABLED[\s\S]*token 格式错误[\s\S]*chatId 未设置[\s\S]*TELEGRAM_BOT_TOKENS[\s\S]*TELEGRAM_ARCHIVE_CHAT_ID[\s\S]*TELEGRAM_USER_RELAY_ENABLED/,
    );

    // 简化输入（TELEGRAM_BOT_TOKENS）必须显式提供存储 Chat；归档群不能充当存储目标
    const tokensWithoutStorage: NodeJS.ProcessEnv = {
      ...valid,
      TELEGRAM_ACCOUNT_POOL_ENABLED: 'true',
      TELEGRAM_BOT_TOKENS: '123456:AAA',
      TELEGRAM_CHAT_ID: undefined,
      TELEGRAM_ARCHIVE_CHAT_ID: '-100999',
    };
    expect(() => validateEnv(tokensWithoutStorage)).toThrow(
      /TELEGRAM_BOT_TOKENS 作为账号池来源时必须设置 TELEGRAM_CHAT_ID/,
    );

    // 非法 JSON 必须被拒绝（否则账号池会静默退化为「无账号」）。
    const malformed: NodeJS.ProcessEnv = {
      ...valid,
      TELEGRAM_ACCOUNT_POOL_ENABLED: 'true',
      TELEGRAM_ACCOUNT_POOL: '[{"token":]',
    };
    expect(() => validateEnv(malformed)).toThrow(/TELEGRAM_ACCOUNT_POOL 不是合法 JSON/);
  });

  it('allows single-bot deployment with TELEGRAM_BOT_STORAGE_MODE=gdrive and no TELEGRAM_CHAT_ID', () => {
    const gdriveBotOnly: NodeJS.ProcessEnv = {
      ...valid,
      TELEGRAM_CHAT_ID: undefined,
      TELEGRAM_BOT_STORAGE_MODE: 'gdrive',
    };
    expect(() => validateEnv(gdriveBotOnly)).not.toThrow();

    // 未配置 gdrive 模式时，缺失 TELEGRAM_CHAT_ID 仍必须报错
    const missingChatId: NodeJS.ProcessEnv = {
      ...valid,
      TELEGRAM_CHAT_ID: undefined,
      TELEGRAM_BOT_STORAGE_MODE: 'telegram',
    };
    expect(() => validateEnv(missingChatId)).toThrow(/TELEGRAM_CHAT_ID 未设置/);
  });

  it('reads process.env by default when called without arguments', () => {
    // 默认参数契约：无参调用读取当前 process.env（仅此用例替换环境，afterEach 恢复）。
    process.env = { ...valid };
    expect(() => validateEnv()).not.toThrow();
    delete process.env.DB_HOST;
    expect(() => validateEnv()).toThrow(/DB_HOST 未设置/);
  });
});
