"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SqliteCreateTelegramBotUserQuotas1804900000000 = void 0;
const bot_user_quota_schema_1 = require("./bot-user-quota-schema");
/** 单账号每日额度覆盖（SQLite）。见 PG 版本的同名迁移。 */
class SqliteCreateTelegramBotUserQuotas1804900000000 {
    async up(runner) {
        if (runner.dataSource.options.type !== 'better-sqlite3')
            return;
        await (0, bot_user_quota_schema_1.createBotUserQuotaTable)(runner, true);
    }
    async down(runner) {
        if (runner.dataSource.options.type !== 'better-sqlite3')
            return;
        await runner.query('DROP TABLE IF EXISTS "telegram_bot_user_quotas"');
    }
}
exports.SqliteCreateTelegramBotUserQuotas1804900000000 = SqliteCreateTelegramBotUserQuotas1804900000000;
