import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { FileService } from './file.service';

/**
 * 高危回归：uploadMultiple 预检算出了 magic bytes 结果却丢弃，
 * 随后以 skipTypeCheck=true 调 createProcessingFile 而不传 options，
 * 导致批量上传的 detectedExtension 恒为 null——魔数一致性闸门对 /files/upload-multiple 形同虚设。
 */
function makeService(detectedExt: string | null) {
  const service = Object.create(FileService.prototype) as FileService;
  const createProcessingFile = jest.fn(async (_f: unknown, name: string) => ({
    id: 'f-new', uploadVersion: 1, originalName: name,
  }));
  Object.assign(service, {
    logger: new Logger('BatchMagicBytesSpec'),
    uploadConfig: {
      maxFileSizeBytes: 10 * 1024 * 1024,
      getFileSample: jest.fn(() => Buffer.from('x')),
      isFileTypeAllowed: jest.fn(async () => ({ allowed: true, detectedExt })),
    },
    createProcessingFile,
    cleanupTempFile: jest.fn(),
    uploadJobService: { createJob: jest.fn(() => ({ jobId: 'job-1' })), updateJob: jest.fn() },
    fileUploadQueue: { add: jest.fn().mockResolvedValue({}) },
  });
  return { service: service as any, createProcessingFile };
}

const multerFile = {
  originalname: 'a.png',
  mimetype: 'image/png',
  size: 8,
  path: '',
  buffer: Buffer.from('x'),
} as any;

describe('uploadMultiple 必须透传 magic bytes 探测结果', () => {
  it('探测为 png 时，createProcessingFile 的 options 带 detectedExtension=png', async () => {
    const { service, createProcessingFile } = makeService('png');
    // 只验证落库前的透传：后续持久化/入队不在本用例范围，令其在 createProcessingFile 后短路
    await service.uploadMultiple([multerFile], { id: 'u-1' }, undefined).catch(() => undefined);

    expect(createProcessingFile).toHaveBeenCalledTimes(1);
    const args = createProcessingFile.mock.calls[0] as unknown[];
    expect(args[4]).toBe(true); // skipTypeCheck：预检已做
    expect(args[7]).toEqual({ detectedExtension: 'png' });
  });

  it('伪装 MIME 被探测为 html 时同样透传（闸门据此拒绝内联）', async () => {
    const { service, createProcessingFile } = makeService('html');
    await service.uploadMultiple([multerFile], { id: 'u-1' }, undefined).catch(() => undefined);
    const args = createProcessingFile.mock.calls[0] as unknown[];
    expect(args[7]).toEqual({ detectedExtension: 'html' });
  });

  it('无可探测扩展名时透传 null，而不是丢弃 options', async () => {
    const { service, createProcessingFile } = makeService(null);
    await service.uploadMultiple([multerFile], { id: 'u-1' }, undefined).catch(() => undefined);
    const args = createProcessingFile.mock.calls[0] as unknown[];
    expect(args[7]).toEqual({ detectedExtension: null });
  });
});
