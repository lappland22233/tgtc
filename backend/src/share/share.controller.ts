import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  Req,
  Res,
  UseGuards,
  HttpException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import { Request, Response, CookieOptions } from 'express';
import { createHash, randomBytes } from 'crypto';
import { JwtOrApiKeyAuthGuard } from '../api-key/jwt-or-api-key.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { User } from '../common/entities/user.entity';
import { getClientIp } from '../common/utils/client-ip';
import { isSecureRequest } from '../common/utils/secure-request';
import { sanitizePreviewContentType } from '../common/utils/preview-content-type';
import { buildContentDisposition } from '../common/utils/content-disposition';
import { RateLimitService } from '../common/services/rate-limit.service';
import { ConfigCacheService } from '../common/services/config-cache.service';
import { StreamResponderService } from '../common/services/stream-responder.service';
import { ShareService } from './share.service';
import { FileService } from '../file/file.service';
import { CreateShareDto, UpdateShareDto, VerifyPasswordDto } from './share.dto';
import { ShareTargetType } from '../common/entities/share-link.entity';
import { MediaTicketService } from '../common/services/media-ticket.service';
import { DownloadTaskService } from '../file/download-task.service';
import { DOWNLOAD_ERROR_CODES, DownloadResourceException } from '../file/download-resource-coordinator.service';
import { CreateDownloadTaskBatchDto } from '../file/dto/create-download-task-batch.dto';

/**
 * 分享访问凭据 HttpOnly Cookie 名。
 * 密码验证成功后由服务端下发短期、不透明、不可读的 Cookie，
 * 适配原生 img/audio/video/iframe 无法可靠设置 Authorization Header 的限制（C-02 修复）。
 */
const SHARE_ACCESS_COOKIE = 'share_access';
/** 分享访问凭据有效期（与 access JWT 5 分钟对齐） */
const SHARE_ACCESS_TTL_MS = 5 * 60 * 1000;
/** 分享访客会话 Cookie：用于派生预览会话的不可逆访客标识（C-03 修复） */
const SHARE_VISITOR_COOKIE = 'share_visitor';
/** 访客 Cookie 有效期（与 access JWT 对齐，避免长期留存） */
const SHARE_VISITOR_TTL_MS = 5 * 60 * 1000;

/** 分享访问 Cookie 选项：HttpOnly、受限 Path、短 TTL、SameSite=Lax（与认证 Cookie 一致）。 */
function shareAccessCookieOptions(req: Request): CookieOptions {
  return {
    httpOnly: true,
    secure: isSecureRequest(req),
    sameSite: 'lax',
    path: '/api/s/',
    maxAge: SHARE_ACCESS_TTL_MS,
  };
}

/** 分享访客 Cookie 选项：HttpOnly、不可读、短 TTL、受限 Path。 */
function shareVisitorCookieOptions(req: Request): CookieOptions {
  return {
    httpOnly: true,
    secure: isSecureRequest(req),
    sameSite: 'lax',
    path: '/api/s/',
    maxAge: SHARE_VISITOR_TTL_MS,
  };
}

/**
 * 分享链接控制器。
 *
 * 路由设计：
 * - POST   /api/shares            创建分享（需登录）
 * - GET    /api/shares            列出我的分享（需登录）
 * - GET    /api/shares/:id        查看分享详情（需登录）
 * - PATCH  /api/shares/:id        更新分享设置（需登录）
 * - DELETE /api/shares/:id        取消分享（需登录）
 * - GET    /api/s/:token          公开入口，返回元数据（**不返回字节**）
 * - POST   /api/s/:token/verify   提交密码验证
 * - GET    /api/s/:token/download/:fileId   公开下载入口
 *
 * 注意：/api/s/:token 系列路由**不带** JwtAuthGuard，但 ShareService 内部
 * 严格校验 token + access JWT（若需密码）。
 *
 * 路由冲突注意：/s/:token 与 /s/:token/verify、/s/:token/download/:fileId
 * 不会冲突，因为静态段 /verify 和 /download/:fileId 优先于 :token 占位。
 */
@Controller()
export class ShareController {
  constructor(
    private readonly shareService: ShareService,
    private readonly fileService: FileService,
    private readonly rateLimitService: RateLimitService,
    private readonly configCacheService: ConfigCacheService,
    private readonly streamResponder: StreamResponderService,
    private readonly mediaTicketService: MediaTicketService,
    private readonly downloadTasks: DownloadTaskService,
  ) {}

