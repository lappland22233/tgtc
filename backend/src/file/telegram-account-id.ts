import { ConfigService } from '@nestjs/config';

/**
 * A-04：Telegram 账号归属判定的共享纯函数。
 *
 * 源路由与上传/复制登记都要用「默认 Bot 账号」作兜底归属，
 * 拆服务后不能各留一份实现，故上提为工具函数。
 */

/** Web 上传单账号链路的产生账号（默认 Bot 的 token 前缀） */
export function defaultBotAccountId(configService?: ConfigService | null): string | null {
  // 防御式读取：部分单测以 Object.create(prototype) 构造，不装配 ConfigService；
  // 该路径是「单账号兜底」的归属判定，缺配置时返回 null（归属未知）而不是抛错。
  const raw = typeof configService?.get === 'function' ? configService.get<string>('TELEGRAM_BOT_TOKEN') : undefined;
  const token = (raw || '').trim();
  const prefix = token.split(':')[0];
  return prefix && token.includes(':') ? prefix : null;
}

export function copyAccountIdOf(
  sourceAccountId: string | null | undefined,
  configService?: ConfigService | null,
): string {
  return (sourceAccountId ?? '').trim() || defaultBotAccountId(configService) || 'default';
}