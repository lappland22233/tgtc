import { inboundRegistrationOf } from './telegram-bot-dispatch.service';
import type { TelegramMessage } from '../telegram/telegram.types';

/**
 * A-07：入站副本登记改用窄输入契约后，队列 worker 不再伪造 TelegramMessage。
 * 这里锁定映射本身的关键点：chatId / messageId 必须以**字符串原样**传递。
 * 旧写法 Number(chatId) → String(...) 会在超大群 ID 上丢精度、非数字上产出 "NaN"。
 */
describe('inboundRegistrationOf（A-07 窄输入映射）', () => {
  const msg = (over: Partial<TelegramMessage> = {}) => ({
    message_id: 42,
    chat: { id: -1001234567890, type: 'supergroup' },
    document: { file_id: 'fid', file_unique_id: 'uniq', file_size: 1024 },
    ...over,
  } as unknown as TelegramMessage);

  it('chatId / messageId 转为字符串且保留完整数值', () => {
    const r = inboundRegistrationOf(msg());
    expect(r.chatId).toBe('-1001234567890');
    expect(r.messageId).toBe('42');
    expect(r.fileId).toBe('fid');
    expect(r.fileUniqueId).toBe('uniq');
    expect(r.fileSize).toBe(1024);
  });

  it('超过 2^53 的 chatId 不发生精度丢失（旧 Number 往返会失真）', () => {
    const big = '9007199254740993';
    const r = inboundRegistrationOf(msg({ chat: { id: big as unknown as number, type: 'channel' } }));
    expect(r.chatId).toBe(big);
  });

  it('缺失 chat / document 时给出空串而非 undefined 或 NaN', () => {
    const r = inboundRegistrationOf({ message_id: 1 } as unknown as TelegramMessage);
    expect(r.chatId).toBe('');
    expect(r.fileId).toBe('');
    expect(r.messageId).toBe('1');
  });

  it('缺 file_unique_id 时保持 undefined（绝不退化为 file_id）', () => {
    const r = inboundRegistrationOf(msg({ document: { file_id: 'fid' } as never }));
    expect(r.fileUniqueId).toBeUndefined();
    expect(r.fileId).toBe('fid');
  });
});
