"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.TelegramBotUserQuota = void 0;
const typeorm_1 = require("typeorm");
const database_types_1 = require("../../database/database-types");
/**
 * Telegram Bot 单账号每日额度覆盖。
 *
 * 优先级（见 TelegramBotQuotaService.resolveQuota）：白名单（不限）> 本表 > 全局 dailyLimit。
 *
 * 为什么用 `PrimaryColumn` 而非自增 uuid + 唯一索引：一个用户至多一条覆盖，
 * 「一个用户一行」本身就是主键语义，与 `telegram_bot_user_bans` 同构；
 * upsert 直接按 `telegramUserId` 冲突更新，不需要额外的唯一索引。
 *
 * 与白名单的关系：加白名单**不会**删除本行。白名单只是优先级更高；
 * 一旦移出白名单，原覆盖额度立即重新生效，避免管理员丢失已配置的数值。
 */
let TelegramBotUserQuota = class TelegramBotUserQuota {
};
exports.TelegramBotUserQuota = TelegramBotUserQuota;
__decorate([
    (0, typeorm_1.PrimaryColumn)({ type: 'varchar', length: 32, comment: 'TG 用户 ID' }),
    __metadata("design:type", String)
], TelegramBotUserQuota.prototype, "telegramUserId", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'int', comment: '该用户每日可签发的直链数' }),
    __metadata("design:type", Number)
], TelegramBotUserQuota.prototype, "dailyLimit", void 0);
__decorate([
    (0, typeorm_1.Column)({ type: 'varchar', length: 64, nullable: true, comment: '设置者 TG 用户 ID' }),
    __metadata("design:type", String)
], TelegramBotUserQuota.prototype, "createdBy", void 0);
__decorate([
    (0, typeorm_1.CreateDateColumn)({ type: (0, database_types_1.databaseColumnType)('timestamptz'), comment: '创建时间' }),
    __metadata("design:type", Date)
], TelegramBotUserQuota.prototype, "createdAt", void 0);
__decorate([
    (0, typeorm_1.UpdateDateColumn)({ type: (0, database_types_1.databaseColumnType)('timestamptz'), comment: '更新时间' }),
    __metadata("design:type", Date)
], TelegramBotUserQuota.prototype, "updatedAt", void 0);
exports.TelegramBotUserQuota = TelegramBotUserQuota = __decorate([
    (0, typeorm_1.Entity)('telegram_bot_user_quotas')
], TelegramBotUserQuota);
