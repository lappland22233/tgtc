import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { File } from '../common/entities/file.entity';
import { User } from '../common/entities/user.entity';
import { AuditService } from '../common/services/audit.service';
import { hasAdminPrivileges } from '../common/auth-context';
import { databaseForUpdate, databaseQuery, databaseRawQuery, getDatabaseType } from '../database/database-types';

/**
 * A-04：文件标签关联从 FileService 拆出。只依赖文件仓库与审计，
 * 上传收尾与标签管理端点共用同一份写入实现（含双方言删除命中判定）。
 */
@Injectable()
export class FileTagService {
  constructor(
    @InjectRepository(File)
    private fileRepository: Repository<File>,
    private auditService: AuditService,
  ) {}

  /**
   * 设置文件标签（全量替换模式，事务内执行）
   */
  async setFileTags(fileId: string, user: User, tagIds: string[]): Promise<void> {
    const file = await this.fileRepository.findOne({ where: { id: fileId } });
    if (!file) {
      throw new NotFoundException('文件不存在');
    }

    // 权限校验：文件所有者或管理员（API Key 一律按普通用户处理）
    if (file.uploaderId !== user.id && !hasAdminPrivileges(user)) {
      throw new ForbiddenException('无权操作此文件');
    }

    const uniqueTagIds = [...new Set(tagIds)].sort();

    // 固定锁顺序：files → 排序后的 tags → file_tags，避免与父表级联删除形成环形等待。
    await this.fileRepository.manager.transaction(async (manager) => {
      const dbType = getDatabaseType();
      const lockedFiles = await databaseQuery<Array<{ id: string }>>(manager, `SELECT id FROM files WHERE id = $1${databaseForUpdate(manager.dataSource.options.type)}`, [fileId], dbType);
      if (lockedFiles.length === 0) {
        throw new NotFoundException('文件不存在');
      }
      if (uniqueTagIds.length > 0) {
        const tagPlaceholders = uniqueTagIds.map((_, index) => `$${index + 1}`).join(', ');
        await databaseQuery(manager, `SELECT id FROM tags WHERE id IN (${tagPlaceholders}) ORDER BY id${databaseForUpdate(manager.dataSource.options.type, 'key-share')}`, uniqueTagIds, dbType);
      }
      await databaseRawQuery(manager, 'DELETE FROM file_tags WHERE "fileId" = $1', [fileId]);
      if (uniqueTagIds.length > 0) {
        await this.insertFileTags(manager, fileId, uniqueTagIds);
      }
    });

    this.auditService.log({
      action: 'tag_set_file',
      userId: user.id,
      resourceType: 'file',
      resourceId: fileId,
      metadata: { tagIds },
    });
  }

  /**
   * 移除文件单个标签
   */
  async removeFileTag(fileId: string, user: User, tagId: string): Promise<void> {
    const file = await this.fileRepository.findOne({ where: { id: fileId } });
    if (!file) {
      throw new NotFoundException('文件不存在');
    }

    if (file.uploaderId !== user.id && !hasAdminPrivileges(user)) {
      throw new ForbiddenException('无权操作此文件');
    }

    // PERF-B-101：必须经 databaseQuery + RETURNING 判定删除是否命中：
    // PG 的 DELETE 返回 [rows, count] 元组，affected 归一化后被丢弃；SQLite 下 result[1] 恒为
    // undefined（旧写法判定恒假 → 「关联不存在」永不抛出，假成功）。两方言统一按返回行数判定。
    const deletedRows = await databaseQuery<Array<{ tagId: string }>>(
      this.fileRepository.manager,
      'DELETE FROM file_tags WHERE "fileId" = $1 AND "tagId" = $2 RETURNING "tagId"',
      [fileId, tagId],
      getDatabaseType(),
    );

    if (deletedRows.length === 0) {
      throw new NotFoundException('标签关联不存在');
    }

    this.auditService.log({
      action: 'tag_set_file',
      userId: user.id,
      resourceType: 'file',
      resourceId: fileId,
      metadata: { removedTagId: tagId },
    });
  }

  /**
   * 参数化插入 file_tags 关联，防止 SQL 注入
   * tagIds 必须先通过 UUID 格式校验后才调用此方法
   */
  async insertFileTags(
    manager: EntityManager,
    fileId: string,
    tagIds: string[],
  ): Promise<void> {
    if (!tagIds || tagIds.length === 0) return;
    // UUID 格式防御性校验
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    for (const tagId of tagIds) {
      if (!uuidRegex.test(tagId)) {
        throw new BadRequestException(`无效的 tagId 格式: ${tagId}`);
      }
    }
    // 参数化批量 INSERT，避免 SQL 注入
    const placeholders = tagIds.map((_, i) => `($${i * 2 + 1}, $${i * 2 + 2})`).join(', ');
    const params: any[] = [];
    tagIds.forEach((tagId) => { params.push(fileId, tagId); });
    await databaseRawQuery(manager,
      `INSERT INTO file_tags ("fileId", "tagId") VALUES ${placeholders}`,
      params,
    );
  }

}
