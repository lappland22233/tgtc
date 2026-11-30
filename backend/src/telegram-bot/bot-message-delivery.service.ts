import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { TelegramService } from '../telegram/telegram.service';
import { TelegramAccountPoolService } from '../telegram-account-pool/telegram-account-pool.service';
import { TelegramAccountClientService } from '../telegram-account-pool/telegram-account-client.service';
import type { RenderedMessage } from './telegram-bot.message-renderer';
import type { TelegramTextSendOptions } from '../telegram/telegram.types';
import { TelegramRateLimitError, TelegramRequestRejectedError, isNonDegradableBadRequest, isPermanentRejection } from '../telegram/telegram.errors';

/** Telegram 单条消息文本上限（留余量给实体开销），超出即截断并加省略号 */
const MAX_MESSAGE_LENGTH = 3800;

/**
 * A-05：Bot 出站消息投递（渲染消息发送 + 三级降级链 + 文本截断）。
 * 从 2908 行的 dispatch 服务拆出：只依赖 Telegram 客户端与账号池，
 * 不含任何入站解析、命令路由或复制事实写入。
 */
@Injectable()
export class BotMessageDeliveryService {
  private readonly logger = new Logger(BotMessageDeliveryService.name);

  constructor(
    private readonly telegramService: TelegramService,
    // 联合类型必须显式 @Inject，否则运行时只发出 Object，@Optional 会静默降级 null
    @Optional() @Inject(TelegramAccountPoolService)
    private readonly pool: TelegramAccountPoolService | null = null,
    @Optional() @Inject(TelegramAccountClientService)
    private readonly accountClient: TelegramAccountClientService | null = null,
  ) {}

