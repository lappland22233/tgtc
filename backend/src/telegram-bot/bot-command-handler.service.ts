import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AuditService } from '../common/services/audit.service';
import { TelegramBotConfigService } from './telegram-bot-config.service';
import { TelegramBotQuotaService } from './telegram-bot-quota.service';
import { TelegramBotAdminService } from './telegram-bot-admin.service';
import { TelegramBotCommandMenuService } from './telegram-bot-command-menu.service';
import { BotMessageDeliveryService } from './bot-message-delivery.service';
import { TelegramBotIdentity, BOT_CONFIG_DEFAULTS, BOT_CONFIG_LIMITS, TelegramBotRuntimeConfig } from './telegram-bot.types';
import type { TelegramMessage } from '../telegram/telegram.types';
import type { RenderedMessage } from './telegram-bot.message-renderer';
import {
  renderHelp, renderQuota, renderWhitelistInput, renderNotice, renderAdminPanel,
  renderAdminLinks, renderSettingChanged, renderOverrideCleared,
} from './telegram-bot.message-renderer';
import { COMMAND_INDEX, commandsForUser, ADMIN_PAGE_SIZE, TTL_PRESETS, LIMIT_PRESETS } from './telegram-bot.commands';

/**
 * A-05：Bot 命令路由与配置类命令处理。
 * 从 dispatch 拆出：只做「解析命令 → 校验权限 → 改配置/查额度 → 回复」，
 * 不碰入站文档登记、复制事实写入与队列 worker。出站一律走 delivery。
 */
@Injectable()
export class BotCommandHandlerService {
  private readonly logger = new Logger(BotCommandHandlerService.name);

  constructor(
    private readonly botConfigService: TelegramBotConfigService,
    private readonly quotaService: TelegramBotQuotaService,
    private readonly adminService: TelegramBotAdminService,
    private readonly auditService: AuditService,
    private readonly delivery: BotMessageDeliveryService,
    // 联合类型必须显式 @Inject，否则运行时只发出 Object 并静默降级 null
    @Optional() @Inject(TelegramBotCommandMenuService)
    private readonly commandMenu: TelegramBotCommandMenuService | null = null,
  ) {}

  async handleCommand(
    message: TelegramMessage,
    identity: TelegramBotIdentity,
    rawText: string,
    accountId?: string,
  ): Promise<void> {
    const chatId = String(message.chat.id);
    // 支持 /cmd@BotName 形式
    const [rawCommand, ...args] = rawText.split(/\s+/);
    const command = rawCommand.split('@')[0].toLowerCase();

    const spec = COMMAND_INDEX.get(command);
    if (!spec) {
      await this.replyUnknownCommand(chatId, identity, message.message_id, accountId);
      return;
    }

    // 权限门禁在解析参数**之前**：越权用户拿不到用法提示，无法据此推断命令存在
    if (spec.scope === 'admin' && !this.adminService.isAdmin(identity.telegramUserId)) {
      this.adminService.auditCommandDenied(identity, command, message.chat.type);
      await this.delivery.reply(chatId, '该命令仅限管理员使用。', message.message_id, accountId);
      return;
    }

    switch (spec.handler) {
      case 'help':
        await this.delivery.reply(chatId, this.buildHelpText(identity), message.message_id, accountId);
        // 管理员执行 /start|/help 时顺带同步其私人命令菜单（去抖 + best-effort）
        if (this.adminService.isAdmin(identity.telegramUserId)) {
          void this.commandMenu?.syncAdmin(identity.telegramUserId);
        }
        return;
      case 'id':
        await this.delivery.reply(
          chatId,
          renderNotice(`你的 Telegram 用户 ID：${identity.telegramUserId}`, { emphasize: [identity.telegramUserId] }),
          message.message_id,
          accountId,
        );
        return;
      case 'quota':
        await this.handleQuotaCommand(chatId, identity, message.message_id, accountId);
        return;
      case 'adminPanel':
        await this.handleAdminPanel(chatId, identity, message.message_id, accountId);
        return;
      case 'setTtl':
        await this.handleSetTtl(args, chatId, identity, message.message_id, accountId);
        return;
      case 'setGeneralLimit':
        await this.handleSetGeneralLimit(args, chatId, identity, message.message_id, accountId);
        return;
      case 'setUserQuota':
        await this.handleSetUserQuota(args, chatId, identity, message.message_id, accountId);
        return;
      case 'whitelist':
        await this.handleWhitelistCommand(args, chatId, identity, message.message_id, accountId);
        return;
      case 'links':
        await this.handleLinksCommand(args, chatId, identity, message.message_id, accountId);
        return;
      case 'revoke':
        await this.handleRevokeCommand(args, chatId, identity, message.message_id, accountId);
        return;
      default:
        await this.replyUnknownCommand(chatId, identity, message.message_id, accountId);
    }
  }

