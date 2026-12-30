import { PublicConfigService } from './public-config.service';
import { VersionService } from '../version/version.service';

jest.mock('fs/promises', () => ({ readFile: jest.fn() }));

describe('PublicConfigService', () => {
  const configCacheService = {
    get: jest.fn(),
  };
  const versionService = {
    getCurrentVersion: jest.fn(() => 'unknown'),
  } as unknown as VersionService;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('只返回固定 DTO 白名单，并从 VersionService 读取 SITE_TITLE 和运行版本', async () => {
    configCacheService.get.mockImplementation(async (key: string) => {
      if (key === 'SITE_TITLE') return '  TGTC Beta  ';
      if (key === 'FILE_DOWNLOAD_MAX_BATCH_FILES') return '80';
      return '';
    });
    (versionService.getCurrentVersion as jest.Mock).mockReturnValue('1.2.3');
    const service = new PublicConfigService(configCacheService as any, versionService);

    await expect(service.getPublicConfig()).resolves.toEqual({
      siteTitle: 'TGTC Beta',
      version: '1.2.3',
      downloadMaxBatchFiles: 80,
    });
    expect(configCacheService.get).toHaveBeenCalledWith('SITE_TITLE', '文件分发系统');
    expect(configCacheService.get).toHaveBeenCalledWith('FILE_DOWNLOAD_MAX_BATCH_FILES', '50');
  });

  it('SITE_TITLE 为空或 VERSION 不可读取时使用安全回退值', async () => {
    configCacheService.get.mockImplementation(async (key: string, fallback: string) => {
      if (key === 'SITE_TITLE') return '   ';
      return fallback;
    });
    (versionService.getCurrentVersion as jest.Mock).mockReturnValue('unknown');
    const service = new PublicConfigService(configCacheService as any, versionService);

    await expect(service.getPublicConfig()).resolves.toEqual({
      siteTitle: '文件分发系统',
      version: 'unknown',
      downloadMaxBatchFiles: 50,
    });
  });

  it('批量下载上限越界时按统一区间裁剪，且不暴露其它下载调度键', async () => {
    configCacheService.get.mockImplementation(async (key: string, fallback: string) => {
      if (key === 'SITE_TITLE') return '站点';
      if (key === 'FILE_DOWNLOAD_MAX_BATCH_FILES') return '999';
      return fallback;
    });
    const service = new PublicConfigService(configCacheService as any, versionService);
    const cfg = await service.getPublicConfig();
    expect(cfg.downloadMaxBatchFiles).toBe(200);
    expect(cfg).not.toHaveProperty('FILE_DOWNLOAD_MAX_ACTIVE_STREAMS');
    expect(Object.keys(cfg).sort()).toEqual(['downloadMaxBatchFiles', 'siteTitle', 'version']);
  });
});
