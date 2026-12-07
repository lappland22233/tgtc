import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { File } from '../common/entities/file.entity';
import { StorageRouterService } from '../storage/storage-router.service';
import { isRemoteStorageBackend } from '../storage/storage.types';

/**
 * A-04：远端存储对象回收（非 Telegram 后端对象 + GDrive 缓存副本）。
 * 上传覆盖回滚与回收站永久删除共用同一份「共享引用检查 + 删对象」实现，
 * 只依赖文件仓库与存储路由，故可独立于 FileService 装配。
 */
@Injectable()
export class FileObjectCleanupService {
  private readonly logger = new Logger(FileObjectCleanupService.name);

  constructor(
    @InjectRepository(File)
    private fileRepository: Repository<File>,
    // 可选依赖：未装配存储模块时不做远端对象回收（与原 FileService 同口径）。
    // 联合类型必须显式 @Inject，否则 Nest 解析为 Object 并静默降级 null。
    @Optional() @Inject(StorageRouterService)
    private readonly storageRouter: StorageRouterService | null = null,
  ) {}

  /**
   * 非 TG 远端对象的共享安全清理（覆盖提交后 / 永久删除后调用）。
   *
   * 红线：仅当无其他 File 行引用同一 (storageAccountId, storageObjectRef) 时才删除
   * （引用复制可能共享远端对象）；best-effort，失败只告警绝不影响主流程结论。
   * TG 对象维持不删现状（telegramFileId 可能被多条记录共享）。
   * 公开给 FileUploadProcessor：异步覆盖提交后清理旧对象复用同一共享检查口径。
   */
  async cleanupNonTelegramObject(ref: {
    storageBackend?: string | null;
    storageAccountId?: string | null;
    storageObjectRef?: string | null;
  }): Promise<void> {
    if (!this.storageRouter || !isRemoteStorageBackend(ref.storageBackend)) return;
    const accountId = (ref.storageAccountId || '').trim();
    const objectRef = (ref.storageObjectRef || '').trim();
    if (!accountId || !objectRef) return;
    try {
      const shared = await this.fileRepository.count({
        where: { storageAccountId: accountId, storageObjectRef: objectRef },
      });
      if (shared > 0) {
        this.logger.debug(`远端对象仍被 ${shared} 条记录引用，跳过删除（backend=${ref.storageBackend}）`);
        return;
      }
      await this.storageRouter.deleteRemoteObject(ref.storageBackend, accountId, objectRef);
    } catch (error) {
      this.logger.warn(
        `远端对象清理失败（不影响主流程，对象残留）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }


  /**
   * Google 缓存副本清理：删除文件时若含有 GDrive 缓存副本，通过 StorageRouter 删除远端对象以释放 Google 盘容量。
   */
  async cleanupGDriveCacheObject(ref: {
    gdriveCacheAccountId?: string | null;
    gdriveCacheObjectRef?: string | null;
  }): Promise<void> {
    if (!this.storageRouter) return;
    const accountId = (ref.gdriveCacheAccountId || '').trim();
    const objectRef = (ref.gdriveCacheObjectRef || '').trim();
    if (!accountId || !objectRef) return;
    try {
      const shared = await this.fileRepository.count({
        where: { gdriveCacheAccountId: accountId, gdriveCacheObjectRef: objectRef },
      });
      if (shared > 0) {
        this.logger.debug(`Google 缓存对象仍被 ${shared} 条记录引用，跳过删除`);
        return;
      }
      await this.storageRouter.deleteRemoteObject('gdrive', accountId, objectRef);
    } catch (error) {
      this.logger.warn(
        `Google 缓存对象清理失败（不影响主流程，对象残留）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

}