  /**
   * 未知命令提示按权限分层：普通用户**绝不**看到管理员命令的存在线索。
   */
  private async replyUnknownCommand(
    chatId: string,
    identity: TelegramBotIdentity,
    replyToMessageId: number,
    accountId?: string,
  ): Promise<void> {
    const admin = this.adminService.isAdmin(identity.telegramUserId);
    await this.delivery.reply(
      chatId,
      admin
        ? renderNotice('未知命令。发送 /help 查看全部命令，或 /admin 打开管理面板。', { emphasize: ['/admin'] })
        : renderNotice('未知命令，发送 /help 查看可用命令。', { emphasize: ['/help'] }),
      replyToMessageId,
      accountId,
    );
  }

  private async handleQuotaCommand(
    chatId: string,
    identity: TelegramBotIdentity,
    replyToMessageId: number,
    accountId?: string,
  ): Promise<void> {
    const config = await this.botConfigService.getConfig();
    const usageDate = this.quotaService.getBusinessDate(config.quotaTimezone);
    const quota = await this.quotaService.resolveQuota(identity.telegramUserId, config.dailyLimit, usageDate);
    await this.delivery.reply(
      chatId,
      renderQuota({
        whitelisted: quota.whitelisted,
        used: quota.used,
        limit: quota.limit ?? 0,
        remaining: quota.remaining ?? 0,
        timezone: config.quotaTimezone,
        source: quota.source,
      }),
      replyToMessageId,
      accountId,
    );
  }

  /**
   * /admin 主面板。
   *
   * 打开面板本身也要审计（管理员在看敏感配置），但这是高频动作，
   * 只在通过 `/admin` 命令打开时记一条，按钮翻页不记。
   */
  private async handleAdminPanel(
    chatId: string,
    identity: TelegramBotIdentity,
    replyToMessageId: number,
    accountId?: string,
  ): Promise<void> {
    this.auditService.log({
      action: 'telegram_bot_admin_panel_opened',
      resourceType: 'telegram_bot_panel',
      resourceId: identity.telegramUserId,
      metadata: { telegramUserId: identity.telegramUserId, via: 'command' },
    });
    await this.delivery.reply(chatId, await this.buildAdminPanel(), replyToMessageId, accountId);
  }

  /** 面板数据每次都重新读库：面板本身无状态，多个管理员并发操作不会互相看到旧值 */
  async buildAdminPanel(): Promise<RenderedMessage> {
    const [config, snapshot] = await Promise.all([
      this.botConfigService.getConfig(),
      this.adminService.getPanelSnapshot(),
    ]);
    const origin = await this.botConfigService.resolveSiteOriginAsync();
    return renderAdminPanel({
      ttlHours: config.linkTtlHours,
      ttlPresets: TTL_PRESETS,
      generalLimit: config.dailyLimit,
      limitPresets: LIMIT_PRESETS,
      whitelistCount: snapshot.whitelistCount,
      overrideCount: snapshot.overrideCount,
      activeLinkCount: snapshot.activeLinkCount,
      usageDate: this.quotaService.getBusinessDate(config.quotaTimezone),
      quotaTimezone: config.quotaTimezone,
      storageMode: config.storageMode,
      domainReady: Boolean(origin),
    });
  }