  /**
   * 读取分享访问凭据：仅从 HttpOnly Cookie（C-02 新流程）读取。
   *
   * G5-10：已移除旧 query 参数 ?access= 回退。
   * 原因：?access=<JWT> 会把访问凭证写进 URL，落入访问日志 / 浏览器历史，
   * 构成凭据泄漏面。前端 ShareView 已完全改用 HttpOnly Cookie 携带 access JWT
   * （见 FolderShareBrowser.vue 注释「凭据由 HttpOnly Cookie 携带，URL 不附加
   * access JWT」），因此可安全移除 query 回退。返回 undefined 表示未携带凭据。
   */
  private getAccessJwt(req: Request): string | undefined {
    const fromCookie = typeof req.cookies?.[SHARE_ACCESS_COOKIE] === 'string'
      ? (req.cookies[SHARE_ACCESS_COOKIE] as string)
      : undefined;
    return fromCookie;
  }

  /**
   * 获取（必要时签发）分享访客会话标识的 sha256 摘要（C-03 修复）。
   *
   * - 首次预览请求时下发短期 HttpOnly `share_visitor` Cookie（高熵随机值），
   *   浏览器原生 img/audio/video 子请求自动携带；
   * - visitorHash = sha256(Cookie 值)，仅存不可逆摘要到分享预览会话表，
   *   原始 Cookie 值不落库、不进日志；
   * - 同 Cookie（同访客 + 同分享路径）派生同一 hash → 同会话幂等免扣；
   *   换浏览器/清 Cookie → 新 hash → 新会话重新计数。
   */
  private readShareVisitor(req: Request): string | null {
    const visitor = typeof req.cookies?.[SHARE_VISITOR_COOKIE] === 'string'
      ? (req.cookies[SHARE_VISITOR_COOKIE] as string)
      : '';
    if (!visitor || visitor.length < 32) return null;
    return visitor;
  }

  private hashVisitor(visitor: string): string {
    return createHash('sha256').update(`share-visitor:${visitor}`).digest('hex');
  }

  private getOrCreateVisitorHash(req: Request, res: Response): string {
    let visitor = this.readShareVisitor(req);
    if (!visitor) {
      visitor = randomBytes(32).toString('base64url');
      res.cookie(SHARE_VISITOR_COOKIE, visitor, shareVisitorCookieOptions(req));
    }
    return this.hashVisitor(visitor);
  }

  /**
   * 批量任务激活/轮询时滑动续期访客 Cookie（值不变，仅刷新 TTL）：
   * 否则 5 分钟 Cookie 过期会让仍在排队的分享批次后续请求全部 404，即使任务本身最长存活 2 小时。
   */
  private refreshVisitorCookie(req: Request, res: Response): string | null {
    const visitor = this.readShareVisitor(req);
    if (!visitor) return null;
    res.cookie(SHARE_VISITOR_COOKIE, visitor, shareVisitorCookieOptions(req));
    return this.hashVisitor(visitor);
  }

  /**
   * 公开分享端点的 IP+token 维度限流。
   * 防止攻击者高频访问 /s/:token 系列接口，快速耗尽 maxAccessCount（DoS）。
   * 阈值从安全配置动态读取（热更新），默认 60 次/分钟。
   */
  private async assertShareRateLimit(token: string, req: Request): Promise<void> {
    const ip = getClientIp(req);
    const limit = Number(await this.configCacheService.get('sec_share_rate_limit', '60')) || 60;
    const windowMs = (Number(await this.configCacheService.get('sec_share_rate_window', '60')) || 60) * 1000;
    const lockMs = (Number(await this.configCacheService.get('sec_share_rate_ban', '60')) || 60) * 1000;
    const tokenDigest = createHash('sha256').update(`share-rate:${token}`).digest('hex');
    const result = await this.rateLimitService.checkAndIncrement(
      `share:${ip}:${tokenDigest}`,
      'share_access',
      limit,
      lockMs,
      windowMs,
    );
    if (!result.allowed) {
      throw new DownloadResourceException({
        status: HttpStatus.TOO_MANY_REQUESTS,
        errorCode: DOWNLOAD_ERROR_CODES.RATE_LIMITED,
        message: '访问过于频繁，请稍后再试',
        scope: 'system',
        retryAfterMs: Math.max(1, result.waitMinutes || 1) * 60 * 1000,
      });
    }
  }

