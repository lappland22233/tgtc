import { Injectable } from '@nestjs/common';
import {
  DOWNLOAD_CONFIG_DEFAULTS,
  DOWNLOAD_CONFIG_KEYS,
  normalizeDownloadConfigNumber,
} from '../common/constants/download-config';
import { ConfigCacheService } from '../common/services/config-cache.service';
import { VersionService } from '../version/version.service';
import { PublicConfigDto } from './public-config.dto';

const DEFAULT_SITE_TITLE = '文件分发系统';

@Injectable()
export class PublicConfigService {
  constructor(
    private readonly configCacheService: ConfigCacheService,
    private readonly versionService: VersionService,
  ) {}

  async getPublicConfig(): Promise<PublicConfigDto> {
    const [siteTitle, version, maxBatchRaw] = await Promise.all([
      this.configCacheService.get('SITE_TITLE', DEFAULT_SITE_TITLE),
      Promise.resolve(this.versionService.getCurrentVersion()),
      this.configCacheService.get(
        DOWNLOAD_CONFIG_KEYS.MAX_BATCH_FILES,
        DOWNLOAD_CONFIG_DEFAULTS[DOWNLOAD_CONFIG_KEYS.MAX_BATCH_FILES],
      ),
    ]);

    return {
      siteTitle: siteTitle.trim() || DEFAULT_SITE_TITLE,
      version,
      downloadMaxBatchFiles: Math.floor(
        normalizeDownloadConfigNumber(DOWNLOAD_CONFIG_KEYS.MAX_BATCH_FILES, maxBatchRaw),
      ),
    };
  }
}