  private async handleSetTtl(
    args: string[],
    chatId: string,
    identity: TelegramBotIdentity,
    replyToMessageId: number,
    accountId?: string,
  ): Promise<void> {
    const raw = (args[0] || '').trim();
    const ttl = Number(raw);
    if (!raw || !Number.isSafeInteger(ttl) || ttl < BOT_CONFIG_LIMITS.minTtlHours || ttl > BOT_CONFIG_LIMITS.maxTtlHours) {
      await this.delivery.reply(chatId, `用法：/ttl <${BOT_CONFIG_LIMITS.minTtlHours}-${BOT_CONFIG_LIMITS.maxTtlHours}>`, replyToMessageId, accountId);
      return;
    }
    await this.applyConfigChange({
      label: '直链有效期',
      patch: { linkTtlHours: ttl },
      describe: config => `${config.linkTtlHours} 小时`,
      identity,
      chatId,
      replyToMessageId,
      accountId,
    });
  }

  private async handleSetGeneralLimit(
    args: string[],
    chatId: string,
    identity: TelegramBotIdentity,
    replyToMessageId: number,
    accountId?: string,
  ): Promise<void> {
    const raw = (args[0] || '').trim().toLowerCase();
    const limit = raw === 'default' ? BOT_CONFIG_DEFAULTS.dailyLimit : Number(raw);
    if (!raw || (!Number.isSafeInteger(limit)) || limit < BOT_CONFIG_LIMITS.minDailyLimit || limit > BOT_CONFIG_LIMITS.maxDailyLimit) {
      await this.delivery.reply(chatId, '用法：/limit <数量|default>', replyToMessageId, accountId);
      return;
    }
    await this.applyConfigChange({
      label: '通用每日额度',
      patch: { dailyLimit: limit },
      describe: config => `${config.dailyLimit} 个/天`,
      identity,
      chatId,
      replyToMessageId,
      accountId,
    });
  }

