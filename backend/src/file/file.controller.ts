import { Request, Response } from 'express';
import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  UploadedFiles,
  Req,
  Res,
  BadRequestException,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { JwtOrApiKeyAuthGuard } from '../api-key/jwt-or-api-key.guard';
import { hasAdminPrivileges } from '../common/auth-context';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import * as path from 'path';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import { pipeline } from 'stream';
import { promisify } from 'util';
import { FileService } from './file.service';
import { DOWNLOAD_ERROR_CODES, DownloadResourceException } from './download-resource-coordinator.service';
import { ThumbnailCryptoService } from './thumbnail-crypto.service';
import { StrictUploadModeGuard } from './strict-upload-mode.guard';
import { UploadDiskBudgetService } from './upload-disk-budget.service';
import { BatchMarkdownDto, UpdateAccessTypeDto, UpdateAccessCountDto, SetPasswordDto, UpdateExpiresDto } from './file.dto';
import { FolderService } from '../folder/folder.service';
import { MoveFileDto, RenameFileDto, CopyFileDto } from '../folder/folder.dto';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { User, UserRole } from '../common/entities/user.entity';
import { FileAccessType } from '../common/entities/file.entity';
import { getClientIp } from '../common/utils/client-ip';
// M1：同源校验抽出为共用工具（全局 CsrfGuard 复用）；此处保持原导出路径以兼容既有引用与测试。
export { assertSameOriginWrite } from '../common/utils/same-origin';
import { assertSameOriginWrite } from '../common/utils/same-origin';
import { sanitizePreviewContentType } from '../common/utils/preview-content-type';
import { buildContentDisposition } from '../common/utils/content-disposition';
import { RateLimitService } from '../common/services/rate-limit.service';
import { ConfigCacheService } from '../common/services/config-cache.service';
import { StreamResponderService } from '../common/services/stream-responder.service';
import { TagService } from '../tag/tag.service';
import { MediaTicketService } from '../common/services/media-ticket.service';
import { DownloadTaskService } from './download-task.service';
import { FileCacheService } from './file-cache.service';
import { UploadJobService } from './upload-job.service';
import { FileQueryService } from './file-query.service';
import { FileTagService } from './file-tag.service';
import { FileRecycleService } from './file-recycle.service';
import { FileAccessControlService } from './file-access-control.service';
import { FileUploadConfigService } from './file-upload-config.service';
import { CreateDownloadTaskDto } from './dto/create-download-task.dto';
import { CreateDownloadTaskBatchDto } from './dto/create-download-task-batch.dto';
import { PublicMediaAdmissionService, PUBLIC_MEDIA_SMALL_FILE_THRESHOLD_BYTES } from '../common/services/public-media-admission.service';
import { UploadConcurrencyService } from './upload-concurrency.service';

// Multer 层硬上限（600MB，仅防止极端 DoS；精确的动态限制由 FileService.upload() 业务层负责）
const multerFileSize = 600 * 1024 * 1024; // 600MB

// G2-16：上传端点合理超时（接收阶段）。大文件上传本身耗时较长，设 30 分钟上限，
// 避免恶意/异常慢连接长期占用 worker 与连接资源。
const UPLOAD_REQUEST_TIMEOUT_MS = 30 * 60 * 1000;

// G2-17/G5-14：匿名媒体 /files/media/:id 的限流与并发上限。
// 保守方案：IP 维度限流（复用 RateLimitService）+ 并发连接计数，防刷带宽。
// 计数状态由 PublicMediaAdmissionService / UploadConcurrencyService 持有（A-13）。
const MEDIA_RATE_LIMIT_PER_SEC = 30;              // 同 IP 每秒最多 30 次媒体请求
const MEDIA_RATE_BAN_MS = 60 * 1000;              // 超限封禁 1 分钟

// G2-07 修复：Multer 默认 memoryStorage 会把大文件整体驻留内存，多文件并发可 OOM。
// 改为 diskStorage 落盘到临时目录（与分片上传的 incoming 目录同体系），
// 由 FileService 在成功移入业务目录/失败时统一清理（cleanupTempFile / rename）。
const multerUploadDir = path.resolve(process.cwd(), 'tmp', 'uploads', 'incoming');

const multerDiskStorage = diskStorage({
  destination: (_req, _file, callback) => {
    fs.mkdirSync(multerUploadDir, { recursive: true });
    callback(null, multerUploadDir);
  },
  filename: (_req, _file, callback) => callback(null, `${randomUUID()}.part`),
});

@Controller('files')
export class FileController {
  private readonly logger = new Logger(FileController.name);

  constructor(
    private fileService: FileService,
    private cryptoService: ThumbnailCryptoService,
    private rateLimitService: RateLimitService,
    private configCacheService: ConfigCacheService,
    private streamResponder: StreamResponderService,
    private tagService: TagService,
    private folderService: FolderService,
    private mediaTicketService: MediaTicketService,
    private uploadDiskBudget: UploadDiskBudgetService,
    private downloadTasks: DownloadTaskService,
    private fileCacheService: FileCacheService,
    private readonly publicMediaAdmission: PublicMediaAdmissionService,
    private readonly uploadJobService: UploadJobService,
    private readonly uploadConcurrency: UploadConcurrencyService,
    private readonly fileQuery: FileQueryService,
    private readonly fileTags: FileTagService,
    private readonly recycle: FileRecycleService,
    private readonly accessControl: FileAccessControlService,
    private readonly uploadConfig: FileUploadConfigService,
  ) {}

