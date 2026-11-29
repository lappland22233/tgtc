"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SqliteAddFileDetectedExtension1805200000000 = void 0;
/**
 * `files` 增加 `detectedExtension`（SQLite 方言）。
 * 列语义与 PostgreSQL 版本一致；SQLite 不支持统一 DROP COLUMN 回滚，down 为空操作。
 */
class SqliteAddFileDetectedExtension1805200000000 {
    constructor() {
        this.name = 'SqliteAddFileDetectedExtension1805200000000';
    }
    async up(queryRunner) {
        if (queryRunner.dataSource.options.type !== 'better-sqlite3')
            return;
        const table = await queryRunner.getTable('files');
        if (table && !table.columns.some((c) => c.name === 'detectedExtension')) {
            await queryRunner.query('ALTER TABLE "files" ADD COLUMN "detectedExtension" varchar(16)');
        }
    }
    async down(queryRunner) {
        if (queryRunner.dataSource.options.type !== 'better-sqlite3')
            return;
    }
}
exports.SqliteAddFileDetectedExtension1805200000000 = SqliteAddFileDetectedExtension1805200000000;