  /** /ttl 与 /limit 共用的「校验 → 写入 → 审计 → 回执」链路 */
  async applyConfigChange(input: {
    label: string;
    patch: Partial<TelegramBotRuntimeConfig>;
    describe: (config: TelegramBotRuntimeConfig) => string;
    identity: TelegramBotIdentity;
    /** 省略时静默执行（面板按钮路径），由调用方负责刷新视图 */
    chatId?: string;
    replyToMessageId?: number;
    accountId?: string;
  }): Promise<void> {
    const { label, patch, describe, identity, chatId, replyToMessageId, accountId } = input;
    const before = await this.botConfigService.getConfig();
    let next: TelegramBotRuntimeConfig;
    try {
      next = await this.botConfigService.updateConfig(patch);
    } catch (error) {
      if (chatId === undefined) {
        // 面板路径：预设档位均已在范围内，走到这里说明配置服务拒绝，只记录
        this.logger.warn(`面板设置 ${label} 失败: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      const detail = error instanceof Error ? error.message : String(error);
      await this.delivery.reply(chatId, renderNotice(`设置失败：${detail}`), replyToMessageId, accountId);
      return;
    }
    this.auditService.log({
      action: 'telegram_bot_setting_changed',
      resourceType: 'bot_config',
      resourceId: label,
      metadata: {
        operatorTelegramUserId: identity.telegramUserId,
        operatorTelegramUsername: identity.username,
        label,
        changed: Object.keys(patch),
        before: describe(before),
        after: describe(next),
        via: chatId === undefined ? 'panel_button' : 'bot_command',
      },
    });
    if (chatId === undefined) return;
    await this.delivery.reply(
      chatId,
      renderSettingChanged({ label, before: describe(before), after: describe(next), hint: '配置已热更新，立即生效；已签发的直链沿用签发时的有效期。' }),
      replyToMessageId,
      accountId,
    );
  }

  private async handleSetUserQuota(
    args: string[],
    chatId: string,
    identity: TelegramBotIdentity,
    replyToMessageId: number,
    accountId?: string,
  ): Promise<void> {
    const target = (args[0] || '').trim();
    const raw = (args[1] || '').trim().toLowerCase();
    if (!/^\d{1,20}$/.test(target) || !raw) {
      await this.delivery.reply(chatId, '用法：/quota_set <TG用户ID> <数量|default>', replyToMessageId, accountId);
      return;
    }

    const config = await this.botConfigService.getConfig();
    if (raw === 'default') {
      const cleared = await this.quotaService.clearOverride(target);
      this.auditService.log({
        action: 'telegram_bot_quota_override_cleared',
        resourceType: 'telegram_bot_user_quota',
        resourceId: target,
        metadata: {
          operatorTelegramUserId: identity.telegramUserId,
          operatorTelegramUsername: identity.username,
          targetTelegramUserId: target,
          cleared,
          fallbackLimit: config.dailyLimit,
        },
      });
      await this.delivery.reply(
        chatId,
        cleared
          ? renderOverrideCleared(target, config.dailyLimit)
          : renderNotice(`${target} 原本没有单独额度，当前使用默认额度（${config.dailyLimit} 个/天）。`),
        replyToMessageId,
        accountId,
      );
      return;
    }

    const limit = Number(raw);
    if (!Number.isSafeInteger(limit) || limit < BOT_CONFIG_LIMITS.minDailyLimit || limit > BOT_CONFIG_LIMITS.maxDailyLimit) {
      await this.delivery.reply(chatId, '用法：/quota_set <TG用户ID> <数量|default>', replyToMessageId, accountId);
      return;
    }

    const { created, before } = await this.quotaService.setOverride(target, limit, identity.telegramUserId);
    this.auditService.log({
      action: 'telegram_bot_quota_override_set',
      resourceType: 'telegram_bot_user_quota',
      resourceId: target,
      metadata: {
        operatorTelegramUserId: identity.telegramUserId,
        operatorTelegramUsername: identity.username,
        targetTelegramUserId: target,
        created,
        before,
        after: limit,
      },
    });
    const whitelisted = await this.quotaService.isWhitelisted(target);
    await this.delivery.reply(
      chatId,
      renderSettingChanged({
        label: '单独额度',
        before: before === null ? '无（使用默认额度）' : `${before} 个/天`,
        after: `${limit} 个/天`,
        hint: whitelisted
          ? '注意：该用户在白名单中，白名单优先，额度设置暂不生效（移出白名单后自动生效）。'
          : '该设置立即生效；`default` 可清除。',
      }),
      replyToMessageId,
      accountId,
    );
  }

  /** /wl add|remove|list */
  private async handleWhitelistCommand(
    args: string[],
    chatId: string,
    identity: TelegramBotIdentity,
    replyToMessageId: number,
    accountId?: string,
  ): Promise<void> {
    const sub = (args[0] || '').trim().toLowerCase();
    const target = (args[1] || '').trim();

    if (sub === 'list' || sub === '') {
      const list = await this.adminService.listWhitelist();
      await this.delivery.reply(
        chatId,
        renderWhitelistInput({
          ids: list.slice(0, ADMIN_PAGE_SIZE).map(item => item.telegramUserId),
          total: list.length,
          page: 1,
          pageSize: ADMIN_PAGE_SIZE,
        }),
        replyToMessageId,
        accountId,
      );
      return;
    }

    if (sub !== 'add' && sub !== 'remove') {
      await this.delivery.reply(chatId, '用法：/wl add <TG用户ID> | /wl remove <TG用户ID> | /wl list', replyToMessageId, accountId);
      return;
    }
    if (!/^\d{1,20}$/.test(target)) {
      await this.delivery.reply(chatId, `/wl ${sub} <TG用户ID>`, replyToMessageId, accountId);
      return;
    }

    if (sub === 'add') {
      const { created } = await this.adminService.addWhitelist(identity, target);
      await this.delivery.reply(
        chatId,
        created ? `已加入白名单：${target}` : `${target} 已在白名单中。`,
        replyToMessageId,
        accountId,
      );
      return;
    }
    const removed = await this.adminService.removeWhitelist(identity, target);
    await this.delivery.reply(
      chatId,
      removed ? `已移出白名单：${target}` : `${target} 不在白名单中。`,
      replyToMessageId,
      accountId,
    );
  }

  /**
   * /links [TG用户ID] [页码]
   *
   * 不带参数时浏览全库有效直链（分页）；带用户 ID 时只看该用户。
   * 与 `/link_query` 的差异：分页 + 每行撤销按钮，无需复制 URL。
   */
  private async handleLinksCommand(
    args: string[],
    chatId: string,
    identity: TelegramBotIdentity,
    replyToMessageId: number,
    accountId?: string,
  ): Promise<void> {
    let targetUserId: string | undefined;
    let pageRaw: string | undefined;
    for (const arg of args) {
      if (/^\d{1,20}$/.test(arg) && targetUserId === undefined) targetUserId = arg;
      else if (/^\d{1,4}$/.test(arg)) pageRaw = arg;
      else break;
    }
    // 单个短数字（≤4 位）歧义：TG 用户 ID 实际是 6 位以上，把 `/links 2` 当页码更符合直觉。
    // 只有出现第二个数字参数时，前一个才确定是用户 ID。
    if (targetUserId !== undefined && pageRaw === undefined && targetUserId.length <= 4) {
      pageRaw = targetUserId;
      targetUserId = undefined;
    }
    const page = Math.max(1, Number(pageRaw ?? '1') || 1);
    await this.delivery.reply(
      chatId,
      await this.buildLinksPanel(identity, page, { targetUserId }),
      replyToMessageId,
      accountId,
    );
  }

  async buildLinksPanel(
    identity: TelegramBotIdentity,
    page: number,
    { targetUserId, clampPage = false }: { targetUserId?: string; clampPage?: boolean } = {},
  ): Promise<RenderedMessage> {
    if (targetUserId) {
      // 单用户视图复用既有审计方法（记录命中条数，不记完整链接）
      const results = await this.adminService.queryLinks(identity, targetUserId);
      if (clampPage) page = Math.min(page, Math.max(1, Math.ceil(results.length / ADMIN_PAGE_SIZE)));
      const start = (page - 1) * ADMIN_PAGE_SIZE;
      return renderAdminLinks({
        scopeLabel: targetUserId,
        page,
        pageSize: ADMIN_PAGE_SIZE,
        total: results.length,
        rows: results.slice(start, start + ADMIN_PAGE_SIZE).map(item => ({
          grantId: item.grant.id,
          fileName: item.grant.fileName || '(未命名)',
          expiresAt: item.grant.expiresAt instanceof Date
            ? item.grant.expiresAt.toISOString()
            : String(item.grant.expiresAt),
          url: item.url,
          prefix: item.prefix,
          telegramUserId: item.grant.telegramUserId,
        })),
        cryptoAvailable: this.adminService.isCryptoAvailable(),
      });
    }

    const view = await this.adminService.listActiveLinksPage(page, ADMIN_PAGE_SIZE);
    return renderAdminLinks({
      scopeLabel: '全部用户',
      page,
      pageSize: ADMIN_PAGE_SIZE,
      total: view.total,
      rows: view.rows,
      cryptoAvailable: view.cryptoAvailable,
    });
  }

  private async handleRevokeCommand(
    args: string[],
    chatId: string,
    identity: TelegramBotIdentity,
    replyToMessageId: number,
    accountId?: string,
  ): Promise<void> {
    const input = (args[0] || '').trim();
    if (!input) {
      await this.delivery.reply(chatId, '用法：/revoke <直链URL或Token>', replyToMessageId, accountId);
      return;
    }
    const result = await this.adminService.revokeByToken(identity, input);
    if (!result.ok) {
      await this.delivery.reply(
        chatId,
        result.reason === 'invalid_input' ? '无法解析直链，请粘贴完整直链 URL 或 Token。' : '未找到对应的直链（可能已过期或已撤销）。',
        replyToMessageId,
        accountId,
      );
      return;
    }
    await this.delivery.reply(chatId, renderNotice('直链已撤销，立即失效。', { emphasize: ['已撤销'] }), replyToMessageId, accountId);
  }

  // ---------------- 文件处理 ----------------


  buildHelpText(identity?: TelegramBotIdentity): RenderedMessage {
    const admin = identity ? this.adminService.isAdmin(identity.telegramUserId) : false;
    return renderHelp({
      admin,
      commands: commandsForUser(admin).map(spec => ({
        usage: spec.usage,
        description: spec.description,
        scope: spec.scope,
      })),
    });
  }

}
