import {
  Controller,
  Delete,
  Get,
  HttpStatus,
  Logger,
  Optional,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtOrApiKeyAuthGuard } from '../api-key/jwt-or-api-key.guard';
import { User } from '../common/entities/user.entity';
import { ConfigCacheService } from '../common/services/config-cache.service';
import { RateLimitService } from '../common/services/rate-limit.service';
import { getClientIp } from '../common/utils/client-ip';
import { DOWNLOAD_ERROR_CODES, DownloadResourceException } from './download-resource-coordinator.service';
import { DownloadTaskService, type DownloadTaskView } from './download-task.service';

/**
 * 下载任务查询、取消与显式激活端点（登录态与 API Key 均可）。
 * 创建入口在 `POST /api/files/:id/download-tasks` / `POST /api/files/download-tasks/batch`。
 */
@Controller('download-tasks')
export class DownloadTaskController {
  private readonly logger = new Logger(DownloadTaskController.name);

  constructor(
    private readonly downloadTasks: DownloadTaskService,
    @Optional() private readonly rateLimitService?: RateLimitService,
    @Optional() private readonly configCacheService?: ConfigCacheService,
  ) {}

  /** 查询任务状态：排队原因、近似位置与建议重试间隔 */
  @Get(':taskId')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async getTask(
    @Param('taskId') taskId: string,
    @CurrentUser() user: User,
  ): Promise<DownloadTaskView> {
    return this.downloadTasks.refresh(taskId, ownerKeyOf(user));
  }

  /** 取消排队中的任务（幂等） */
  @Delete(':taskId')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async cancelTask(
    @Param('taskId') taskId: string,
    @CurrentUser() user: User,
  ): Promise<DownloadTaskView> {
    return this.downloadTasks.cancel(taskId, ownerKeyOf(user));
  }

  /**
   * 显式激活被延迟创建的 pending 任务。只有实际 pending→active 才计一次入口限流；
   * 重复激活/网络重试保持幂等，不重复扣减。
   */
  @Post(':taskId/activate')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async activateTask(
    @Param('taskId') taskId: string,
    @CurrentUser() user: User,
    @Req() req: Request,
  ): Promise<DownloadTaskView> {
    const ownerKey = ownerKeyOf(user);
    const claim = this.downloadTasks.claimPendingActivation(taskId, ownerKey);
    if (claim === 'busy') return this.downloadTasks.refresh(taskId, ownerKey);
    if (claim === 'not-pending') return this.downloadTasks.activate(taskId, ownerKey);
    try {
      await this.assertDownloadRateLimit(user, getClientIp(req));
      return this.downloadTasks.activate(taskId, ownerKey);
    } finally {
      this.downloadTasks.releaseActivationClaim(taskId);
    }
  }

  private async assertDownloadRateLimit(user: User, clientIp: string): Promise<void> {
    if (!this.rateLimitService || !this.configCacheService) return;
    const limit = Number(await this.configCacheService.get('sec_download_rate_limit', '10')) || 10;
    const windowSec = Number(await this.configCacheService.get('sec_download_rate_window', '60')) || 60;
    const banMin = Number(await this.configCacheService.get('sec_download_rate_ban', '1')) || 1;
    const result = await this.rateLimitService.checkAndIncrement(
      `download:${user.id}:${clientIp}`,
      'download',
      limit,
      banMin * 60 * 1000,
      windowSec * 1000,
    );
    if (result.allowed) return;
    const waitMinutes = result.waitMinutes || banMin;
    this.logger.warn(
      `下载任务激活限流: user=${user.id} ip=${clientIp} limit=${limit}/${windowSec}s wait=${waitMinutes}min`,
    );
    throw new DownloadResourceException({
      status: HttpStatus.TOO_MANY_REQUESTS,
      errorCode: DOWNLOAD_ERROR_CODES.RATE_LIMITED,
      message: `下载过于频繁，请在 ${waitMinutes} 分钟后重试`,
      scope: 'system',
      retryAfterMs: Math.max(1, waitMinutes) * 60 * 1000,
    });
  }
}

/** 任务归属键：仅用登录身份，防止跨用户读取/取消他人任务 */
export function ownerKeyOf(user: User): string {
  return `user:${user.id}`;
}