  @Post('upload')
  @UseGuards(JwtOrApiKeyAuthGuard, StrictUploadModeGuard)
  @UseInterceptors(FileInterceptor('file', { storage: multerDiskStorage, limits: { fileSize: multerFileSize } }))
  async upload(
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: User,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body('tagIds') tagIdsRaw?: any,
  ) {
    // G2-16：大文件接收阶段设置合理超时 + 每用户并发上传数限制
    applyUploadTimeout(req, res);
    const release = this.uploadConcurrency.acquire(user.id);
    try {
      if (!file) {
        throw new BadRequestException('请选择要上传的文件');
      }
      const tagIds = parseTagIdsBody(tagIdsRaw);
      if (tagIds?.length) await this.tagService.assertOwner(user.id, tagIds);
      return await this.fileService.upload(file, user, tagIds);
    } finally {
      release();
    }
  }

  @Post('upload-multiple')
  @UseGuards(JwtOrApiKeyAuthGuard, StrictUploadModeGuard)
  @UseInterceptors(FilesInterceptor('files', 10, { storage: multerDiskStorage, limits: { fileSize: multerFileSize } }))
  async uploadMultiple(
    @UploadedFiles() files: Express.Multer.File[],
    @CurrentUser() user: User,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body('tagIds') tagIdsRaw?: any,
  ) {
    // G2-16：大文件接收阶段设置合理超时 + 每用户并发上传数限制
    applyUploadTimeout(req, res);
    const release = this.uploadConcurrency.acquire(user.id);
    try {
      if (!files || files.length === 0) {
        throw new BadRequestException('请选择要上传的文件');
      }
      const tagIds = parseTagIdsBody(tagIdsRaw);
      if (tagIds?.length) await this.tagService.assertOwner(user.id, tagIds);
      return await this.fileService.uploadMultiple(files, user, tagIds);
    } finally {
      release();
    }
  }

  /**
   * 异步上传（推荐用于大文件，防止 Cloudflare 代理超时）
   * 文件接收后立即返回 jobId，后台处理 Telegram 上传。
   * 前端通过 GET /api/files/upload-status/:jobId 轮询结果。
   */
  @Post('upload-async')
  @UseGuards(JwtOrApiKeyAuthGuard, StrictUploadModeGuard)
  @UseInterceptors(FileInterceptor('file', { storage: multerDiskStorage, limits: { fileSize: multerFileSize } }))
  async uploadAsync(
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: User,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body('tagIds') tagIdsRaw?: any,
    @Body('folderId') folderId?: string,
    @Body('overwriteFileId') overwriteFileId?: string,
  ) {
    // G2-16：接收阶段设置合理超时 + 每用户并发上传数限制
    applyUploadTimeout(req, res);
    const release = this.uploadConcurrency.acquire(user.id);
    try {
      if (!file) {
        throw new BadRequestException('请选择要上传的文件');
      }
      const tagIds = parseTagIdsBody(tagIdsRaw);
      if (tagIds?.length) await this.tagService.assertOwner(user.id, tagIds);
      // overwriteFileId 仅接受 UUID v4 格式，其余非法值直接拒绝（避免透传垃圾值）
      const normalizedOverwriteFileId = normalizeOptionalUuid(overwriteFileId);
      return await this.fileService.uploadAsync(file, user, tagIds, req, folderId || null, normalizedOverwriteFileId);
    } finally {
      release();
    }
  }

  /**
   * 异步批量上传
   */
  @Post('upload-multiple-async')
  @UseGuards(JwtOrApiKeyAuthGuard, StrictUploadModeGuard)
  @UseInterceptors(FilesInterceptor('files', 10, { storage: multerDiskStorage, limits: { fileSize: multerFileSize } }))
  async uploadMultipleAsync(
    @UploadedFiles() files: Express.Multer.File[],
    @CurrentUser() user: User,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body('tagIds') tagIdsRaw?: any,
  ) {
    // G2-16：接收阶段设置合理超时 + 每用户并发上传数限制
    applyUploadTimeout(req, res);
    const release = this.uploadConcurrency.acquire(user.id);
    try {
      if (!files || files.length === 0) {
        throw new BadRequestException('请选择要上传的文件');
      }
      const tagIds = parseTagIdsBody(tagIdsRaw);
      if (tagIds?.length) await this.tagService.assertOwner(user.id, tagIds);
      return await this.fileService.uploadMultipleAsync(files, user, tagIds, req);
    } finally {
      release();
    }
  }

  /**
   * 查询异步上传任务状态
   */
  @Get('upload-status/:jobId')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async getUploadStatus(@Param('jobId') jobId: string, @CurrentUser() user: User) {
    const job = this.uploadJobService.getJob(jobId);
    if (!job) {
      throw new BadRequestException('任务不存在或已过期');
    }
    // 仅允许任务创建者查询（API Key 请求一律 owner-only）
    if (job.userId !== user.id && !hasAdminPrivileges(user)) {
      throw new BadRequestException('无权访问此任务');
    }
    // 只返回必要字段
    const { userId: _, ...jobInfo } = job;
    return jobInfo;
  }

  @Get('upload-config')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async getUploadConfig() {
    const maxFileSize = await this.uploadConfig.getMaxFileSize();
    const typeConfig = await this.fileService.getFileTypeConfig();
    return {
      maxFileSize,
      ...typeConfig,
      // 前端据此把文件队列及单文件分片并发压为 1，并统一走 chunk API。
      strictSerialUpload: this.uploadDiskBudget.isStrictMode(),
    };
  }