  /** 分享任务归属：linkId + visitor 摘要，绝不把 token 明文写入 ownerKey/限流表。 */
  private shareTaskOwnerKey(linkId: string, visitorHash: string): string {
    return `share:${createHash('sha256').update(`${linkId}:${visitorHash}`).digest('hex')}`;
  }

  /**
   * 分享预览端点的独立限流（与下载限流分离）。
   * 视频 seek 会产生大量 Range 请求，阈值放宽为 sec_share_rate_limit 的 3 倍
   * （默认 60×3=180 次），窗口与锁定时长沿用同一配置。
   */
  private async assertSharePreviewRateLimit(token: string, req: Request): Promise<void> {
    const ip = getClientIp(req);
    await this.enforceSharePreviewRateLimit(`share_preview:${ip}:${token}`);
  }

  /**
   * 非法/缺失媒体票据统一计入固定每 IP 限流键：
   * 绝不能把未验签的原始 ?ticket= 拼进限流键，否则攻击者每次换随机 ticket
   * 就能绕过单 IP 限流并向限流表无限插入新行。
   */
  private async assertSharePreviewTicketFailureRateLimit(req: Request): Promise<void> {
    const ip = getClientIp(req);
    await this.enforceSharePreviewRateLimit(`share_preview_ticket:${ip}`);
  }