  async reply(
    chatId: string,
    message: string | RenderedMessage,
    replyToMessageId?: number,
    accountId?: string,
  ): Promise<number | null> {
    const rendered: RenderedMessage = typeof message === 'string' ? { text: message } : message;
    const pool = this.pool;
    const client = this.accountClient;

    // 池化启用 + 已给出 accountId：**必须由该账号发送**。
    // 即使配置解析失败（账号被移除/配置漂移）或客户端未装配，也不得回落默认账号——
    // 否则用户会从另一个 Bot 收到本账号的回复（跨账号身份错用），故一律 fail-closed。
    if (accountId && pool?.isActive()) {
      const account = client ? pool.getConfig(accountId) : null;
      if (!account || !client) {
        pool.bumpCounter('replyFailures');
        this.logger.error(
          `账号 ${accountId} 未解析到可用配置，已放弃回复（不跨账号代发，chat=${chatId}）`,
        );
        return null;
      }
      try {
        return await this.deliverRendered(rendered, (text, options) =>
          client.sendMessage(accountId, account.token, chatId, text, { ...options, replyToMessageId })
            .then(sent => sent?.messageId ?? null),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        pool.bumpCounter('replyFailures');
        this.logger.error(
          `账号 ${accountId} 回复失败（不跨账号代发，chat=${chatId}）: ${message}`,
        );
        return null;
      }
    }

    // 未启用池化：保持原单账号链路
    try {
      return await this.deliverRendered(rendered, (text, options) =>
        this.telegramService.sendMessage(chatId, text, { ...options, replyToMessageId })
          .then(sent => sent?.message_id ?? null),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      pool?.bumpCounter('replyFailures');
      this.logger.warn(`Bot 回复失败（忽略）: ${message}`);
      return null;
    }
  }


  /**
   * 富文本降级链：rich → HTML → 纯文本。
   *
   * 只在**解析类错误**（400：can't parse entities / 不支持该字段 / 块过多）时降级。
   * 429 与网络错误交给底层重试，不在本层改换格式重发——那会在消息已投递的情况下造成重复。
   */
  /**
   * 富文本降级链。
   *
   * 关键点：降级不只是「换正文格式」，还要能**剥掉引发拒收的可选项**。
   * 例如 `reply_markup` 超长会把消息顶成 400，此时保留按钮重发纯文本仍会 400，
   * 消息照样丢失。因此每次收到 400，按它归因出的维度推进降级级别。
   *
   * 级别（逐层剥）：
   *   0 富文本 + 全部可选项  1 富文本（去 effect）  2 HTML（去按钮/effect）  3 纯文本（去按钮/effect）
   * 只对**可归因**的 400 降级；无法归因（拉黑、无写权限）或 429/网络错误直接上抛。
   */
  async deliverRendered(
    rendered: RenderedMessage,
    send: (text: string, options: TelegramTextSendOptions) => Promise<number | null>,
  ): Promise<number | null> {
    const plainText = this.truncateText(rendered.text);
    const htmlText = rendered.rich_fallback_html ? this.truncateText(rendered.rich_fallback_html) : plainText;
    const hasHtml = Boolean(rendered.parseMode && rendered.rich_fallback_html);
    const hasMarkup = Boolean(rendered.replyMarkup);
    const hasEffect = Boolean(rendered.messageEffectId);

    /**
     * 每一档保留哪些可选项。设计原则：**每档必须与上一档有实质差异**，否则就是无意义请求。
     *
     *   0 富文本 + 按钮 + 特效（保真档）
     *   1 富文本 + 按钮（去特效）
     *   2 HTML + 按钮（去特效）
     *   3 纯文本（去按钮、去特效）
     */
    const shapeFor = (level: number) => ({
      rich: level <= 1 && Boolean(rendered.rich),
      html: level === 2 && hasHtml,
      markup: level <= 2 && hasMarkup,
      effect: level === 0 && hasEffect,
    });
    const toOptions = (level: number): TelegramTextSendOptions => {
      const shape = shapeFor(level);
      return {
        richMessage: shape.rich ? rendered.rich : undefined,
        parseMode: shape.html ? rendered.parseMode : undefined,
        replyMarkup: shape.markup ? rendered.replyMarkup : undefined,
        messageEffectId: shape.effect ? rendered.messageEffectId : undefined,
      };
    };
    const signature = (level: number) => {
      const s = shapeFor(level);
      return `${s.rich ? 'rich' : s.html ? 'html' : 'plain'}|${s.markup ? 'm' : '-'}|${s.effect ? 'e' : '-'}`;
    };

    // 只保留真正有差异的级别序列；末档必须是纯文本兜底（已存在同载荷则复用）
    const levels: number[] = [];
    let lastSignature = '';
    for (const level of [0, 1, 2, 3]) {
      if (level === 2 && !hasHtml) continue;
      const sig = signature(level);
      if (sig !== lastSignature) {
        levels.push(level);
        lastSignature = sig;
      }
    }
    if (levels.length === 0 || signature(levels[levels.length - 1]) !== signature(3)) {
      levels.push(3);
    }

    let cursor = 0;
    let lastError: unknown = null;

    while (cursor < levels.length) {
      const level = levels[cursor];
      try {
        return await send(toOptions(level).parseMode ? htmlText : plainText, toOptions(level));
      } catch (error) {
        lastError = error;
        const next = this.nextDegradeLevel(error, cursor, levels, shapeFor);
        if (next === null) throw error;
        this.logger.warn(
          `消息被拒，降级到 level ${levels[next]} 重发: ${error instanceof Error ? error.message : String(error)}`,
        );
        cursor = next;
      }
    }
    if (lastError) throw lastError;
    return null;
  }


  /**
   * 是否为「格式/载荷不被接受」类错误（可安全降级重发）。
   *
   * 主路径靠**类型化异常**判定：HTTP 400 意味着请求未被受理、消息未投递，换格式重发安全。
   * 文案匹配只作兜底（覆盖池化端只带 description 的场景）。
   * 429/限流被显式排除——那种情况消息可能已投递，重发会产生重复。
   */
  /** 截断在源文本上完成；富文本分支按同一长度约束，避免切坏结构 */
  private truncateText(text: string): string {
    return text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH)}…` : text;
  }


  /**
   * 计算下一档下标；返回 null 表示不该降级。
   *
   * 三道门禁缺一不可：
   * 1. **必须是 400**。网络超时、ECONNRESET、500/502/503/504 意味着消息**可能已投递**，
   *    重发会造成用户收到重复消息——这比丢消息更糟，而且无声无息。
   * 2. **必须不是永久性/语义性拒收**（拉黑、无写权限、message is not modified、
   *    message to edit not found），这些换格式必然同样失败，且后者要靠异常上抛让
   *    edit 路径回退到"改发新消息"。
   * 3. 若错误能归因到具体可选项（如 reply_markup），**直接跳到剥掉该维度的档位**，
   *    而不是逐档试——否则会带着同一个致败按钮重发两次。
   */
  private nextDegradeLevel(
    error: unknown,
    current: number,
    levels: number[],
    shapeFor: (level: number) => { rich: boolean; html: boolean; markup: boolean; effect: boolean },
  ): number | null {
    if (error instanceof TelegramRateLimitError) return null;
    const message = error instanceof Error ? error.message : String(error ?? '');
    if (/429|Too Many Requests|FLOOD_WAIT/i.test(message)) return null;

    // 门禁 1：只有 400 才允许重发
    if (!this.isBadRequestRejection(error)) return null;

    // 门禁 2：语义性/永久性拒收不降级
    if (isPermanentRejection(message) || isNonDegradableBadRequest(message)) return null;

    // 门禁 3：按归因维度筛档位
    const blame = error instanceof TelegramRequestRejectedError ? error.degradableFields : [];
    const drops = (level: number) => {
      const s = shapeFor(level);
      return blame.every(field => (
        field === 'rich' ? !s.rich
          : field === 'parse_mode' ? !s.html
            : field === 'reply_markup' ? !s.markup
              : !s.effect
      ));
    };
    for (let index = current + 1; index < levels.length; index++) {
      if (blame.length === 0 || drops(levels[index])) return index;
    }
    return null;
  }


  /**
   * 是否为 HTTP 400 拒收（消息确定未投递，重发安全）。
   *
   * 单账号链路抛类型化异常；池化链路抛 TelegramAccountError 并保留 status。
   * 其余（超时、连接重置、5xx）一律不算——那些场景消息可能已经送达。
   */
  private isBadRequestRejection(error: unknown): boolean {
    if (error instanceof TelegramRequestRejectedError) return true;
    const status = (error as { status?: unknown } | null)?.status;
    return status === 400;
  }

}