  @Get()
  @UseGuards(JwtOrApiKeyAuthGuard)
  async findAll(
    @Query('page') page = 1,
    @Query('limit') limit = 20,
    @CurrentUser() user: User,
    @Query('userId') userId?: string,
    @Query('keyword') keyword?: string,
    @Query('includeDeleted') includeDeleted?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
    @Query('cursor') cursor?: string,
    @Query('tagIds') tagIdsRaw?: string,
    @Query('folderId') folderId?: string,
    @Req() req?: Request,
  ) {
    // 关键词长度限制：最大 100 字符，防止极端搜索词滥用
    if (keyword && keyword.length > 100) {
      throw new BadRequestException('搜索关键词不能超过 100 个字符');
    }
    // 搜索频率限流：IP 维度（使用安全配置中的阈值，不存在时默认 30 次/分钟）
    if (keyword) {
      const clientIp = getClientIp(req!);
      const searchRateLimit = Number(await this.configCacheService.get('sec_search_rate_limit', '30')) || 30;
      const rateResult = await this.rateLimitService.checkAndIncrement(
        `search:${clientIp}`,
        'file_search',
        searchRateLimit,
        1 * 60 * 1000,
        60 * 1000,
      );
      if (!rateResult.allowed) {
        throw new HttpException('搜索过于频繁，请稍后再试', HttpStatus.TOO_MANY_REQUESTS);
      }
    }
    const shouldIncludeDeleted = includeDeleted === 'true';
    const tagIds = tagIdsRaw ? tagIdsRaw.split(',').filter(Boolean) : undefined;

    // 校验标签所有权
    if (tagIds?.length) {
      await this.tagService.assertOwner(user.id, tagIds);
    }

    // Non-admin users（含 API Key 请求）can only see their own files
    if (!hasAdminPrivileges(user)) {
      return this.fileQuery.findAll(Number(page), Number(limit), user.id, keyword, shouldIncludeDeleted, sortBy, sortOrder, cursor, tagIds, folderId);
    }
    // Admin: only show all files when userId filter is explicitly provided;
    // default to own files for the "我的文件" page
    return this.fileQuery.findAll(Number(page), Number(limit), userId || user.id, keyword, shouldIncludeDeleted, sortBy, sortOrder, cursor, tagIds, folderId);
  }

  /**
   * 获取缩略图加密公钥（每次服务重启自动生成新密钥对）
   */
  @Get('public-key')
  getPublicKey() {
    return { publicKey: this.cryptoService.getPublicKey() };
  }

