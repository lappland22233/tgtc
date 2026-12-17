import axios from 'axios';
import { ConfigService } from '@nestjs/config';
import { once } from 'node:events';
import { buffer } from 'node:stream/consumers';
import { Readable } from 'stream';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TelegramService } from './telegram.service';
import { TelegramFileNotFoundError, TelegramRequestRejectedError, TelegramStreamPathError, isPermanentRejection } from './telegram.errors';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('TelegramService realtime stream', () => {
  const config = {
    TELEGRAM_BOT_TOKEN: '123:secret-token',
    TELEGRAM_CHAT_ID: '1',
    TELEGRAM_API_BASE: 'http://127.0.0.1:8081',
    TELEGRAM_FILE_STREAMING_ENABLED: 'true',
    TELEGRAM_FILE_STREAM_BASE: 'http://127.0.0.1:8081/',
    TELEGRAM_FILE_STREAM_TIMEOUT_SECONDS: '30',
  };

  const createService = () => new TelegramService({
    get: jest.fn((key: string) => config[key as keyof typeof config]),
  } as any);

  beforeEach(() => jest.clearAllMocks());

  it('passes streamed Telegram 429 retry_after to the durable queue after one attempt', async () => {
    const body = Readable.from(['{"parameters":', '{"retry_after":9}}']);
    mockedAxios.get.mockRejectedValueOnce({ response: { status: 429, data: body } });
    await expect(createService().getRealtimeFileStream('file-id', 5, { deferRateLimit: true }))
      .rejects.toMatchObject({ retryAfterSeconds: 9 });
    expect(mockedAxios.get).toHaveBeenCalledTimes(1);
    expect(body.destroyed).toBe(true);
  });

  it('enables the streaming route when only the streaming base is configured', async () => {
    const stream = Readable.from(Buffer.from('hello'));
    mockedAxios.get.mockResolvedValue({ data: stream, headers: { 'content-length': '5' } } as any);

    const service = new TelegramService({
      get: jest.fn((key: string) => ({
        ...config,
        TELEGRAM_FILE_STREAMING_ENABLED: undefined,
        TELEGRAM_FILE_STREAM_BASE: 'http://127.0.0.1:8084',
      } as any)[key]),
    } as any);

    await service.getRealtimeFileStream('file-id', 5);

    expect(mockedAxios.get).toHaveBeenCalledWith(
      'http://127.0.0.1:8084/stream/file/bot123:secret-token/file-id',
      expect.objectContaining({ responseType: 'stream' }),
    );
  });

  it('uses the independent encoded file_id route and validates length', async () => {
    const stream = Readable.from(Buffer.from('hello'));
    mockedAxios.get.mockResolvedValue({ data: stream, headers: { 'content-length': '5' } } as any);

    const result = await createService().getRealtimeFileStream('a+b/c=', 5);

    expect(mockedAxios.get).toHaveBeenCalledWith(
      'http://127.0.0.1:8081/stream/file/bot123:secret-token/a%2Bb%2Fc%3D',
      expect.objectContaining({
        responseType: 'stream',
        timeout: 30000,
        maxRedirects: 0,
        headers: { 'X-Telegram-File-Size': '5' },
      }),
    );
    expect(result.info.file_size).toBe(5);
  });

  it('rejects a response without a valid Content-Length', async () => {
    const stream = Readable.from(Buffer.from('hello'));
    mockedAxios.get.mockResolvedValue({ data: stream, headers: {} } as any);

    await expect(createService().getRealtimeFileStream('file-id', 5)).rejects.toThrow('Content-Length');
    expect(stream.destroyed).toBe(true);
  });

  it('rejects and destroys a stream when Content-Length conflicts with expected size', async () => {
    const stream = Readable.from(Buffer.from('hello'));
    mockedAxios.get.mockResolvedValue({ data: stream, headers: { 'content-length': '4' } } as any);

    await expect(createService().getRealtimeFileStream('file-id', 5)).rejects.toThrow('文件大小不一致');
    expect(stream.destroyed).toBe(true);
  });

  it('rejects an invalid expected size before sending a request', async () => {
    await expect(createService().getRealtimeFileStream('file-id', 0)).rejects.toThrow('预期文件大小');
    expect(mockedAxios.get).not.toHaveBeenCalled();
  });

  it('keeps legacy callers compatible when no size hint is provided', async () => {
    const stream = Readable.from(Buffer.from('hello'));
    mockedAxios.get.mockResolvedValue({ data: stream, headers: { 'content-length': '5' } } as any);

    await createService().getRealtimeFileStream('file-id');
    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ headers: undefined }),
    );
  });

  it('attaches X-Telegram-No-Cache header together with the size hint on no-cache passthrough', async () => {
    const stream = Readable.from(Buffer.from('hello'));
    mockedAxios.get.mockResolvedValue({ data: stream, headers: { 'content-length': '5' } } as any);

    await createService().getRealtimeFileStream('file-id', 5, { noCache: true });
    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: { 'X-Telegram-File-Size': '5', 'X-Telegram-No-Cache': '1' },
      }),
    );
  });

  it('attaches X-Telegram-No-Cache header alone when no size hint is provided', async () => {
    const stream = Readable.from(Buffer.from('hello'));
    mockedAxios.get.mockResolvedValue({ data: stream, headers: { 'content-length': '5' } } as any);

    await createService().getRealtimeFileStream('file-id', undefined, { noCache: true });
    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ headers: { 'X-Telegram-No-Cache': '1' } }),
    );
  });

  describe('uploadFile media response compatibility', () => {
    it.each([
      ['document', 'document-id', 'test.bin'],
      ['animation', 'animation-id', 'short.mp4'],
      ['video', 'video-id', 'video.mp4'],
      ['audio', 'audio-id', 'song.mp3'],
      ['voice', 'voice-id', 'memo.ogg'],
    ])('uses %s.file_id without resolving the uploaded media through getFile', async (field, fileId, filename) => {
      mockedAxios.post.mockResolvedValueOnce({
        data: { ok: true, result: { [field]: { file_id: fileId, file_size: 12 } } },
      } as any);

      const result = await createService().uploadFile(Buffer.from('test'), filename);

      // 上传回执同时携带消息定位（镜像/无源复制依赖）：mock 未回 message_id/chat.id 时
      // chat_id 回落到本次请求实际使用的 chat，message_id 与 file_unique_id 为 null。
      expect(result).toEqual({
        file_id: fileId,
        file_path: '',
        file_size: 12,
        message_id: null,
        chat_id: '1',
        file_unique_id: null,
      });
      expect(mockedAxios.get).not.toHaveBeenCalled();
    });

    it('prefers document metadata when multiple media fields exist', async () => {
      mockedAxios.post.mockResolvedValueOnce({
        data: {
          ok: true,
          result: {
            document: { file_id: 'document-id', file_size: 12 },
            animation: { file_id: 'animation-id', file_size: 7 },
          },
        },
      } as any);

      const result = await createService().uploadFile(Buffer.from('test'), 'mixed.mp4');

      expect(result).toEqual({
        file_id: 'document-id',
        file_path: '',
        file_size: 12,
        message_id: null,
        chat_id: '1',
        file_unique_id: null,
      });
      expect(mockedAxios.get).not.toHaveBeenCalled();
    });

    it('returns message_id/chat_id/file_unique_id and honors a chatId override (mirror backup)', async () => {
      let sentBody = '';
      mockedAxios.post.mockImplementationOnce((async (_url: string, form: { getBuffer?: () => Buffer }) => {
        // 在 mock 内部读取表单，避免服务在请求结束后销毁 FormData 导致读到不完整内容
        sentBody = form.getBuffer?.().toString('utf8') ?? '';
        return {
          data: {
            ok: true,
            result: {
              message_id: 4242,
              chat: { id: -1001234567890 },
              document: { file_id: 'document-id', file_unique_id: 'unique-id', file_size: 8 },
            },
          },
        };
      }) as never);

      const result = await createService().uploadFile(
        Buffer.from('test'),
        'test.bin',
        undefined,
        4,
        { chatId: '-1001234567890' },
      );

      expect(result).toEqual({
        file_id: 'document-id',
        file_path: '',
        file_size: 8,
        message_id: '4242',
        chat_id: '-1001234567890',
        file_unique_id: 'unique-id',
      });
      // 备份群上传必须使用覆盖后的 chat_id，而不是默认存储 Chat
      expect(sentBody).toContain('name="chat_id"');
      expect(sentBody).toContain('-1001234567890');
    });

    it('falls back to the known upload size when Telegram omits file_size', async () => {
      mockedAxios.post.mockResolvedValueOnce({
        data: { ok: true, result: { document: { file_id: 'document-id' } } },
      } as any);

      const result = await createService().uploadFile(Buffer.from('test'), 'test.bin');

      expect(result).toEqual({
        file_id: 'document-id',
        file_path: '',
        file_size: 4,
        message_id: null,
        chat_id: '1',
        file_unique_id: null,
      });
      expect(mockedAxios.get).not.toHaveBeenCalled();
    });

    it('reports an invalid response without blaming the file format', async () => {
      mockedAxios.post.mockResolvedValue({ data: { ok: true, result: {} } } as any);

      await expect(createService().uploadFile(Buffer.from('test'), 'unknown.bin'))
        .rejects.toThrow('响应缺少可识别的媒体 file_id');
      expect(mockedAxios.get).not.toHaveBeenCalled();
    });
  });

  describe('消息发送端点路由', () => {
    /**
     * 服务端把两种载荷拆成两个方法：
     * - `process_send_message_query` 只读 `text`，空则 400 "Message text is empty"；
     * - `process_send_rich_message_query`（/sendRichMessage）只读 `rich_message`。
     * 发错端点不会降级也不会报错文案命中，而是直接静默丢消息，因此必须锁定 URL。
     */
    it('富文本走 /sendRichMessage，且不发送 text 字段', async () => {
      mockedAxios.post.mockResolvedValueOnce({ data: { ok: true, result: { message_id: 9, chat: { id: 1 } } } } as any);

      await createService().sendMessage('7001', '不应下发的纯文本', {
        richMessage: { blocks: [{ type: 'paragraph', text: 'hi' }] },
        replyToMessageId: 42,
      });

      const [url, payload] = mockedAxios.post.mock.calls.at(-1)!;
      expect(String(url)).toBe('http://127.0.0.1:8081/bot123:secret-token/sendRichMessage');
      expect((payload as Record<string, unknown>).rich_message).toBe('{"blocks":[{"type":"paragraph","text":"hi"}]}');
      expect((payload as Record<string, unknown>).text).toBeUndefined();
      expect((payload as Record<string, unknown>).reply_to_message_id).toBe(42);
    });

    it('纯文本仍走 /sendMessage，并携带 text 与 parse_mode', async () => {
      mockedAxios.post.mockResolvedValueOnce({ data: { ok: true, result: { message_id: 9, chat: { id: 1 } } } } as any);

      await createService().sendMessage('7001', '<b>hi</b>', { parseMode: 'HTML' });

      const [url, payload] = mockedAxios.post.mock.calls.at(-1)!;
      expect(String(url)).toBe('http://127.0.0.1:8081/bot123:secret-token/sendMessage');
      expect((payload as Record<string, unknown>).text).toBe('<b>hi</b>');
      expect((payload as Record<string, unknown>).parse_mode).toBe('HTML');
      expect((payload as Record<string, unknown>).rich_message).toBeUndefined();
    });

    it('编辑消息的富文本走 /editMessageText 的 rich_message 参数（服务端本就支持）', async () => {
      mockedAxios.post.mockResolvedValueOnce({ data: { ok: true, result: {} } } as any);

      await createService().editMessageText('7001', 5, 'ignored', {
        richMessage: { blocks: [{ type: 'paragraph', text: 'x' }] },
      });

      const [url, payload] = mockedAxios.post.mock.calls.at(-1)!;
      expect(String(url)).toBe('http://127.0.0.1:8081/bot123:secret-token/editMessageText');
      expect((payload as Record<string, unknown>).rich_message).toBeDefined();
    });

    it('400 被拒时抛出可识别的类型化错误，供降级判定使用', async () => {
      mockedAxios.post.mockRejectedValueOnce({
        response: { status: 400, data: { ok: false, description: 'Bad Request: Message text is empty' } },
      } as any);

      const promise = createService().sendMessage('7001', '', { richMessage: { blocks: [] } });
      await expect(promise).rejects.toBeInstanceOf(TelegramRequestRejectedError);
      // 归因信息决定调用方能剥哪一层
      await expect(promise).rejects.toMatchObject({ degradableFields: expect.arrayContaining(['rich']) });
    });

    it('与载荷无关的 400 不标记为可降级', async () => {
      mockedAxios.post.mockRejectedValueOnce({
        response: { status: 400, data: { ok: false, description: 'Forbidden: bot was blocked by the user' } },
      } as any);

      await expect(createService().sendMessage('7001', 'hi', {}))
        .rejects.toMatchObject({ degradableFields: [] });
      expect(isPermanentRejection('Forbidden: bot was blocked by the user')).toBe(true);
    });

    it('reply markup 超长归因到 reply_markup 维度', async () => {
      mockedAxios.post.mockRejectedValueOnce({
        response: { status: 400, data: { ok: false, description: 'Bad Request: reply markup is too long' } },
      } as any);

      await expect(createService().sendMessage('7001', 'hi', {}))
        .rejects.toMatchObject({ degradableFields: ['reply_markup'] });
    });
  });

  describe('telegramRequest 400 error fidelity', () => {
    it('preserves the Telegram description for a generic 400 error', async () => {
      mockedAxios.post.mockRejectedValueOnce({
        response: { status: 400, data: { ok: false, description: 'bad request: something wrong' } },
      } as any);

      await expect(createService().uploadFile(Buffer.from('test'), 'test.bin'))
        .rejects.toThrow('bad request: something wrong');
    });

    it('sanitizes control characters, collapses whitespace and caps the length', async () => {
      const long = 'x'.repeat(2000);
      mockedAxios.post.mockRejectedValueOnce({
        response: { status: 400, data: { ok: false, description: `A\r\n\tB  ${long}` } },
      } as any);

      await expect(createService().uploadFile(Buffer.from('test'), 'test.bin'))
        .rejects.toThrow('A B');
    });

    it('falls back to a stable message when the description is missing', async () => {
      mockedAxios.post.mockRejectedValueOnce({
        response: { status: 400, data: { ok: false } },
      } as any);

      await expect(createService().uploadFile(Buffer.from('test'), 'test.bin'))
        .rejects.toThrow('请求参数错误');
    });

    it('keeps known 400 mappings for image and chat errors', async () => {
      mockedAxios.post.mockRejectedValueOnce({
        response: { status: 400, data: { ok: false, description: 'IMAGE_PROCESS_FAILED' } },
      } as any);
      await expect(createService().uploadFile(Buffer.from('test'), 'bad.png'))
        .rejects.toThrow('图片处理失败');

      mockedAxios.post.mockRejectedValueOnce({
        response: { status: 400, data: { ok: false, description: 'chat not found' } },
      } as any);
      await expect(createService().uploadFile(Buffer.from('test'), 'test.bin'))
        .rejects.toThrow('群组未找到');
    });
  });

  describe('TelegramFileNotFoundError classification', () => {
    it('maps 400 invalid file_id to TelegramFileNotFoundError', async () => {
      mockedAxios.post.mockRejectedValueOnce({
        response: { status: 400, data: { ok: false, description: 'Bad Request: invalid file_id' } },
      } as any);

      const err = await createService().uploadFile(Buffer.from('test'), 'test.bin').catch((e) => e);
      expect(err).toBeInstanceOf(TelegramFileNotFoundError);
      expect(String(err?.message)).toMatch(/invalid file_id/i);
    });

    it('maps 404 file not found to TelegramFileNotFoundError', async () => {
      mockedAxios.post.mockRejectedValueOnce({
        response: { status: 404, data: { ok: false, description: 'file not found' } },
      } as any);

      const err = await createService().uploadFile(Buffer.from('test'), 'test.bin').catch((e) => e);
      expect(err).toBeInstanceOf(TelegramFileNotFoundError);
    });

    it('keeps 404 without resource description as a plain bot-not-found error', async () => {
      mockedAxios.post.mockRejectedValueOnce({
        response: { status: 404, data: { ok: false } },
      } as any);

      await expect(createService().uploadFile(Buffer.from('test'), 'test.bin'))
        .rejects.toThrow('Telegram Bot 未找到');
    });

    it('does not classify transient errors as file-not-found', async () => {
      // 429 限流：不识别为文件失效
      mockedAxios.post.mockRejectedValueOnce({
        response: { status: 429, data: { ok: false, parameters: { retry_after: 1 } } },
      } as any);
      await expect(createService().uploadFile(Buffer.from('test'), 'test.bin'))
        .rejects.not.toBeInstanceOf(TelegramFileNotFoundError);

      // 5xx 服务端错误：不识别为文件失效
      mockedAxios.post.mockRejectedValueOnce({
        response: { status: 500, data: { ok: false, description: 'internal error' } },
      } as any);
      await expect(createService().uploadFile(Buffer.from('test'), 'test.bin'))
        .rejects.not.toBeInstanceOf(TelegramFileNotFoundError);
    });

    it('exposes metadata without preloading file content and rejects stale file_id', async () => {
      mockedAxios.get.mockResolvedValueOnce({
        data: { ok: true, result: { file_id: 'fresh-id', file_size: 42 } },
      } as any);
      const meta = await createService().verifyFileExists('fresh-id');
      expect(meta).toEqual({ file_id: 'fresh-id', file_path: '', file_size: 42 });
      expect(mockedAxios.get).toHaveBeenCalledWith(
        expect.stringContaining('/getFile'),
        expect.objectContaining({
          params: { file_id: 'fresh-id', metadata_only: true },
          timeout: 15 * 1000,
        }),
      );
      expect(String(mockedAxios.get.mock.calls[0][0])).not.toContain('/file/bot');

      mockedAxios.get.mockRejectedValueOnce({
        response: { status: 400, data: { ok: false, description: 'Bad Request: invalid file_id' } },
      } as any);
      await expect(createService().verifyFileExists('stale-id'))
        .rejects.toBeInstanceOf(TelegramFileNotFoundError);
    });

    it('rejects an empty or oversized file_id before hitting the network', async () => {
      const service = createService();
      await expect(service.verifyFileExists('')).rejects.toBeInstanceOf(TelegramFileNotFoundError);
      await expect(service.verifyFileExists('x'.repeat(5000))).rejects.toBeInstanceOf(TelegramFileNotFoundError);
      expect(mockedAxios.get).not.toHaveBeenCalled();
    });
  });

  describe('configured local file boundary', () => {
    let temporary: string;
    let root: string;
    let sibling: string;
    let service: TelegramService;
    const bytes = Buffer.from('local fixture');

    const pointAt = (filePath: string) => {
      mockedAxios.get.mockResolvedValue({ data: { ok: true, result: { file_id: 'file-id', file_size: bytes.length, file_path: filePath } } });
    };

    beforeEach(async () => {
      temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-file-root-'));
      root = path.join(temporary, 'media');
      sibling = path.join(temporary, 'media-other');
      await fs.mkdir(root);
      await fs.mkdir(sibling);
      service = new TelegramService(new ConfigService({ ...config, TELEGRAM_LOCAL_FILE_DIR: root }));
    });
    afterEach(async () => { await fs.rm(temporary, { recursive: true, force: true }); });

    it('reads ordinary files and in-root links, and keeps the stream on the validated handle', async () => {
      const nested = path.join(root, 'nested');
      const alias = path.join(root, 'alias');
      await fs.mkdir(nested);
      const target = path.join(nested, 'fixture.bin');
      await fs.writeFile(target, bytes);
      pointAt(target);
      await expect(service.getFile('file-id')).resolves.toEqual(bytes);

      await fs.symlink(nested, alias, 'junction');
      pointAt(path.join(alias, 'fixture.bin'));
      const { stream } = await service.getFileStream('file-id');
      try {
        await fs.rename(target, path.join(nested, 'previous.bin'));
        await fs.writeFile(target, Buffer.from('replacement'));
        expect(await buffer(stream)).toEqual(bytes);
      } finally {
        stream.destroy();
      }
    });

    it('rejects siblings and out-of-root file and directory links for both download modes', async () => {
      const outside = path.join(sibling, 'fixture.bin');
      await fs.writeFile(outside, bytes);
      const leaf = path.join(root, 'linked-file');
      await fs.symlink(outside, leaf, 'file');
      const parent = path.join(root, 'linked-directory');
      await fs.symlink(sibling, parent, 'junction');
      for (const candidate of [outside, leaf, path.join(parent, 'fixture.bin')]) {
        pointAt(candidate);
        await expect(service.getFile('file-id')).rejects.toThrow('非法的本地文件路径');
        await expect(service.getFileStream('file-id')).rejects.toThrow('非法的本地文件路径');
      }
    });

    it('closes a handle when an in-root cache file is replaced while it is being opened', async () => {
      const target = path.join(root, 'fixture.bin');
      const incoming = path.join(root, 'next.bin');
      await fs.writeFile(target, bytes);
      await fs.writeFile(incoming, Buffer.from('next version'));
      pointAt(target);

      const open = fs.open.bind(fs);
      let opened: Awaited<ReturnType<typeof open>> | undefined;
      const spy = jest.spyOn(fs, 'open').mockImplementationOnce(async (file, flags, mode) => {
        await fs.rename(incoming, target);
        opened = await open(file, flags, mode);
        return opened;
      });
      try {
        await expect(service.getFileStream('file-id')).rejects.toBeInstanceOf(TelegramStreamPathError);
        expect(opened?.fd).toBe(-1);
      } finally {
        spy.mockRestore();
      }
    });

    it('recovers after the configured directory becomes available and only streams regular files', async () => {
      await fs.rmdir(root);
      pointAt(path.join(root, 'fixture.bin'));
      await expect(service.getFileStream('file-id')).rejects.toBeInstanceOf(TelegramStreamPathError);
      await fs.mkdir(root);
      await fs.writeFile(path.join(root, 'fixture.bin'), bytes);
      expect(await buffer((await service.getFileStream('file-id')).stream)).toEqual(bytes);
      const nested = path.join(root, 'directory');
      await fs.mkdir(nested);
      pointAt(nested);
      await expect(service.getFileStream('file-id')).rejects.toBeInstanceOf(TelegramStreamPathError);
    });

    it('accepts a configured root alias and refuses a later redirect to a different directory', async () => {
      const originalRoot = path.join(temporary, 'original');
      await fs.rename(root, originalRoot);
      await fs.symlink(originalRoot, root, 'junction');
      await fs.writeFile(path.join(originalRoot, 'fixture.bin'), bytes);
      pointAt(path.join(root, 'fixture.bin'));
      await expect(service.getFile('file-id')).resolves.toEqual(bytes);
      await fs.unlink(root);
      await fs.symlink(sibling, root, 'junction');
      await fs.writeFile(path.join(sibling, 'fixture.bin'), bytes);
      await expect(service.getFileStream('file-id')).rejects.toThrow('非法的本地文件路径');
    });
  });

  describe('realtime stream stale-path recovery', () => {
    const recoveryDirectories: string[] = [];
    const streamPath502 = {
      response: {
        status: 502,
        data: { ok: false, description: 'Exact file size is unavailable from Telegram' },
      },
    };

    const createRecoveryService = async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tg-recovery-'));
      recoveryDirectories.push(tmpDir);
      const cfg = {
        ...config,
        TELEGRAM_LOCAL_FILE_DIR: tmpDir,
      };
      return {
        service: new TelegramService({
          get: jest.fn((key: string) => cfg[key as keyof typeof cfg]),
        } as any),
        tmpDir,
      };
    };

    afterEach(async () => {
      for (const directory of recoveryDirectories.splice(0)) {
        await fs.rm(directory, { recursive: true, force: true });
      }
    });

    describe('queue recovery controls', () => {
      afterEach(() => { mockedAxios.get.mockReset(); });

      it('cancels the in-progress recovery getFile when the worker stops', async () => {
        const controller = new AbortController();
        const reason = new Error('worker stopped');
        mockedAxios.get.mockRejectedValueOnce(streamPath502);
        mockedAxios.get.mockImplementationOnce((_url, request) => new Promise((_resolve, reject) => {
          request?.signal?.addEventListener?.('abort', () => reject(new Error('transport cancelled')), { once: true });
          controller.abort(reason);
          reject(new Error('recovery request did not observe cancellation'));
        }));

        await expect(createService().getRealtimeFileStream('file-id', 5, { signal: controller.signal }))
          .rejects.toBe(reason);
        expect(mockedAxios.get).toHaveBeenNthCalledWith(2, expect.stringMatching(/\/getFile$/),
          expect.objectContaining({ signal: controller.signal }));
        expect(mockedAxios.get).toHaveBeenCalledTimes(2);
      });

      it.each([
        { filePath: '', target: '/stream/file/', calls: 3 },
        { filePath: 'documents/sample.bin', target: '/file/bot', calls: 4 },
      ])('hands a 429 from the recovered $target download back to the worker', async ({ filePath, target, calls }) => {
        const controller = new AbortController();
        const metadata = { data: { result: { file_id: 'file-id', file_path: filePath, file_size: 5 } } };
        const body = Readable.from(['{"parameters":', '{"retry_after":1}}']);
        mockedAxios.get.mockRejectedValueOnce(streamPath502).mockResolvedValueOnce(metadata);
        if (filePath) mockedAxios.get.mockResolvedValueOnce(metadata);
        mockedAxios.get.mockRejectedValueOnce({ response: { status: 429, data: body } });
        mockedAxios.get.mockRejectedValue(new Error('inline retry after deferred 429'));

        await expect(createService().getRealtimeFileStream('file-id', 5, { signal: controller.signal, deferRateLimit: true }))
          .rejects.toMatchObject({ retryAfterSeconds: 1 });
        expect(mockedAxios.get).toHaveBeenCalledTimes(calls);
        expect(mockedAxios.get).toHaveBeenLastCalledWith(expect.stringContaining(target),
          expect.objectContaining({ signal: controller.signal }));
        expect(mockedAxios.get.mock.calls.every(([, request]) => request?.signal === controller.signal)).toBe(true);
        expect(body.destroyed).toBe(true);
      });

      it.each([429, 503])('interrupts a recovered download waiting to retry HTTP %i', async status => {
        const controller = new AbortController();
        const reason = new Error('transfer cancelled during backoff');
        mockedAxios.get.mockRejectedValueOnce(streamPath502);
        mockedAxios.get.mockResolvedValueOnce({ data: { result: { file_id: 'file-id', file_path: '', file_size: 5 } } });
        mockedAxios.get.mockRejectedValueOnce({ response: { status, data: { parameters: { retry_after: 1 } } } });
        mockedAxios.get.mockRejectedValue(new Error('unexpected request after cancellation'));

        const result = createService().getRealtimeFileStream('file-id', 5, { signal: controller.signal })
          .catch(error => error);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(mockedAxios.get).toHaveBeenCalledTimes(3);
        controller.abort(reason);
        const stillWaiting = Symbol('retry timer still pending');
        const nextTurn = await Promise.race([result, new Promise(resolve => setImmediate(() => resolve(stillWaiting)))]);
        await result;
        expect(nextTurn).toBe(reason);
        expect(mockedAxios.get).toHaveBeenCalledTimes(3);
      });

      it.each(['cancel', 'defer'] as const)('keeps a held legacy recovery independent of a caller asking to %s', async policy => {
        const service = createService();
        const controller = new AbortController();
        const reason = new Error('queued download cancelled');
        const metadata = { data: { result: { file_id: 'same-file', file_path: '', file_size: 5 } } };
        let release!: (response: typeof metadata) => void;
        const held = new Promise<typeof metadata>(resolve => { release = resolve; });
        let started!: () => void;
        const legacyStarted = new Promise<void>(resolve => { started = resolve; });
        let streams = 0;
        let recoveries = 0;
        mockedAxios.get.mockImplementation(async (url, request) => {
          if (url.endsWith('/getFile')) {
            if (++recoveries === 1) {
              started();
              return held;
            }
            if (policy === 'defer') throw { response: { status: 429, data: { parameters: { retry_after: 1 } } } };
            return new Promise((_resolve, reject) => {
              request?.signal?.addEventListener?.('abort', () => reject(new Error('transport cancelled')), { once: true });
            });
          }
          if (++streams <= 2) throw streamPath502;
          return { data: Readable.from(['hello']), headers: { 'content-length': '5' } };
        });

        const legacy = service.getRealtimeFileStream('same-file', 5);
        await legacyStarted;
        const options = policy === 'cancel' ? { signal: controller.signal } : { deferRateLimit: true };
        const bounded = service.getRealtimeFileStream('same-file', 5, options)
          .then(result => buffer(result.stream), error => error);
        await new Promise<void>(resolve => setImmediate(resolve));
        controller.abort(reason);
        release(metadata);

        expect(await buffer((await legacy).stream)).toEqual(Buffer.from('hello'));
        if (policy === 'cancel') expect(await bounded).toBe(reason);
        else expect(await bounded).toMatchObject({ retryAfterSeconds: 1 });
        expect(recoveries).toBe(2);
      });
    });

    it('classifies the 502 "Exact file size" as a recoverable stream-path error', async () => {
      const { service, tmpDir } = await createRecoveryService();
      const localPath = path.join(tmpDir, 'file.bin');
      await fs.writeFile(localPath, Buffer.from('hello'));

      // 1) 首次 streaming → 502 路径失效
      mockedAxios.get.mockRejectedValueOnce(streamPath502);
      // 2) 恢复 getFileInfo（metadataOnly=false）
      mockedAxios.get.mockResolvedValueOnce({
        data: { result: { file_id: 'file-id', file_path: localPath, file_size: 5 } },
      } as any);
      // 3) getFileStream 内部的 getFileInfo
      mockedAxios.get.mockResolvedValueOnce({
        data: { result: { file_id: 'file-id', file_path: localPath, file_size: 5 } },
      } as any);

      const result = await service.getRealtimeFileStream('file-id', 5);
      expect(await buffer(result.stream)).toEqual(Buffer.from('hello'));

      // 回源成功：返回的 file_path 为有效本地路径
      expect(result.info.file_path).toBe(localPath);
      expect(result.info.file_size).toBe(5);

      // 恢复 getFileInfo 未传 metadata_only（metadataOnly=false 触发真实下载）
      const getFileCalls = mockedAxios.get.mock.calls.filter(([url]) => String(url).includes('/getFile'));
      expect(getFileCalls.length).toBe(2);
      for (const [, options] of getFileCalls) {
        expect((options as any)?.params?.metadata_only).toBeUndefined();
      }
    });

    it.each([
      'File size is unavailable from Telegram',
      'Exact file size unavailable from Telegram',
    ])('classifies stream size unavailable variant as recoverable: %s', async (description) => {
      const { service, tmpDir } = await createRecoveryService();
      const localPath = path.join(tmpDir, 'variant.bin');
      await fs.writeFile(localPath, Buffer.from('hello'));
      mockedAxios.get.mockRejectedValueOnce({
        response: { status: 502, data: { ok: false, description } },
      } as any);
      mockedAxios.get.mockResolvedValueOnce({
        data: { result: { file_id: 'file-id', file_path: localPath, file_size: 5 } },
      } as any);
      mockedAxios.get.mockResolvedValueOnce({
        data: { result: { file_id: 'file-id', file_path: localPath, file_size: 5 } },
      } as any);

      const result = await service.getRealtimeFileStream('file-id', 5);
      expect(await buffer(result.stream)).toEqual(Buffer.from('hello'));

      expect(result.info.file_path).toBe(localPath);
      expect(mockedAxios.get.mock.calls.some(([url]) => String(url).includes('/getFile'))).toBe(true);
    });

    it('triggers recovery for a generic 502 from the dedicated stream endpoint', async () => {
      const { service, tmpDir } = await createRecoveryService();
      const localPath = path.join(tmpDir, 'generic-502.bin');
      await fs.writeFile(localPath, Buffer.from('hello'));
      const generic502 = new Error('Request failed with status code 502');
      (generic502 as any).response = { status: 502, data: { ok: false, description: 'Bad Gateway' } };
      mockedAxios.get.mockRejectedValueOnce(generic502);
      mockedAxios.get.mockResolvedValueOnce({
        data: { result: { file_id: 'file-id', file_path: localPath, file_size: 5 } },
      } as any);
      mockedAxios.get.mockResolvedValueOnce({
        data: { result: { file_id: 'file-id', file_path: localPath, file_size: 5 } },
      } as any);

      const result = await service.getRealtimeFileStream('file-id', 5);
      const closed = once(result.stream, 'close');
      result.stream.destroy();
      await closed;
      expect(result).toMatchObject({
        info: { file_path: localPath, file_size: 5 },
      });
      expect(mockedAxios.get.mock.calls.some(([url]) => String(url).includes('/getFile'))).toBe(true);
    });

    it.each([
      [500, 'Failed to open TDLib local file: No such file or directory'],
      [500, 'Failed to read TDLib local file: Input/output error'],
      [500, 'TDLib local file returned an incomplete part'],
      [500, "Can't find real file path"],
      [504, 'File stream first byte timeout'],
    ])('classifies a %i failure from the stream endpoint as recoverable: %s', async (status, description) => {
      const { service, tmpDir } = await createRecoveryService();
      const localPath = path.join(tmpDir, 'local-file.bin');
      await fs.writeFile(localPath, Buffer.from('hello'));

      // 1) 首次 streaming → TDLib 本地副本不可用（500/504，非 502 形态）
      mockedAxios.get.mockRejectedValueOnce({
        response: { status, data: { ok: false, error_code: status, description } },
      } as any);
      // 2) 恢复 getFileInfo（metadataOnly=false）
      mockedAxios.get.mockResolvedValueOnce({
        data: { result: { file_id: 'file-id', file_path: localPath, file_size: 5 } },
      } as any);
      // 3) getFileStream 内部的 getFileInfo
      mockedAxios.get.mockResolvedValueOnce({
        data: { result: { file_id: 'file-id', file_path: localPath, file_size: 5 } },
      } as any);

      const result = await service.getRealtimeFileStream('file-id', 5);
      expect(await buffer(result.stream)).toEqual(Buffer.from('hello'));
      expect(result).toMatchObject({
        info: { file_path: localPath, file_size: 5 },
      });
      expect(mockedAxios.get.mock.calls.some(([url]) => String(url).includes('/getFile'))).toBe(true);
    });

    it('does not classify an unrelated 500 from the stream endpoint', async () => {
      const { service } = await createRecoveryService();
      mockedAxios.get.mockRejectedValueOnce({
        response: { status: 500, data: { ok: false, description: 'upstream failure' } },
      } as any);

      await expect(service.getRealtimeFileStream('file-id', 5))
        .rejects.not.toBeInstanceOf(TelegramStreamPathError);
    });

    it.each([
      [500, 'Failed to open TDLib local file'],
      [504, 'File stream first byte timeout'],
    ])('does not classify a %i failure reported by a non-stream request', async (status, description) => {
      const { service } = await createRecoveryService();
      mockedAxios.get.mockRejectedValueOnce({
        response: { status, data: { ok: false, description } },
      } as any);

      await expect((service as any).telegramRequest(
        () => mockedAxios.get('http://127.0.0.1:8084/bot/test/getFile'),
        'getFileInfo',
        1,
      )).rejects.not.toBeInstanceOf(TelegramStreamPathError);
    });

    it('does not classify a generic 502 from a non-stream Telegram request', async () => {
      const { service } = await createRecoveryService();
      const generic502 = new Error('Request failed with status code 502');
      (generic502 as any).response = { status: 502, data: { ok: false, description: 'Bad Gateway' } };
      mockedAxios.get.mockRejectedValueOnce(generic502);

      await expect((service as any).telegramRequest(
        () => mockedAxios.get('http://127.0.0.1:8084/bot/test'),
        'getFileInfo',
        1,
      )).rejects.not.toBeInstanceOf(TelegramStreamPathError);
    });

    it('throws a permanent error when recovery itself reports file-not-found, only re-sourcing once', async () => {
      const { service } = await createRecoveryService();
      // 1) streaming → 502 路径失效
      mockedAxios.get.mockRejectedValueOnce(streamPath502);
      // 2) 恢复 getFileInfo → invalid file_id（永久失效）
      mockedAxios.get.mockRejectedValueOnce({
        response: { status: 400, data: { ok: false, description: 'Bad Request: invalid file_id' } },
      } as any);

      const err = await service.getRealtimeFileStream('file-id', 5).catch((e) => e);

      expect(err).toBeInstanceOf(TelegramFileNotFoundError);
      expect(String(err?.message)).toMatch(/恢复失败/);

      // 只回源一次（仅一次 /getFile 恢复调用）
      const getFileCalls = mockedAxios.get.mock.calls.filter(([url]) => String(url).includes('/getFile'));
      expect(getFileCalls.length).toBe(1);
    });

    it('keeps a transient 5xx during recovery as a transient error (not permanent, B1)', async () => {
      const { service } = await createRecoveryService();
      // 1) streaming → 502 路径失效
      mockedAxios.get.mockRejectedValueOnce(streamPath502);
      // 2) 恢复 getFileInfo → 普通 5xx（telegramRequest 重试 3 次后抛普通 Error）
      const transient502 = new Error('Request failed with status code 502');
      (transient502 as any).response = { status: 502, data: { ok: false, description: 'Bad Gateway' } };
      mockedAxios.get.mockRejectedValue(transient502);

      const err = await service.getRealtimeFileStream('file-id', 5).catch((e) => e);

      // 瞬时错误保持原类型，绝不包装成永久错误
      expect(err).not.toBeInstanceOf(TelegramFileNotFoundError);
      expect(err).toBeInstanceOf(Error);
    });

    it('keeps a timeout during recovery as a transient error (not permanent, B1)', async () => {
      const { service } = await createRecoveryService();
      // 1) streaming → 502 路径失效
      mockedAxios.get.mockRejectedValueOnce(streamPath502);
      // 2) 恢复 getFileInfo → 超时（无 response，普通 Error）
      const timeoutErr = new Error('timeout of 60000ms exceeded');
      (timeoutErr as any).code = 'ECONNABORTED';
      mockedAxios.get.mockRejectedValue(timeoutErr);

      const err = await service.getRealtimeFileStream('file-id', 5).catch((e) => e);

      expect(err).not.toBeInstanceOf(TelegramFileNotFoundError);
      expect(err).toBeInstanceOf(Error);
    });

    it('does not recurse and keeps a stream-path error transient when empty file_path retry still fails', async () => {
      const { service } = await createRecoveryService();
      // 1) 首次 streaming → 502 路径失效
      mockedAxios.get.mockRejectedValueOnce(streamPath502);
      // 2) 恢复 getFileInfo → file_path 为空（Bot API 无本地路径）
      mockedAxios.get.mockResolvedValueOnce({
        data: { result: { file_id: 'file-id', file_path: '', file_size: 0 } },
      } as any);
      // 3) 恢复路径再次 streaming → 仍 502 路径失效（不应再进入回源；保持可恢复错误，不锁死文件）
      mockedAxios.get.mockRejectedValueOnce(streamPath502);

      const err = await service.getRealtimeFileStream('file-id', 5).catch((e) => e);

      // 路径失效型 502 不代表 Telegram 永久不存在，保持可恢复错误类型，绝不转永久
      expect(err).toBeInstanceOf(TelegramStreamPathError);
      expect(err).not.toBeInstanceOf(TelegramFileNotFoundError);

      // 总共 streaming 2 次（首次 + 恢复路径一次），无递归
      const streamCalls = mockedAxios.get.mock.calls.filter(([url]) => String(url).includes('/stream/file'));
      expect(streamCalls.length).toBe(2);
    });

    it('throws TelegramStreamPathError when a local absolute path is missing (ENOENT)', async () => {
      const { service, tmpDir } = await createRecoveryService();
      const missingPath = path.join(tmpDir, 'does-not-exist.bin');
      mockedAxios.get.mockResolvedValueOnce({
        data: { result: { file_id: 'file-id', file_path: missingPath, file_size: 5 } },
      } as any);

      await expect(service.getFileStream('file-id'))
        .rejects.toBeInstanceOf(TelegramStreamPathError);
    });

    it('redacts the bot token from error messages', async () => {
      const { service } = await createRecoveryService();
      // 普通 5xx 保持普通错误，其 message 经 redactToken 脱敏
      const axiosError = {
        response: {
          status: 500,
          data: { ok: false, description: 'upstream failure' },
        },
        message: 'Request failed /file/bot123:secret-token/xyz',
        config: { url: 'http://127.0.0.1:8081/file/bot123:secret-token/doc.bin' },
      };
      mockedAxios.get.mockRejectedValueOnce(axiosError);

      const err = await service.getRealtimeFileStream('file-id', 5).catch((e) => e);

      // telegramRequest 会脱敏 axiosError 的 message 与 config.url
      expect(String(err?.message ?? '')).not.toContain('secret-token');
      expect(String(axiosError.config?.url ?? '')).not.toContain('secret-token');
    });

    it('deduplicates concurrent recovery for the same file_id (R9)', async () => {
      const { service, tmpDir } = await createRecoveryService();
      const localPath = path.join(tmpDir, 'file.bin');
      await fs.writeFile(localPath, Buffer.from('hello'));

      // 两个并发调用共享同一 file_id：首次 streaming 均 502
      mockedAxios.get.mockRejectedValueOnce(streamPath502);
      mockedAxios.get.mockRejectedValueOnce(streamPath502);
      // 恢复 getFileInfo 只应触发一次（R9 去重）
      mockedAxios.get.mockResolvedValueOnce({
        data: { result: { file_id: 'file-id', file_path: localPath, file_size: 5 } },
      } as any);
      // getFileStream 内部的 getFileInfo（两个并发调用可能各自触发）
      mockedAxios.get.mockResolvedValue({
        data: { result: { file_id: 'file-id', file_path: localPath, file_size: 5 } },
      } as any);

      const [r1, r2] = await Promise.all([
        service.getRealtimeFileStream('file-id', 5),
        service.getRealtimeFileStream('file-id', 5),
      ]);
      const payloads = await Promise.all([buffer(r1.stream), buffer(r2.stream)]);

      expect(payloads).toEqual([Buffer.from('hello'), Buffer.from('hello')]);
      expect(r1.info.file_path).toBe(localPath);
      expect(r2.info.file_path).toBe(localPath);

      // 恢复 getFileInfo（recoverRealtimeStream 标签）应只执行一次：
      // 两个并发调用共享同一恢复 Promise
      const recoverCalls = mockedAxios.get.mock.calls.filter(([url]) => String(url).includes('/getFile'));
      // 恢复(1) + 每个并发调用的 getFileStream getFileInfo(2) = 3
      expect(recoverCalls.length).toBeLessThanOrEqual(3);
    });
  });

  describe('upload transport memory fixes', () => {
    const mockFileInfo = (expectedFileId: string) => {
      mockedAxios.get.mockResolvedValueOnce({
        data: { result: { file_id: expectedFileId, file_path: 'documents/file.bin', file_size: 4 } },
      } as any);
    };

    it('sends uploads without following redirects (native transport, no body re-buffering)', async () => {
      mockedAxios.post.mockResolvedValueOnce({
        data: { ok: true, result: { document: { file_id: 'document-id' } } },
      } as any);
      mockFileInfo('document-id');

      await createService().uploadFile(Buffer.from('test'), 'test.bin');

      expect(mockedAxios.post).toHaveBeenCalledWith(
        expect.stringContaining('/sendDocument'),
        expect.anything(),
        expect.objectContaining({
          maxRedirects: 0,
          timeout: 15 * 60 * 1000,
        }),
      );
    });

    it('sends sendPhoto without following redirects', async () => {
      mockedAxios.post.mockResolvedValueOnce({
        data: { ok: true, result: { photo: [{ file_id: 'p1' }, { file_id: 'p2' }] } },
      } as any);
      mockFileInfo('p2');

      await createService().uploadPhoto(Buffer.from('img'), 'img.png');

      expect(mockedAxios.post).toHaveBeenCalledWith(
        expect.stringContaining('/sendPhoto'),
        expect.anything(),
        expect.objectContaining({ maxRedirects: 0 }),
      );
    });

    it('destroys the upload source stream when the request fails', async () => {
      const source = Readable.from(Buffer.alloc(1024));
      const err502 = new Error('Bad Gateway');
      (err502 as any).response = { status: 502, data: { ok: false, description: 'Bad Gateway' } };
      mockedAxios.post.mockRejectedValueOnce(err502);

      await expect(createService().uploadFile(source, 'test.bin')).rejects.toThrow('Bad Gateway');
      expect(source.destroyed).toBe(true);
    });

    it('releases the source stream without issuing a follow-up getFile query', async () => {
      const source = Readable.from(Buffer.from('abc'));
      mockedAxios.post.mockResolvedValueOnce({
        data: { ok: true, result: { document: { file_id: 'document-id' } } },
      } as any);

      const result = await createService().uploadFile(source, 'test.bin', undefined, 3);

      expect(result).toEqual({
        file_id: 'document-id',
        file_path: '',
        file_size: 3,
        message_id: null,
        chat_id: '1',
        file_unique_id: null,
      });
      expect(source.destroyed || source.readableEnded).toBe(true);
      expect(mockedAxios.get).not.toHaveBeenCalled();
    });

    it('marks only strict no-cache uploads for Bot API local-media release', async () => {
      mockedAxios.post.mockResolvedValueOnce({
        data: {
          ok: true,
          result: { document: { file_id: 'document-id', file_size: 4 }, local_cache_released: true },
        },
      } as any);

      await expect(createService().uploadFile(Buffer.from('test'), 'test.bin', undefined, 4, { noCache: true }))
        .resolves.toEqual({
          file_id: 'document-id',
          file_path: '',
          file_size: 4,
          message_id: null,
          chat_id: '1',
          file_unique_id: null,
          localCacheReleased: true,
        });

      expect(mockedAxios.post).toHaveBeenCalledWith(
        expect.stringContaining('/sendDocument'),
        expect.anything(),
        expect.objectContaining({
          headers: expect.objectContaining({ 'X-Telegram-No-Cache': '1' }),
        }),
      );
      expect(mockedAxios.get).not.toHaveBeenCalled();
    });

    it('exposes pending local-media cleanup and retries only the guarded release endpoint', async () => {
      mockedAxios.post
        .mockResolvedValueOnce({
          data: {
            ok: true,
            result: { document: { file_id: 'document-id', file_size: 4 }, local_cache_released: false },
          },
        } as any)
        .mockResolvedValueOnce({ data: { ok: true, result: true } } as any);
      const service = createService();

      await expect(service.uploadFile(Buffer.from('test'), 'test.bin', undefined, 4, { noCache: true }))
        .resolves.toEqual({
          file_id: 'document-id',
          file_path: '',
          file_size: 4,
          message_id: null,
          chat_id: '1',
          file_unique_id: null,
          localCacheReleased: false,
        });
      await expect(service.releaseLocalFile('document-id')).resolves.toBeUndefined();

      expect(mockedAxios.post).toHaveBeenLastCalledWith(
        expect.stringContaining('/releaseLocalFile'),
        { file_id: 'document-id' },
        expect.objectContaining({ maxRedirects: 0, timeout: 30 * 1000 }),
      );
    });

    it('rejects redirect responses without following or retrying them', async () => {
      mockedAxios.post.mockRejectedValue({
        response: { status: 302, data: {}, headers: { location: 'http://redirect.example/somewhere' } },
      } as any);

      await expect(createService().uploadFile(Buffer.from('test'), 'test.bin'))
        .rejects.toThrow('重定向');
      // 3xx 不是可重试错误：仅一次上传尝试，且不向 Location 重发请求体
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });

    it('keeps stream uploads single-attempt and releases the source on exhausted retries', async () => {
      const source = Readable.from(Buffer.from('x'));
      const err429 = new Error('Request failed with status code 429');
      (err429 as any).response = { status: 429, data: { ok: false, parameters: { retry_after: 1 } } };
      mockedAxios.post.mockRejectedValue(err429);

      await expect(createService().uploadFile(source, 'test.bin')).rejects.toThrow();
      // 流式上传保持 1 次尝试（流只能消费一次），失败后源流已释放
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      expect(source.destroyed).toBe(true);
    });
  });

  describe('telegramRequest streamed error bodies', () => {
    it('parses a streamed 500 local-file error and classifies it as recoverable', async () => {
      const body = Readable.from([JSON.stringify({
        ok: false,
        error_code: 500,
        description: 'Failed to open TDLib local file: x',
      })]);
      const service = createService();
      await expect((service as any).telegramRequest(
        () => Promise.reject({ response: { status: 500, data: body, headers: {} } }),
        'getRealtimeFileStream',
      )).rejects.toBeInstanceOf(TelegramStreamPathError);
      expect(body.destroyed).toBe(true);
    });

    it('parses a streamed 404 invalid file_id error as a permanent file error', async () => {
      const body = Readable.from([JSON.stringify({ ok: false, description: 'Bad Request: invalid file_id' })]);
      const service = createService();
      await expect((service as any).telegramRequest(
        () => Promise.reject({ response: { status: 404, data: body, headers: {} } }),
        'getFileStream',
      )).rejects.toBeInstanceOf(TelegramFileNotFoundError);
      expect(body.destroyed).toBe(true);
    });

    it('destroyed oversized streamed body falls back to a generic error', async () => {
      const body = Readable.from([Buffer.alloc(9_000, 0x61)]);
      const service = createService();
      await expect((service as any).telegramRequest(
        () => Promise.reject({ response: { status: 500, data: body, headers: {} } }),
        'getRealtimeFileStream',
      )).rejects.not.toBeInstanceOf(TelegramStreamPathError);
      expect(body.destroyed).toBe(true);
    });
  });
});
