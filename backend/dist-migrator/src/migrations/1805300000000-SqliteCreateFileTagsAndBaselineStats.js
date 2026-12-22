"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SqliteCreateFileTagsAndBaselineStats1805300000000 = void 0;
/**
 * SQLite 无实体表补建：`file_tags` 与 `baseline_stats`。
 *
 * 这两张表只在 PostgreSQL 历史迁移中创建；SQLite 基线只按实体元数据建表，
 * 因此新库与已跑过旧链的库都缺表。DDL 与数据迁移器的无实体表契约保持一致，
 * 全部 IF NOT EXISTS，可对已有库安全重放。
 */
class SqliteCreateFileTagsAndBaselineStats1805300000000 {
    constructor() {
        this.name = 'SqliteCreateFileTagsAndBaselineStats1805300000000';
    }
    async up(queryRunner) {
        if (queryRunner.dataSource.options.type !== 'better-sqlite3')
            return;
        await queryRunner.query(`CREATE TABLE IF NOT EXISTS "file_tags" (
      "fileId" varchar NOT NULL,
      "tagId" varchar NOT NULL,
      PRIMARY KEY ("fileId", "tagId"),
      FOREIGN KEY ("fileId") REFERENCES "files"("id") ON DELETE CASCADE,
      FOREIGN KEY ("tagId") REFERENCES "tags"("id") ON DELETE CASCADE
    )`);
        await queryRunner.query('CREATE INDEX IF NOT EXISTS "idx_file_tags_tagId" ON "file_tags" ("tagId")');
        await queryRunner.query('CREATE INDEX IF NOT EXISTS "idx_file_tags_fileId" ON "file_tags" ("fileId")');
        await queryRunner.query(`CREATE TABLE IF NOT EXISTS "baseline_stats" (
      "id" varchar NOT NULL PRIMARY KEY DEFAULT (
        lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
        substr(lower(hex(randomblob(2))), 2) || '-' ||
        substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' ||
        lower(hex(randomblob(6)))
      ),
      "metricName" varchar(100) NOT NULL,
      "hourBucket" integer NOT NULL,
      "dayOfWeek" integer NOT NULL,
      "mean" real NOT NULL DEFAULT 0,
      "stddev" real NOT NULL DEFAULT 0,
      "sampleCount" integer NOT NULL DEFAULT 0,
      "updatedAt" datetime DEFAULT CURRENT_TIMESTAMP,
      UNIQUE ("metricName", "hourBucket", "dayOfWeek")
    )`);
    }
    async down(queryRunner) {
        if (queryRunner.dataSource.options.type !== 'better-sqlite3')
            return;
        // 表可能已承载标签关联与基线样本；revert 不得静默删表。
    }
}
exports.SqliteCreateFileTagsAndBaselineStats1805300000000 = SqliteCreateFileTagsAndBaselineStats1805300000000;