  /**
   * 公开媒体直链：直接返回图片、音频或视频本体，供图床、Markdown 和媒体标签引用。
   * 仅允许无密码、无次数/时效限制的公开媒体文件。
   */
  @Get('media/:id')
  async getPublicMedia(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    // R8：槽位释放改为幂等 + 异常路径兜底。限流检查为异步 await，
    // 期间客户端可能已断开（close 事件先于监听器注册触发），
    // 此时若照常占槽将永久泄漏该 IP 的并发额度。
    let releaseMediaSlot = () => {};
    let releaseGlobalMediaSlot = () => {};
    let releaseUnifiedStreamLease = () => {};
    try {
      // 客户端在申请任何槽位前已断开：直接退出，避免申请后 close 永不触发。
      if (res.destroyed) return;
      // 所有流式出口共享三层硬上限；公开媒体小文件按原设计豁免匿名每 IP 桶。
      const streamLease = this.fileService.acquireDownloadStreamLease({
        ip: getClientIp(req),
        enforcePerIp: false,
        kind: 'media',
      });
      releaseUnifiedStreamLease = () => streamLease.release();
      res.once('close', releaseUnifiedStreamLease);
      // 独立全局上限覆盖小媒体豁免 per-IP 槽后的慢连接与多 IP 并发。
      const globalAdmission = this.publicMediaAdmission.acquire();
      let globalReleased = false;
      releaseGlobalMediaSlot = () => {
        if (globalReleased) return;
        globalReleased = true;
        globalAdmission.release();
      };
      res.once('close', releaseGlobalMediaSlot);
      const clientIp = getClientIp(req);
      // G2-17/G5-14：匿名媒体端点限流 —— 同 IP 速率限制 + 并发连接数上限（防刷带宽/击穿）
      const rateResult = await this.rateLimitService.checkAndIncrement(
        `media:${clientIp}`,
        'media',
        MEDIA_RATE_LIMIT_PER_SEC,
        MEDIA_RATE_BAN_MS,
        1000,
      );
      if (!rateResult.allowed) {
        throw new HttpException('媒体访问过于频繁，请稍后再试', HttpStatus.TOO_MANY_REQUESTS);
      }
      // 权限检查先于 size-aware 豁免：私有、危险 MIME 或受约束资源仍走原授权拒绝路径，
      // 且 metadata 预检不启动上游流、不写媒体访问日志。
      const mediaMetadata = await this.fileService.getPublicMediaMetadata(id);
      if (res.destroyed) {
        return;
      }
      // 小于 20MB 的媒体免 per-IP 连接槽；大文件占槽，release 幂等。
      const ipSlot = this.publicMediaAdmission.acquireIpSlot(clientIp, mediaMetadata.size);
      releaseMediaSlot = () => ipSlot.release();
      // 流响应结束/客户端断开时释放并发槽位。close 监听同时兜底释放全局 admission。
      if (mediaMetadata.size >= PUBLIC_MEDIA_SMALL_FILE_THRESHOLD_BYTES) res.on('close', releaseMediaSlot);
      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const rangeResult = await this.fileService.getPublicMediaStreamWithRange(id, rangeHeader, clientIp, typeof req.headers['if-range'] === 'string' ? req.headers['if-range'] : undefined);
        if (rangeResult) {
          await this.streamResponder.send({
            res,
            status: 206,
            range: rangeResult,
            headers: {
              'Content-Type': rangeResult.contentType,
              'Content-Disposition': buildContentDisposition('inline', rangeResult.filename),
              'Content-Length': rangeResult.size.toString(),
              ETag: rangeResult.etag || '"0"',
              'Accept-Ranges': 'bytes',
              // C-01/H-03 修复：公开媒体是权限可变资源（可删除/转私有/加约束），
              // 不保留长 TTL 公开缓存；并强制 nosniff + no-referrer + 限制性 CSP 纵深防御。
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
              'Referrer-Policy': 'no-referrer',
              'Content-Security-Policy': "default-src 'none'; sandbox",
            },
            stream: rangeResult.stream,
            accessLogId: rangeResult.accessLogId,
            updateAccessLog: (id, bytes) => this.fileService.updateAccessLogResponseSize(id, bytes),
          });
          return;
        }
      }

      const result = await this.fileService.getPublicMediaStream(id, clientIp);
      await this.streamResponder.send({
        res,
        headers: {
          'Content-Type': result.contentType,
          'Content-Disposition': buildContentDisposition('inline', result.filename),
          'Content-Length': result.size.toString(),
          ETag: result.etag,
          'Accept-Ranges': 'bytes',
          // C-01/H-03 修复：同 206 分支，禁止长 TTL 缓存与凭据外泄。
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        },
        stream: result.stream,
        accessLogId: result.accessLogId,
        updateAccessLog: (id, bytes) => this.fileService.updateAccessLogResponseSize(id, bytes),
      });
    } catch (error) {
      this.streamResponder.handleError(res, error, '媒体文件访问失败', req);
    } finally {
      // R8：正常完成、提前 return、异常与 close 路径都必须幂等归还全部槽位/活跃流租约。
      releaseMediaSlot();
      releaseGlobalMediaSlot();
      releaseUnifiedStreamLease();
    }
  }

  /** 签发仅供 URL 媒体预览使用的短期票据，绝不将登录 JWT 写入 URL。 */
  @Post(':id/media-ticket')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async issueMediaTicket(@Param('id') id: string, @CurrentUser() user: User) {
    const file = await this.fileService.findOne(id, user);
    return {
      ticket: this.mediaTicketService.issue({
        fileId: file.id,
        uploadVersion: file.uploadVersion,
        subject: user.id,
        scope: 'user',
        purpose: 'preview',
      }),
      expiresIn: 300,
    };
  }

  /** 匿名媒体取流端点：票据和文件版本/当前权限均须通过校验。 */
  @Get('media-ticket')
  async previewWithMediaTicket(@Query('ticket') ticket: string, @Req() req: Request, @Res() res: Response) {
    try {
      const payload = this.mediaTicketService.verify(ticket);
      if (payload.scope !== 'user' || payload.purpose !== 'preview') {
        throw new BadRequestException('媒体票据用途不匹配');
      }
      await this.fileService.assertMediaTicketUserReadable(payload.fileId, payload.uploadVersion, payload.subject);
      const ticketUser = { id: payload.subject, role: UserRole.USER } as User;
      const rangeHeader = req.headers.range;
      const rangeResult = rangeHeader
        ? await this.fileService.getPreviewStreamWithRange(payload.fileId, ticketUser, rangeHeader, getClientIp(req), typeof req.headers['if-range'] === 'string' ? req.headers['if-range'] : undefined, payload.uploadVersion)
        : null;
      const result = rangeResult || await this.fileService.getPreviewStream(payload.fileId, ticketUser, getClientIp(req), payload.uploadVersion);
      const isRange = !!rangeResult;
      await this.streamResponder.send({
        res,
        status: isRange ? 206 : undefined,
        range: isRange ? rangeResult! : undefined,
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
   * inline 预览端点：流式返回文件内容供页内预览。
   * - 预览不消耗访问次数（不递增 currentAccessCount），access log action 为 'preview'
   * - 不套用下载限流
   * - 支持 Range：本地缓存命中返回 206，未命中回退 200 全量
   * - 防 XSS：html/svg+xml/xml 类型强制降级为 text/plain（配合 nosniff）
   */
  @Get(':id/preview')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async preview(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    try {
      const clientIp = getClientIp(req);

      // Range 请求支持（仅缓存命中时可用）
      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const rangeResult = await this.fileService.getPreviewStreamWithRange(
          id,
          user,
          rangeHeader,
          clientIp,
          typeof req.headers['if-range'] === 'string' ? req.headers['if-range'] : undefined,
        );
        if (rangeResult) {
          await this.streamResponder.send({
            res,
            status: 206,
            range: rangeResult,
            headers: {
              'Content-Type': sanitizePreviewContentType(rangeResult.contentType),
              'Content-Disposition': buildContentDisposition('inline', rangeResult.filename),
              'Content-Length': rangeResult.size.toString(),
              ETag: rangeResult.etag || '"0"',
              'Accept-Ranges': 'bytes',
              'Cache-Control': 'private, no-cache',
              'X-Content-Type-Options': 'nosniff',
              'Referrer-Policy': 'no-referrer',
            },
            stream: rangeResult.stream,
            accessLogId: rangeResult.accessLogId,
            updateAccessLog: (id, bytes) => this.fileService.updateAccessLogResponseSize(id, bytes),
          });
          return;
        }
        }

      const result = await this.fileService.getPreviewStream(id, user, clientIp);

      await this.streamResponder.send({
        res,
        headers: {
          'Content-Type': sanitizePreviewContentType(result.contentType),
          'Content-Disposition': buildContentDisposition('inline', result.filename),
          'Content-Length': result.size.toString(),
          ETag: result.etag,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'private, no-cache',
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

  @Get(':id')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async findOne(@Param('id') id: string, @CurrentUser() user: User) {
    return this.fileService.findOne(id, user);
  }

  /**
   * 缩略图预览端点
   * - 需要登录认证 + 加密时间戳（?t=）
   * - 时间戳需用公钥 RSA-OAEP 加密，误差 ±10 秒内有效
   * - 只能访问自己上传的文件（管理员除外）
   * - 不受私有/加密/次数/过期限制
   */
  @Get(':id/thumbnail')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async thumbnail(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    try {
      // G4-10：移除可自铸/重放的 RSA 时间戳令牌层。
      // 该端点已由 JwtAuthGuard + getThumbnailStream(id, user) 完成鉴权与文件级授权，
      // 公钥加密时间戳不绑定 fileId/userId，人人可自铸，属冗余层；直接移除校验。
      // 前端旧逻辑仍会携带 ?t=，服务端忽略该参数（向后兼容）。
      const result = await this.fileService.getThumbnailStream(id, user);

      res.set({
        'Content-Type': result.contentType,
        'Cache-Control': 'private, no-cache',
      });

      const pipe = promisify(pipeline);
      result.stream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      await pipe(result.stream, res);
    } catch (error) {
      // A-13：必须走统一脱敏出口。手写 catch 会把 5xx 的 error.message 直接回显，
      // 绕过 StreamResponderService 的「5xx 一律用安全通用文案 + requestId」规则。
      this.streamResponder.handleError(res, error, '预览失败', req);
    }
  }

  /**
   * 高清视频封面端点（与缩略图同一套加密时间戳 Token 机制）。
   * - 需要登录认证 + 加密时间戳（?t=）
   * - 只从本地正式缓存生成高清封面，不因封面请求触发整视频回源
   * - 高清封面不可用时回退标准封面；完全不可用返回 404
   */
  @Get(':id/thumbnail-hd')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async thumbnailHd(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    try {
      // G4-10：同 thumbnail，移除可自铸/重放的 RSA 时间戳令牌层，依赖 JWT 鉴权。
      const result = await this.fileService.getHdThumbnailStream(id, user);

      res.set({
        'Content-Type': result.contentType,
        'Cache-Control': 'private, no-cache',
      });

      const pipe = promisify(pipeline);
      result.stream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      await pipe(result.stream, res);
    } catch (error) {
      // A-13：必须走统一脱敏出口。手写 catch 会把 5xx 的 error.message 直接回显，
      // 绕过 StreamResponderService 的「5xx 一律用安全通用文案 + requestId」规则。
      this.streamResponder.handleError(res, error, '预览失败', req);
    }
  }

  /**
   * 查询文件缓存状态端点（登录态）。
   * 供前端在视频预览前判断冷资源单连接策略。
   */
  @Get(':id/cache-status')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async cacheStatus(@Param('id') id: string, @CurrentUser() user: User) {
    return this.fileService.getCacheStatus(id, user);
  }

  /**
   * 创建下载任务（两阶段下载的第一阶段）。
   *
   * 返回能否立即开始下载，或"排队原因 + 近似队列位置 + 建议重试间隔"。
   * 任务本身不持有流：前端拿到 streamable 后仍触发浏览器原生下载（同源 cookie 鉴权），
   * 从而在不引入第二套取流路径的前提下把服务器负载与排队状态暴露给用户。
   */
  @Post('download-tasks/batch')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async createDownloadTaskBatch(
    @CurrentUser() user: User,
    @Req() req: Request,
    @Body() dto: CreateDownloadTaskBatchDto,
  ) {
    await this.assertDownloadRateLimit(user, getClientIp(req));
    const nocache = hasAdminPrivileges(user) && Boolean(dto?.nocache);
    const items: Array<{
      fileId: string;
      fileName?: string;
      size?: number;
      taskId?: string;
      status: string;
      errorCode?: string;
      message?: string;
    }> = [];
    const inputs: Array<Parameters<DownloadTaskService['create']>[0]> = [];

    for (const fileId of dto.fileIds) {
      try {
        const file = await this.fileService.findOne(fileId, user);
        if (file.status && file.status !== 'ready') {
          throw new BadRequestException('文件尚未就绪，暂时无法下载');
        }
        const expectedSize = Number(file.size);
        if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
          throw new BadRequestException('文件大小无效，暂时无法创建下载任务');
        }
        inputs.push({
          ownerKey: `user:${user.id}`,
          fileId: file.id,
          contentVersion: file.uploadVersion,
          expectedSize,
          downloadUrl: `/api/files/${file.id}/download${nocache ? '?nocache=1' : ''}`,
          countsTowardCache: !nocache && !this.fileCacheService.isNoCacheMode(),
        });
        items.push({
          fileId: file.id,
          fileName: file.originalName,
          size: expectedSize,
          status: 'pending',
        });
      } catch (error) {
        items.push({
          fileId,
          status: 'error',
          errorCode: (error as { errorCode?: string }).errorCode ?? 'DOWNLOAD_FILE_UNAVAILABLE',
          message: (error as Error).message || '文件不可下载',
        });
      }
    }

    if (inputs.length === 0) return { batchId: null, items };

    const rateLimit = Number(await this.configCacheService.get('sec_download_rate_limit', '10')) || 10;
    const rateWindowSec = Number(await this.configCacheService.get('sec_download_rate_window', '60')) || 60;
    const estimatedWaitMs = Math.max(0, Math.ceil(inputs.length / Math.max(1, rateLimit)) - 1) * rateWindowSec * 1000;
    const batchExpiresAt = Date.now() + Math.min(
      2 * 60 * 60 * 1000,
      Math.max(this.fileCacheService.downloadTaskRetentionMs, estimatedWaitMs + 5 * 60 * 1000),
    );
    const batch = this.downloadTasks.createDeferredBatch(inputs, batchExpiresAt);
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

  @Post(':id/download-tasks')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async createDownloadTask(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Req() req: Request,
    @Body() dto: CreateDownloadTaskDto,
  ) {
    const file = await this.fileService.findOne(id, user);
    const expectedSize = Number(file.size);
    if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
      throw new BadRequestException('文件大小无效，暂时无法创建下载任务');
    }
    await this.assertDownloadRateLimit(user, getClientIp(req));
    const nocache = Boolean(dto?.nocache);
    return this.downloadTasks.create({
      ownerKey: `user:${user.id}`,
      fileId: file.id,
      contentVersion: file.uploadVersion,
      expectedSize,
      downloadUrl: `/api/files/${file.id}/download${nocache ? '?nocache=1' : ''}`,
      countsTowardCache: !nocache && !this.fileCacheService.isNoCacheMode(),
    });
  }

  private async assertDownloadRateLimit(user: User, clientIp: string): Promise<void> {
    const downloadRateLimit = Number(await this.configCacheService.get('sec_download_rate_limit', '10')) || 10;
    const downloadRateWindow = Number(await this.configCacheService.get('sec_download_rate_window', '60')) || 60;
    const downloadRateBan = Number(await this.configCacheService.get('sec_download_rate_ban', '1')) || 1;
    const rateLimitResult = await this.rateLimitService.checkAndIncrement(
      `download:${user.id}:${clientIp}`,
      'download',
      downloadRateLimit,
      downloadRateBan * 60 * 1000,
      downloadRateWindow * 1000,
    );
    if (!rateLimitResult.allowed) {
      const waitMinutes = rateLimitResult.waitMinutes || downloadRateBan;
      const retryAfterMs = Math.max(1, waitMinutes) * 60 * 1000;
      this.logger.warn(
        `下载入口限流: user=${user.id} ip=${clientIp} `
        + `limit=${downloadRateLimit}/${downloadRateWindow}s wait=${waitMinutes}min`,
      );
      throw new DownloadResourceException({
        status: HttpStatus.TOO_MANY_REQUESTS,
        errorCode: DOWNLOAD_ERROR_CODES.RATE_LIMITED,
        message: `下载过于频繁，请在 ${waitMinutes} 分钟后重试`,
        scope: 'system',
        retryAfterMs,
      });
    }
  }

  @Get(':id/download')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async download(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const clientIp = getClientIp(req);
    let releaseStreamLease = () => {};
    try {
      // 先取得活跃流租约，再消费票据/限流：容量拒绝不能烧掉一次性 taskTicket。
      const streamLease = this.fileCacheService.acquireStreamLease({
        ownerKey: `user:${user.id}`,
        ip: clientIp,
        kind: 'cached',
      });
      releaseStreamLease = () => streamLease.release();
      if (res.destroyed) {
        releaseStreamLease();
        return;
      }
      res.once('close', releaseStreamLease);

      // 请求级无缓存：仅管理员可通过 ?nocache=1|true 强制实时回源直通，普通用户/API Key 传参忽略
      const isAdmin = hasAdminPrivileges(user);
      const noCacheRequested = isAdmin && (req.query.nocache === '1' || req.query.nocache === 'true');

      // 两阶段下载第二阶段：有效票据表示本次请求已在任务创建/激活时计费，
      // 直接采用其预约（如有）；无票据、无效或重放仍按原入口限流。
      const taskTicket = typeof req.query.taskTicket === 'string' ? req.query.taskTicket : undefined;
      const ticketAccepted = taskTicket
        ? this.downloadTasks.consumeTicket(taskTicket, `user:${user.id}`, id)
        : false;
      if (!ticketAccepted) {
        await this.assertDownloadRateLimit(user, clientIp);
      }

      // Range 请求支持（仅缓存命中时可用）
      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const rangeResult = await this.fileService.getFileContentStreamWithRange(
          id, user, rangeHeader,
          { noCache: noCacheRequested ? true : undefined, ip: clientIp, ifRange: typeof req.headers['if-range'] === 'string' ? req.headers['if-range'] : undefined as string | undefined },
        );
        if (rangeResult) {
          if (rangeResult.streamKind) streamLease.reclassify(rangeResult.streamKind);
          await this.streamResponder.send({
            res,
            status: 206,
            range: rangeResult,
            headers: {
              'Content-Type': rangeResult.contentType,
              'Content-Disposition': buildContentDisposition('attachment', rangeResult.filename),
              'Content-Length': rangeResult.size.toString(),
              ETag: rangeResult.etag || '"0"',
              'Accept-Ranges': 'bytes',
              'Cache-Control': 'private, no-cache',
              'X-Content-Type-Options': 'nosniff',
              'Referrer-Policy': 'no-referrer',
            },
            stream: rangeResult.stream,
            accessLogId: rangeResult.accessLogId,
            updateAccessLog: (id, bytes) => this.fileService.updateAccessLogResponseSize(id, bytes),
          });
          return;
        }
        // Range 不支持（未缓存）→ 回退完整下载
      }

      const result = await this.fileService.getFileContentStream(
        id, user, clientIp,
        noCacheRequested ? { noCache: true } : undefined,
      );
      // 取流方式确定后更新活跃流监控分类（缓存命中 / follower / spool / direct）。
      if (result.streamKind) streamLease.reclassify(result.streamKind);

      await this.streamResponder.send({
        res,
        headers: {
          'Content-Type': result.contentType,
          'Content-Disposition': buildContentDisposition('attachment', result.filename),
          'Content-Length': result.size.toString(),
          'Cache-Control': 'private, no-cache',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          // 完整 200 与分段 206 使用同一版本标识，客户端续传语义一致
          ...(result.etag ? { ETag: result.etag, 'Accept-Ranges': 'bytes' } : {}),
        },
        stream: result.stream,
        accessLogId: result.accessLogId,
        updateAccessLog: (id, bytes) => this.fileService.updateAccessLogResponseSize(id, bytes),
      });
    } catch (error) {
      this.streamResponder.handleError(res, error, '下载失败', req);
    } finally {
      releaseStreamLease();
    }
  }

  @Put(':id/access-type')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async updateAccessType(
    @Param('id') id: string,
    @Body() data: UpdateAccessTypeDto,
    @CurrentUser() user: User,
  ) {
    await this.accessControl.updateAccessType(id, data.accessType as FileAccessType, user);
    return { message: '访问权限已更新' };
  }

  @Put(':id/access-count')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async updateAccessCount(
    @Param('id') id: string,
    @Body() data: UpdateAccessCountDto,
    @CurrentUser() user: User,
  ) {
    await this.fileService.updateAccessCount(id, data.maxAccessCount, user);
    return { message: '访问次数限制已更新' };
  }

  @Put(':id/password')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async setPassword(
    @Param('id') id: string,
    @Body() data: SetPasswordDto,
    @CurrentUser() user: User,
  ) {
    await this.accessControl.setPassword(id, data.password, user);
    return { message: '密码已设置' };
  }

  @Put(':id/expires')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async updateExpires(
    @Param('id') id: string,
    @Body() data: UpdateExpiresDto,
    @CurrentUser() user: User,
  ) {
    await this.accessControl.updateExpires(id, data.expiresIn, user);
    return { message: '有效期已更新' };
  }

  /**
   * 移动文件到指定文件夹（网盘功能）。
   * Body: { folderId: string | null }
   *   - folderId = null：移动到网盘根目录
   *   - folderId = <uuid>：移动到指定文件夹（必须是当前用户拥有的文件夹）
   */
  @Patch(':id/move')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async moveFile(
    @Param('id') id: string,
    @Body() dto: MoveFileDto,
    @CurrentUser() user: User,
  ) {
    const file = await this.folderService.moveFile(user.id, id, dto);
    return { id: file.id, folderId: file.folderId };
  }

  /**
   * 重命名文件显示名。
   * Body: { newOriginalName: string }
   */
  @Patch(':id/rename')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async renameFile(
    @Param('id') id: string,
    @Body() dto: RenameFileDto,
    @CurrentUser() user: User,
  ) {
    const file = await this.folderService.renameFile(user.id, id, dto);
    return { id: file.id, originalName: file.originalName };
  }

  /**
   * 复制文件（在目标文件夹生成独立副本）。
   * Body: { folderId: string | null }（null 表示复制到根目录）
   */
  @Post(':id/copy')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async copyFile(
    @Param('id') id: string,
    @Body() dto: CopyFileDto,
    @CurrentUser() user: User,
  ) {
    return this.folderService.copyFile(user.id, id, dto);
  }

  @Delete(':id')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async delete(@Param('id') id: string, @CurrentUser() user: User) {
    return this.recycle.delete(id, user);
  }

  @Post(':id/restore')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async restoreDelete(@Param('id') id: string, @CurrentUser() user: User) {
    await this.recycle.restoreDelete(id, user);
    return { message: '文件已恢复' };
  }

  /** 文件主强制永久删除自己的文件（跳过 7 天等待期） */
  @Post(':id/force-delete')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async forceDelete(@Param('id') id: string, @CurrentUser() user: User) {
    await this.recycle.forceDelete(id, user);
    return { message: '文件已永久删除' };
  }

  @Post('batch-markdown')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async batchToMarkdown(
    @Body() data: BatchMarkdownDto,
    @CurrentUser() user: User,
  ) {
    const markdown = await this.fileService.batchToMarkdown(data.ids, user);
    return { markdown };
  }

  /** 设置文件标签（全量替换） */
  @Put(':id/tags')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async setFileTags(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Body('tagIds') tagIds: string[],
  ) {
    if (!Array.isArray(tagIds)) {
      throw new BadRequestException('tagIds 必须是数组');
    }
    // 校验标签所有权
    if (tagIds.length > 0) {
      await this.tagService.assertOwner(user.id, tagIds);
    }
    await this.fileTags.setFileTags(id, user, tagIds);
    return { message: '标签已更新' };
  }

  /** 移除文件单个标签 */
  @Delete(':id/tags/:tagId')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async removeFileTag(
    @Param('id') id: string,
    @Param('tagId') tagId: string,
    @CurrentUser() user: User,
  ) {
    await this.fileTags.removeFileTag(id, user, tagId);
    return { message: '标签已移除' };
  }

  /**
   * 老分享链接入口 /files/public/:id —— Phase 2 重构为 302 重定向到 /s/:id。
   *
   * Phase 2 之前此端点负责：
   *   1. 流式返回无约束公开文件
   *   2. 服务端渲染 HTML 密码页
   *   3. 302 跳转到短效 access token URL
   *
   * Phase 2 起，所有分享逻辑统一由 ShareLink + SPA 路由 /s/:token 处理。
   * 此端点改为「懒创建 + 重定向」：
   *   - 查找文件，校验存在 + 公开
   *   - 查找 ShareLink（token = file.id），不存在则自动创建（公开无密码）
   *   - 302 重定向到 /s/{id}
   *
   * 这确保迁移后新上传的公开文件也能通过老 URL /files/public/{id} 访问。
   */
  @Get('public/:id')
  async getPublicFile(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');

    // L1：该匿名 GET 会触发 ShareLink 懒创建（读请求产生写副作用）。
    // token 唯一约束保证同一文件最多一条兼容分享（并发创建由唯一索引兜底），
    // 此处再按 IP 限流，避免被用于批量枚举公开文件 ID 造成 share_links 表膨胀。
    const clientIp = getClientIp(req);
    const legacyRate = await this.rateLimitService.checkAndIncrement(
      `legacy-public:${clientIp}`,
      'legacy_public_share',
      60,            // 60 次
      60 * 1000,     // 锁定 1 分钟
      60 * 1000,     // 窗口 1 分钟
    );
    if (!legacyRate.allowed) {
      res.status(HttpStatus.TOO_MANY_REQUESTS).json({
        code: HttpStatus.TOO_MANY_REQUESTS,
        message: '访问过于频繁，请稍后再试',
        data: null,
      });
      return;
    }

    // 校验 + 懒创建 ShareLink 的逻辑已下沉到 FileService（Controller 不再直接访问 Repository）
    try {
      await this.fileService.ensureLegacyPublicShare(id);
    } catch (error) {
      // A-13：统一脱敏出口，避免 5xx 回显内部 error.message
      this.streamResponder.handleError(res, error, '文件不存在', req);
      return;
    }

    // 4. 重定向到 SPA 分享页
    res.redirect(302, `/s/${id}`);
  }

  // Generate share link
  @Get(':id/share')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async generateShareLink(
    @Param('id') id: string,
    @CurrentUser() user: User,
  ) {
    const link = await this.fileService.generateShareLink(id, user);
    return { link };
  }

  /**
   * 获取下载链接（三种模式，query 参数控制）：
   *
   * - POST /api/files/:id/download-link?mode=permanent
   *     将文件转换为公开文件并返回公开下载链接（匿名可访问，无时效/次数限制）
   * - POST /api/files/:id/download-link?mode=timed&durationHours=24
   *     返回限时公开下载链接，durationHours 为有效小时数（1-720，可选参数，
   *     缺省按未提供处理并报错——限时模式必须显式指定）
   * - POST /api/files/:id/download-link?mode=count_limited&maxAccessCount=10
   *     返回限次数下载链接，maxAccessCount 为最大访问次数（1-1000000）
   *
   * timed / count_limited 均创建独立 ShareLink（匿名访问 /s/:token），
   * 不改变文件本身的公开属性；过期或次数耗尽后链接自动失效。
   *
   * 安全（P1-10）：permanent 模式会改变文件访问属性（转公开），必须为写语义：
   * - 改用 POST：认证 Cookie 为 SameSite=Lax，跨站顶层表单 POST 不携带 Cookie；
   * - 附带同源校验（Origin/Referer host 与请求 host 比对），防御未来 Cookie 策略放宽。
   * 旧 GET 路由不再存在，无法再经顶层导航 CSRF 静默转公开。
   */
  @Post(':id/download-link')
  @UseGuards(JwtOrApiKeyAuthGuard)
  async getDownloadLink(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Req() req: Request,
    @Query('mode') mode?: string,
    @Query('durationHours') durationHours?: string,
    @Query('maxAccessCount') maxAccessCount?: string,
  ) {
    assertSameOriginWrite(req);
    const parsedDuration = parseOptionalPositiveInt(durationHours);
    const parsedMaxAccess = parseOptionalPositiveInt(maxAccessCount);
    return this.fileService.createDownloadLink(id, user, mode || '', parsedDuration, parsedMaxAccess);
  }
}

/** 可选正整数 query 参数解析：未提供返回 undefined；非法值抛 400 */
function parseOptionalPositiveInt(raw?: string): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new BadRequestException('参数必须是正整数');
  }
  return value;
}


/**
 * G2-16：为上传请求设置接收阶段的合理超时。
 * 相比原先的 req.setTimeout(0) 无限期挂起，这里设 30 分钟上限，
 * 慢连接不会长期占用 worker 与连接资源。
 */
function applyUploadTimeout(req: Request, res: Response): void {
  req.setTimeout(UPLOAD_REQUEST_TIMEOUT_MS);
  res.setTimeout(UPLOAD_REQUEST_TIMEOUT_MS);
}

/** 解析请求体中的 tagIds 字段，支持字符串和数组格式 */
function parseTagIdsBody(raw: unknown): string[] | undefined {
  if (!raw) return undefined;
  if (Array.isArray(raw)) return raw.filter(Boolean);
  if (typeof raw === 'string') return raw.split(',').filter(Boolean);
  return undefined;
}

/**
 * FormData 可选字段 overwriteFileId 归一化：缺省返回 undefined；
 * 非 UUID v4 格式直接 400（与分片 init 的 DTO 校验语义一致）。
 */
function normalizeOptionalUuid(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw)) {
    throw new BadRequestException('overwriteFileId 必须是合法的 UUID v4');
  }
  return raw;
}


