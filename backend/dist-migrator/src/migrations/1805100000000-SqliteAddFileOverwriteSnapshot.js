"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SqliteAddFileOverwriteSnapshot1805100000000 = void 0;
/**
 * `files` 增加 `overwriteSnapshot`（SQLite 方言）。
 * 列语义与 PostgreSQL 版本一致；SQLite 不支持统一 DROP COLUMN 回滚，down 为空操作。
 */
class SqliteAddFileOverwriteSnapshot1805100000000 {
    constructor() {
        this.name = 'SqliteAddFileOverwriteSnapshot1805100000000';
    }
    async up(queryRunner) {
        if (queryRunner.dataSource.options.type !== 'better-sqlite3')
            return;
        const table = await queryRunner.getTable('files');
        if (table && !table.columns.some((c) => c.name === 'overwriteSnapshot')) {
            await queryRunner.query('ALTER TABLE "files" ADD COLUMN "overwriteSnapshot" text');
        }
    }
    async down(queryRunner) {
        if (queryRunner.dataSource.options.type !== 'better-sqlite3')
            return;
    }
}
exports.SqliteAddFileOverwriteSnapshot1805100000000 = SqliteAddFileOverwriteSnapshot1805100000000;