  /** 分享预览限流执行器：键由调用方构造，阈值沿用预览入口的 3 倍基数 */
  private async enforceSharePreviewRateLimit(rateLimitKey: string): Promise<void> {
    const baseLimit = Number(await this.configCacheService.get('sec_share_rate_limit', '60')) || 60;
    const windowMs = (Number(await this.configCacheService.get('sec_share_rate_window', '60')) || 60) * 1000;
    const lockMs = (Number(await this.configCacheService.get('sec_share_rate_ban', '60')) || 60) * 1000;
    const result = await this.rateLimitService.checkAndIncrement(
      rateLimitKey,
      'share_access',
      baseLimit * 3,
      lockMs,
      windowMs,
    );
    if (!result.allowed) {
      throw new HttpException('访问过于频繁，请稍后再试', HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  // ==================== 需登录的接口 ====================

  @Post('shares')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async createShare(@CurrentUser() user: User, @Body() dto: CreateShareDto) {
    return this.shareService.createShare(user.id, dto);
  }

  @Get('shares')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async listMyShares(
    @CurrentUser() user: User,
    @Query('targetType') targetType?: ShareTargetType,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.shareService.listMyShares(user.id, {
      targetType: targetType as ShareTargetType | undefined,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('shares/:id')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async getShare(@Param('id') id: string, @CurrentUser() user: User) {
    return this.shareService.getShareById(id, user.id);
  }

  @Patch('shares/:id')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async updateShare(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Body() dto: UpdateShareDto,
  ) {
    return this.shareService.updateShare(id, user.id, dto);
  }

  @Delete('shares/:id')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async cancelShare(@Param('id') id: string, @CurrentUser() user: User) {
    await this.shareService.cancelShare(id, user.id);
    return { status: 'cancelled' };
  }

  // ==================== 公开接口（/s/:token） ====================

  /**
   * 公开访问入口：返回分享元数据，**不返回文件字节**。
   * 严格模式：需密码且未通过 access JWT → 只返回 { requiresPassword: true }，
   * 不查询 target 表。
   */
  @Get('s/:token')
  async getSharePublicInfo(
    @Param('token') token: string,
    @Req() req: Request,
  ) {
    await this.assertShareRateLimit(token, req);
    return this.shareService.getSharePublicInfo(token, this.getAccessJwt(req));
  }

  /**
   * 密码验证入口：提交明文密码，验证通过后由服务端下发短期 HttpOnly Cookie。
   * 前端不再持有或拼接 access JWT（C-02 修复）；兼容期已结束（SEC-103），
   * 响应体不再返回 accessJwt，访问凭据仅通过 HttpOnly `share_access` Cookie 下发。
   */
  @Post('s/:token/verify')
  async verifyPassword(
    @Param('token') token: string,
    @Body() dto: VerifyPasswordDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const ip = getClientIp(req);
    const { accessJwt } = await this.shareService.verifyPassword(token, dto.password, ip);
    res.cookie(SHARE_ACCESS_COOKIE, accessJwt, shareAccessCookieOptions(req));
    return { verified: true };
  }

  /** 公开媒体缩略图：鉴权但不计入分享访问/下载次数。 */
  @Get('s/:token/thumbnail/:fileId')
  async getThumbnail(
    @Param('token') token: string,
    @Param('fileId') fileId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    try {
      await this.assertShareRateLimit(token, req);
      const accessJwt = this.getAccessJwt(req);
      const result = await this.shareService.getShareThumbnailStream(token, fileId, accessJwt);
      await this.streamResponder.send({
        res,
        headers: {
          'Content-Type': result.contentType,
          'Cache-Control': accessJwt ? 'private, max-age=300' : 'public, max-age=300',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
        },
        stream: result.stream,
      });
    } catch (error) {
      this.streamResponder.handleError(res, error, '获取缩略图失败', req);
    }
  }

  /** 公开高清封面：鉴权但不计入分享访问/下载次数。 */
  @Get('s/:token/thumbnail-hd/:fileId')
  async getHdThumbnail(
    @Param('token') token: string,
    @Param('fileId') fileId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    try {
      await this.assertShareRateLimit(token, req);
      const accessJwt = this.getAccessJwt(req);
      const result = await this.shareService.getShareHdThumbnailStream(token, fileId, accessJwt);
      await this.streamResponder.send({
        res,
        headers: {
          'Content-Type': result.contentType,
          'Cache-Control': accessJwt ? 'private, max-age=300' : 'public, max-age=300',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
        },
        stream: result.stream,
      });
    } catch (error) {
      this.streamResponder.handleError(res, error, '获取高清缩略图失败', req);
    }
  }

  /** 分享文件缓存状态：供前端判断冷资源单连接策略，不消费访问次数。 */
  @Get('s/:token/cache-status/:fileId')
  async getCacheStatus(
    @Param('token') token: string,
    @Param('fileId') fileId: string,
    @Req() req: Request,
  ) {
    await this.assertShareRateLimit(token, req);
    return this.shareService.getShareCacheStatus(token, fileId, this.getAccessJwt(req));
  }

  /**
   * 公开下载入口：流式返回文件内容。
   * 需要校验：
   * - 分享链接存在且可用
   * - 若分享有密码，必须携带有效的访问凭据（HttpOnly Cookie `share_access` 优先，兼容期接受 query ?access=）
   * - fileId 必须属于此分享的 target
   */
  // ==================== 分享域下载任务（与登录域共用状态机） ====================

  @Post('s/:token/download-tasks/batch')
  async createShareDownloadTasks(
    @Param('token') token: string,
    @Body() dto: CreateDownloadTaskBatchDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.assertShareRateLimit(token, req);
    const accessJwt = this.getAccessJwt(req);
    const { link, files, items: targetItems } = await this.shareService.getShareDownloadTaskTargets(
      token,
      dto.fileIds,
      accessJwt,
    );
    const visitorHash = this.getOrCreateVisitorHash(req, res);
    const ownerKey = this.shareTaskOwnerKey(link.id, visitorHash);
    const items = targetItems.map(item => ({
      fileId: item.fileId,
      fileName: item.file?.originalName,
      size: item.file ? Number(item.file.size) : undefined,
      taskId: undefined as string | undefined,
      status: item.status as string,
      errorCode: item.errorCode,
      message: item.message,
    }));
    if (files.length === 0) return { batchId: null, items };

    const inputs = files.map(file => ({
      ownerKey,
      fileId: file.id,
      contentVersion: file.uploadVersion,
      expectedSize: Number(file.size),
      downloadUrl: `/api/s/${encodeURIComponent(token)}/download/${encodeURIComponent(file.id)}`,
      countsTowardCache: true,
    }));
    const limit = Number(await this.configCacheService.get('sec_share_rate_limit', '60')) || 60;
    const windowSec = Number(await this.configCacheService.get('sec_share_rate_window', '60')) || 60;
    const estimatedWaitMs = Math.max(0, Math.ceil(inputs.length / Math.max(1, limit)) - 1) * windowSec * 1000;
    const batch = this.downloadTasks.createDeferredBatch(
      inputs,
      Date.now() + Math.min(2 * 60 * 60 * 1000, estimatedWaitMs + 10 * 60 * 1000),
    );
    let cursor = 0;
    for (const item of items) {
      if (item.status !== 'pending') continue;
      const view = batch.views[cursor++];
      if (!view) continue;
      item.taskId = view.taskId;
      item.status = view.status;
      item.message = view.message;
    }
    return { batchId: batch.batchId, items };
  }

  @Post('s/:token/download-tasks/:taskId/activate')
  async activateShareDownloadTask(
    @Param('token') token: string,
    @Param('taskId') taskId: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const accessJwt = this.getAccessJwt(req);
    const link = await this.shareService.getUsableShareLink(token, accessJwt, false);
    const visitorHash = this.refreshVisitorCookie(req, res);
    if (!visitorHash) throw new NotFoundException('下载任务不存在或已过期');
    const ownerKey = this.shareTaskOwnerKey(link.id, visitorHash);
    const claim = this.downloadTasks.claimPendingActivation(taskId, ownerKey);
    if (claim === 'busy') return this.downloadTasks.refresh(taskId, ownerKey);
    if (claim === 'not-pending') return this.downloadTasks.activate(taskId, ownerKey);
    try {
      const info = this.downloadTasks.getTaskFileInfo(taskId, ownerKey);
      await this.shareService.assertShareFileDownloadable(link, info.fileId);
      await this.assertShareRateLimit(token, req);
      return this.downloadTasks.activate(taskId, ownerKey);
    } finally {
      this.downloadTasks.releaseActivationClaim(taskId);
    }
  }

  @Get('s/:token/download-tasks/:taskId')
  async getShareDownloadTask(
    @Param('token') token: string,
    @Param('taskId') taskId: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const link = await this.shareService.getUsableShareLink(token, this.getAccessJwt(req), false);
    const visitorHash = this.refreshVisitorCookie(req, res);
    if (!visitorHash) throw new NotFoundException('下载任务不存在或已过期');
    const ownerKey = this.shareTaskOwnerKey(link.id, visitorHash);
    const info = this.downloadTasks.getTaskFileInfo(taskId, ownerKey);
    await this.shareService.assertShareFileDownloadable(link, info.fileId);
    return this.downloadTasks.refresh(taskId, ownerKey);
  }

  @Delete('s/:token/download-tasks/:taskId')
  async cancelShareDownloadTask(
    @Param('token') token: string,
    @Param('taskId') taskId: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const accessJwt = this.getAccessJwt(req);
    const link = await this.shareService.getUsableShareLink(token, accessJwt, false);
    const visitorHash = this.refreshVisitorCookie(req, res);
    if (!visitorHash) throw new NotFoundException('下载任务不存在或已过期');
    const ownerKey = this.shareTaskOwnerKey(link.id, visitorHash);
    const info = this.downloadTasks.getTaskFileInfo(taskId, ownerKey);
    await this.shareService.assertShareFileDownloadable(link, info.fileId);
    return this.downloadTasks.cancel(taskId, ownerKey);
  }

  @Get('s/:token/download/:fileId')
  async downloadFile(
    @Param('token') token: string,
    @Param('fileId') fileId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const ip = getClientIp(req);
    const accessJwt = this.getAccessJwt(req);
    const visitorHash = this.getOrCreateVisitorHash(req, res);
    const link = await this.shareService.getUsableShareLink(token, accessJwt, true);
    const ownerKey = this.shareTaskOwnerKey(link.id, visitorHash);

    // 先拿活跃流租约，再消费 taskTicket；无效/缺失/重放票据仍走分享入口限流。
    const streamLease = this.fileService.acquireDownloadStreamLease({ ip, kind: 'cached' });
    const releaseStreamLease = () => streamLease.release();
    res.once('close', releaseStreamLease);
    try {
      if (res.destroyed) {
        releaseStreamLease();
        return;
      }
      const taskTicket = typeof req.query.taskTicket === 'string' ? req.query.taskTicket : undefined;
      const ticketAccepted = taskTicket
        ? this.downloadTasks.consumeTicket(taskTicket, ownerKey, fileId)
        : false;
      if (!ticketAccepted) await this.assertShareRateLimit(token, req);

      const result = await this.shareService.getShareDownloadStream(
        token,
        fileId,
        accessJwt,
        ip,
        req.headers.range,
        typeof req.headers['if-range'] === 'string' ? req.headers['if-range'] : undefined,
        visitorHash,
      );

      const isRange = result.start !== undefined && result.end !== undefined && result.total !== undefined;
      await this.streamResponder.send({
        res,
        status: isRange ? 206 : undefined,
        range: isRange ? { start: result.start!, end: result.end!, total: result.total! } : undefined,
        headers: {
          'Content-Type': result.contentType,
          'Content-Disposition': buildContentDisposition('attachment', result.filename),
          'Content-Length': result.size.toString(),
          ETag: result.etag || '"0"',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
        },
        stream: result.stream,
        accessLogId: result.accessLogId,
        updateAccessLog: (id, bytes) => this.fileService.updateAccessLogResponseSize(id, bytes),
      });
    } finally {
      releaseStreamLease();
    }
  }

  /** 为已验证的分享访问签发短期媒体预览票据；密码凭据仅从 HttpOnly Cookie 读取。 */
  @Post('s/:token/media-ticket/:fileId')
  async issueShareMediaTicket(
    @Param('token') token: string,
    @Param('fileId') fileId: string,
    @Req() req: Request,
  ) {
    await this.assertSharePreviewRateLimit(token, req);
    const file = await this.shareService.getShareMediaTicketFile(token, fileId, this.getAccessJwt(req));
    const link = await this.shareService.getShareLinkByToken(token);
    return {
      ticket: this.mediaTicketService.issue({
        fileId: file.id,
        uploadVersion: file.uploadVersion,
        subject: link.id,
        scope: 'share',
        purpose: 'preview',
      }),
      expiresIn: 300,
    };
  }

  /**
   * 匿名分享媒体取流：票据签发阶段完成密码 Cookie 校验；取流阶段持续校验
   * 分享状态、次数、文件归属和版本，以支持不携带浏览器 Cookie 的 Android 媒体栈。
   */
  @Get('media/share-ticket')
  async previewShareWithMediaTicket(@Query('ticket') ticket: string, @Req() req: Request, @Res() res: Response) {
    try {
      const rawTicket = typeof ticket === 'string' ? ticket : '';
      let payload: ReturnType<MediaTicketService['verify']>;
      try {
        // 纯本地 AES-256-GCM 验签/解密先于任何持久化写入；非法/缺失票据只计入固定每 IP 键
        payload = this.mediaTicketService.verify(rawTicket);
        if (payload.scope !== 'share' || payload.purpose !== 'preview') {
          throw new HttpException('媒体票据用途不匹配', HttpStatus.BAD_REQUEST);
        }
      } catch (ticketError) {
        await this.assertSharePreviewTicketFailureRateLimit(req);
        throw ticketError;
      }
      // 仅合法票据按其摘要限流（同一票据多次 Range 请求共享同一限流桶）
      const ticketKey = createHash('sha256').update(rawTicket).digest('hex');
      await this.assertSharePreviewRateLimit(ticketKey, req);
      const rangeHeader = req.headers.range;
      const result = await this.shareService.getSharePreviewStreamForMediaTicket(
        payload.subject,
        payload.fileId,
        payload.uploadVersion,
        getClientIp(req),
        rangeHeader || undefined,
        payload.nonce,
        typeof req.headers['if-range'] === 'string' ? req.headers['if-range'] : undefined,
      );
      const range = 'start' in result
        ? { start: result.start, end: result.end, total: result.total }
        : undefined;
      await this.streamResponder.send({
        res,
        status: range ? 206 : undefined,
        range,
        headers: {
          'Content-Type': sanitizePreviewContentType(result.contentType),
          'Content-Disposition': buildContentDisposition('inline', result.filename),
          'Content-Length': result.size.toString(),
          ETag: result.etag || '"0"',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        },
        stream: result.stream,
        accessLogId: result.accessLogId,
        updateAccessLog: (accessLogId, bytes) => this.fileService.updateAccessLogResponseSize(accessLogId, bytes),
      });
    } catch (error) {
      this.streamResponder.handleError(res, error, '媒体票据预览失败', req);
    }
  }

  /**
   * 公开预览端点：inline 返回文件内容供分享页内预览。
   * 校验链与下载一致（Service 内部校验 token/密码/fileId 归属），差异：
   * - Content-Disposition 为 inline，支持 Range（Range 不消费访问额度）
   * - 独立限流（阈值为下载端点的 3 倍）
   * - 防 XSS：html/svg+xml/xml 类型强制降级为 text/plain（配合 nosniff）
   */
  @Get('s/:token/preview/:fileId')
  async previewFile(
    @Param('token') token: string,
    @Param('fileId') fileId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    try {
      await this.assertSharePreviewRateLimit(token, req);
      const ip = getClientIp(req);
      const rangeHeader = req.headers.range;
      const result = await this.shareService.getSharePreviewStream(
        token,
        fileId,
        this.getAccessJwt(req),
        ip,
        rangeHeader || undefined,
        this.getOrCreateVisitorHash(req, res),
        typeof req.headers['if-range'] === 'string' ? req.headers['if-range'] : undefined,
      );

      // 命中 Range → 206 + Content-Range；否则 200 全量
      const isRange = result.start !== undefined && result.end !== undefined && result.total !== undefined;
      await this.streamResponder.send({
        res,
        status: isRange ? 206 : undefined,
        range: isRange
          ? { start: result.start!, end: result.end!, total: result.total! }
          : undefined,
        headers: {
          'Content-Type': sanitizePreviewContentType(result.contentType),
          'Content-Disposition': buildContentDisposition('inline', result.filename),
          'Content-Length': result.size.toString(),
          ETag: result.etag || '"0"',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        },
        stream: result.stream,
        accessLogId: result.accessLogId,
        updateAccessLog: (id, bytes) => this.fileService.updateAccessLogResponseSize(id, bytes),
      });
    } catch (error) {
      this.streamResponder.handleError(res, error, '预览失败', req);
    }
  }

  /**
   * 浏览文件夹分享中的子文件夹内容（公开接口）。
   * 若分享有密码，必须携带有效的访问凭据（HttpOnly Cookie `share_access` 优先，兼容期接受 query ?access=）。
   * 后端校验 folderId 在分享 target 子树内后返回 subfolders + files。
   */
  @Get('s/:token/folder/:folderId/contents')
  async listFolderContents(
    @Param('token') token: string,
    @Param('folderId') folderId: string,
    @Req() req: Request,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    await this.assertShareRateLimit(token, req);
    const link = await this.shareService.getShareLinkByToken(token);
    await this.shareService.assertShareUsablePublic(link);
    // 严格模式：密码校验
    const accessJwt = this.getAccessJwt(req);
    if (link.password) {
      if (!accessJwt) {
        return { requiresPassword: true };
      }
      const ok = await this.shareService.verifyAccessJwtForLink(link, accessJwt);
      if (!ok) return { requiresPassword: true };
    }
    // G5-07：先做子树纯校验，再消费访问配额。
    // 若 folderId 无效/越界/已删除，直接拒绝且不扣 maxAccessCount，
    // 避免无效请求烧掉有限次数的分享配额（此前 consumeShareAccess 在子树校验之前）。
    await this.shareService.assertFolderInSharePublic(link, folderId);
    await this.shareService.consumeShareAccess(link);
    return this.shareService.listFolderContentsForShare(link, folderId, {
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  /**
   * 返回从分享根文件夹到当前 folderId 的路径（面包屑）。
   * 同样支持严格模式密码校验。
   */
  @Get('s/:token/folder/:folderId/breadcrumb')
  async getFolderBreadcrumb(
    @Param('token') token: string,
    @Param('folderId') folderId: string,
    @Req() req: Request,
  ) {
    await this.assertShareRateLimit(token, req);
    const link = await this.shareService.getShareLinkByToken(token);
    await this.shareService.assertShareUsablePublic(link);
    const accessJwt = this.getAccessJwt(req);
    if (link.password) {
      if (!accessJwt) {
        return { requiresPassword: true };
      }
      const ok = await this.shareService.verifyAccessJwtForLink(link, accessJwt);
      if (!ok) return { requiresPassword: true };
    }
    return { breadcrumb: await this.shareService.getFolderBreadcrumbForShare(link, folderId) };
  }
}
