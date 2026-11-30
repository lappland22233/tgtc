import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { File } from '../common/entities/file.entity';
import { databaseRawQuery } from '../database/database-types';
import { encodeCursor, decodeCursor, escapeLike } from './file-utils';

/**
 * A-04：文件列表查询从 FileService 拆出。
 * 只依赖文件仓库与游标编解码纯函数——不碰上传、回源、缓存与访问控制，
 * 因此列表分页/排序/游标语义可独立演进与测试。
 */
@Injectable()
export class FileQueryService {
  constructor(
    @InjectRepository(File)
    private fileRepository: Repository<File>,
  ) {}

  async findAll(
    page = 1,
    limit = 20,
    userId?: string,
    keyword?: string,
    includeDeleted = false,
    sortBy?: string,
    sortOrder?: string,
    cursor?: string,
    tagIds?: string[],
    folderId?: string,
  ): Promise<{ files: File[]; total: number; nextCursor?: string | null }> {
    // G2-11：服务层钳制 limit。非法值（非正整数）回退默认 20，
    // 超大 limit 钳制到上限 100，避免 limit=0 触发除零/空结果 500，
    // 以及超大 limit 造成内存与查询压力。
    const rawLimit = Number(limit);
    if (!Number.isInteger(rawLimit) || rawLimit < 1) {
      limit = 20;
    } else if (rawLimit > 100) {
      limit = 100;
    }
    const where: Record<string, unknown> = {};
    if (!includeDeleted) {
      where.isDeleted = false;
    }
    if (userId) {
      where.uploaderId = userId;
    }
    // 网盘文件夹作用域：
    // - folderId 未传：不添加过滤（admin 视图与旧逻辑兼容）
    // - folderId === 'root'：仅返回位于网盘根目录（folderId IS NULL）的文件
    // - folderId 为 UUID：仅返回该 folder 下的文件
    if (folderId === 'root') {
      where.folderId = IsNull();
    } else if (folderId && folderId.length === 36) {
      // 简单 UUID 长度校验，避免 'root' 等非 UUID 误入
      where.folderId = folderId;
    }

    const qb = this.fileRepository.createQueryBuilder('file')
      .leftJoinAndSelect('file.uploader', 'uploader')
      .where(where);

    if (keyword) {
      // PERF-B-106（已评估，不改 SQL）：`LOWER(originalName) LIKE '%kw%'` 带前导通配符，
      // 普通 B-tree 索引无法命中；文件名基数受限、搜索为低频操作，无前索引可接受。
      // 如数据量增长需改 trigram/GIN，仓库已有 `1798100000000-AddFileNameTrigramIndex` 迁移
      // （pg_trgm + GIN (LOWER("originalName") gin_trgm_ops)）可参考。
      qb.andWhere('LOWER(file.originalName) LIKE :keyword ESCAPE \'\\\'', { keyword: `%${escapeLike(keyword.toLowerCase())}%` });
    }

    // 标签筛选：AND 逻辑 —— 文件必须同时拥有所有指定标签
    if (tagIds && tagIds.length > 0) {
      qb.innerJoin('file_tags', 'ft_filter', 'ft_filter."fileId" = file.id')
        .andWhere('ft_filter."tagId" IN (:...tagIds)', { tagIds });
      // 多标签时使用 GROUP BY + HAVING 确保文件拥有所有指定标签
      if (tagIds.length > 1) {
        qb.groupBy('file.id')
          .addGroupBy('uploader.id')
          .having('COUNT(DISTINCT ft_filter."tagId") = :tagCount', { tagCount: tagIds.length });
      }
    }

    // 游标分页：解析游标并添加 WHERE 条件（使用元组比较，PostgreSQL 可高效利用索引）
    if (cursor) {
      const decoded = decodeCursor(cursor);
      qb.andWhere(
        '(file.createdAt, file.id) < (:cursorDate, :cursorId)',
        { cursorDate: new Date(decoded.createdAt), cursorId: decoded.id },
      );
    }

    qb.select([
      'file.id', 'file.filename', 'file.originalName', 'file.mimeType', 'file.size',
      'file.accessType', 'file.maxAccessCount', 'file.currentAccessCount',
      'file.expiresIn', 'file.expiresStartAt', 'file.createdAt',
      'file.isDeleted', 'file.deletedByAdmin', 'file.deleteRequestedAt', 'file.deleteScheduledAt',
      'file.uploadVersion', 'file.status',
      'uploader',
    ])
      .addSelect('CASE WHEN file.password IS NOT NULL THEN true ELSE false END', 'file_hasPassword');

    // 游标模式：固定按 createdAt DESC, id DESC 排序，只用 take
    // 传统模式：动态排序 + skip/take
    if (cursor) {
      qb.orderBy('file.createdAt', 'DESC').addOrderBy('file.id', 'DESC').take(limit);
    } else {
      const allowedSortFields = ['originalName', 'createdAt', 'size', 'uploader.email'];
      // uploader.email 走 JOIN 的 uploader 别名，其余字段加 file. 前缀，避免拼出 file.uploader.email 非法列名
      const safeSortBy = !allowedSortFields.includes(sortBy || '')
        ? 'file.createdAt'
        : sortBy === 'uploader.email'
          ? 'uploader.email'
          : `file.${sortBy}`;
      const safeSortOrder = (sortOrder || '').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
      qb.orderBy(safeSortBy, safeSortOrder as 'ASC' | 'DESC').skip((page - 1) * limit).take(limit);
    }

    const { entities, raw } = await qb.getRawAndEntities();

    // 使用独立的 count 查询（不受 skip/take 影响）
    let total: number;
    if (tagIds && tagIds.length > 0) {
      // 标签筛选的计数使用原始 SQL，避免 TypeORM query builder 的 getRawMany + JOIN 兼容问题
      const tagParams: any[] = [];
      let tagIdx = 1;
      const tagPlaceholders = tagIds.map(() => `$${tagIdx++}`).join(', ');
      tagParams.push(...tagIds);
      const tagWheres: string[] = [`ft."tagId" IN (${tagPlaceholders})`];
      if (userId) { tagWheres.push(`file."uploaderId" = $${tagIdx++}`); tagParams.push(userId); }
      if (!includeDeleted) { tagWheres.push('file."isDeleted" = false'); }
      if (keyword) { tagWheres.push(`LOWER(file."originalName") LIKE $${tagIdx++} ESCAPE '\\'`); tagParams.push(`%${escapeLike(keyword.toLowerCase())}%`); }
      // G2-09：标签计数 SQL 与主查询共用 folderId 条件，避免筛选计数与列表不一致
      if (folderId === 'root') {
        tagWheres.push('file."folderId" IS NULL');
      } else if (folderId && folderId.length === 36) {
        tagWheres.push(`file."folderId" = $${tagIdx++}`);
        tagParams.push(folderId);
      }
      const tagWhere = tagWheres.join(' AND ');

      if (tagIds.length > 1) {
        tagParams.push(tagIds.length);
        const res = await databaseRawQuery(this.fileRepository.manager,
          `SELECT COUNT(*) AS cnt FROM (
            SELECT 1 FROM files file
            INNER JOIN file_tags ft ON ft."fileId" = file.id
            WHERE ${tagWhere}
            GROUP BY file.id HAVING COUNT(DISTINCT ft."tagId") = $${tagIdx}
          ) sub`,
          tagParams,
        );
        total = parseInt(res[0]?.cnt || '0', 10);
      } else {
        const res = await databaseRawQuery(this.fileRepository.manager,
          `SELECT COUNT(*) AS cnt FROM files file
          INNER JOIN file_tags ft ON ft."fileId" = file.id
          WHERE ${tagWhere}`,
          tagParams,
        );
        total = parseInt(res[0]?.cnt || '0', 10);
      }
    } else {
      const countQb = this.fileRepository.createQueryBuilder('file').where(where);
      if (keyword) {
        countQb.andWhere('LOWER(file.originalName) LIKE :keyword ESCAPE \'\\\'', { keyword: `%${escapeLike(keyword.toLowerCase())}%` });
      }
      total = await countQb.getCount();
    }

    const files = entities.map((entity, i) => ({
      ...entity,
      hasPassword: raw[i]?.file_hasPassword === true,
    } as File & { hasPassword: boolean }));

    // 批量加载所有文件的标签
    const fileIds = files.map(f => f.id);
    if (fileIds.length > 0) {
      const tagRows = await databaseRawQuery(this.fileRepository.manager,
        `SELECT ft."fileId", t.id, t.name, t.color, t."userId", t."createdAt"
         FROM file_tags ft
         INNER JOIN tags t ON t.id = ft."tagId"
         WHERE ft."fileId" IN (${fileIds.map((_, i) => `$${i + 1}`).join(', ')})`,
        fileIds,
      );
      const tagsMap = new Map<string, { id: string; name: string; color: string }[]>();
      for (const row of tagRows) {
        if (!tagsMap.has(row.fileId)) tagsMap.set(row.fileId, []);
        tagsMap.get(row.fileId)!.push({ id: row.id, name: row.name, color: row.color });
      }
      for (const file of files) {
        (file as any).tags = tagsMap.get(file.id) || [];
      }
    }

    // 游标模式下计算 nextCursor（结果数达到 limit 表示可能还有更多）
    let nextCursor: string | null = null;
    if (files.length === limit) {
      const lastFile = files[files.length - 1];
      nextCursor = encodeCursor(lastFile.createdAt, lastFile.id);
    }

    return { files, total, nextCursor };
  }

  /**
   * 统一权限校验：登录用户只能读取自己的文件，管理员可读取所有文件。
   * API Key 认证请求一律视为普通用户（owner-only），即使关联账号是管理员。
   */
}
