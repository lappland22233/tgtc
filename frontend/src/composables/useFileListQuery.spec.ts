import { describe, expect, it, vi, beforeEach } from 'vitest';
import { nextTick, effectScope } from 'vue';
import { useFileListQuery } from './useFileListQuery';

/**
 * 搜索修复回归：关键词快照与目录过滤语义。
 * 覆盖提交/未提交输入、分页快照、清空恢复和乱序响应（代际隔离）。
 */

function createStores() {
  const files = [] as any[];
  const fileStore = {
    files,
    total: 0,
    fetchFilesPage: vi.fn(async (_page: number, _limit: number, keyword?: string) => {
      const all = keyword
        ? [{ id: `f-${keyword}`, originalName: `匹配-${keyword}.txt` }]
        : [{ id: 'f-1', originalName: 'a.txt' }, { id: 'f-2', originalName: 'b.txt' }];
      return { files: all, total: all.length };
    }),
    replaceFiles: vi.fn((list: any[]) => { files.splice(0, files.length, ...list); }),
    appendFiles: vi.fn((list: any[]) => { files.push(...list); }),
  };
  const folderStore = {
    currentFolderId: null as string | null,
    tree: [
      { id: 'fd-1', name: '项目资料', isDeleted: false, children: [] },
      { id: 'fd-2', name: '临时目录', isDeleted: false, children: [] },
    ],
    breadcrumb: [],
  };
  return { fileStore, folderStore };
}

function createRouteQuery(query: Record<string, string> = {}) {
  return { query };
}

/** 提取 fetchFilesPage 最后一次调用的第 N 个参数（0 基） */
function lastArg(stores: ReturnType<typeof createStores>, index: number) {
  const calls = (stores.fileStore.fetchFilesPage as any).mock.calls;
  return calls[calls.length - 1][index];
}

describe('useFileListQuery 搜索快照（下载与搜索修复 A 阶段）', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('handleSearch 提交后才把输入框值提升为已生效关键词', async () => {
    const scope = effectScope();
    const stores = createStores();
    const route = createRouteQuery();
    const router = { replace: vi.fn() };
    const q = scope.run(() => useFileListQuery({ fileStore: stores.fileStore as any, folderStore: stores.folderStore as any, route: route as any, router: router as any }))!;

    // 初次加载
    await q.loadInitialFiles();
    await nextTick();

    // 只输入未提交：分页请求仍使用空关键词
    q.search.value = '项目';
    await q.loadMoreFiles();
    expect(lastArg(stores, 2)).toBeUndefined();

    // 提交后：请求携带关键词，展示快照同步切换
    q.handleSearch();
    await nextTick();
    expect(q.submittedSearch.value).toBe('项目');
    expect(q.displayedSearch.value).toBe('项目');
    expect(lastArg(stores, 2)).toBe('项目');
    scope.stop();
  });

  it('handleClearSearch 清空关键词并恢复无关键词查询', async () => {
    const scope = effectScope();
    const stores = createStores();
    const q = scope.run(() => useFileListQuery({ fileStore: stores.fileStore as any, folderStore: stores.folderStore as any, route: createRouteQuery() as any, router: { replace: vi.fn() } as any }))!;
    await q.loadInitialFiles();

    q.search.value = '临时';
    q.handleSearch();
    await nextTick();
    expect(q.displayedSearch.value).toBe('临时');

    q.handleClearSearch();
    await nextTick();
    expect(q.submittedSearch.value).toBe('');
    expect(q.displayedSearch.value).toBe('');
    expect(lastArg(stores, 2)).toBeUndefined();
    scope.stop();
  });

  it('旧搜索响应迟于新搜索返回时，不覆盖新关键词的展示快照（代际隔离）', async () => {
    const scope = effectScope();
    const stores = createStores();
    let resolveFirst: (v: { files: any[]; total: number }) => void = () => {};
    stores.fileStore.fetchFilesPage.mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve; }));

    const q = scope.run(() => useFileListQuery({ fileStore: stores.fileStore as any, folderStore: stores.folderStore as any, route: createRouteQuery() as any, router: { replace: vi.fn() } as any }))!;
    await q.loadInitialFiles();

    // 搜索 A：响应被挂起
    q.search.value = 'A';
    const searchA = q.handleSearch();
    await nextTick();

    // 搜索 B：快速返回
    q.search.value = 'B';
    q.handleSearch();
    await nextTick();
    expect(q.displayedSearch.value).toBe('B');

    // A 迟到返回：不得把展示快照切回 A
    resolveFirst({ files: [{ id: 'stale', originalName: 'stale' }], total: 1 });
    await searchA;
    await nextTick();
    expect(q.displayedSearch.value).toBe('B');
    scope.stop();
  });
});

/**
 * C-09：目录浏览必须走**有界分页**，不能因为目录里有一万个文件就整目录拉取。
 * 后端 /folders/contents 已支持 page/limit，而浏览路径实际走 /files?folderId=
 * 的游标分页；这里锁定「带 folderId + 每页有界」这条契约。
 * （conflict-detector 仍取全量 contents 是刻意的：重名检测需要完整集合。）
 */
describe('useFileListQuery 目录浏览分页（C-09）', () => {
  it('进入目录后按 folderId 请求，且每页 limit 有界', async () => {
    const scope = effectScope();
    const stores = createStores();
    stores.folderStore.currentFolderId = 'fd-1';
    const q = scope.run(() => useFileListQuery({
      fileStore: stores.fileStore as any,
      folderStore: stores.folderStore as any,
      route: createRouteQuery() as any,
      router: { replace: vi.fn() } as any,
    }))!;

    await nextTick();
    await q.loadMoreFiles();
    await nextTick();

    expect(lastArg(stores, 6)).toBe('fd-1');
    const limit = lastArg(stores, 1) as number;
    expect(Number.isFinite(limit)).toBe(true);
    expect(limit).toBeGreaterThan(0);
    expect(limit).toBeLessThanOrEqual(100);
    scope.stop();
  });

  it('翻页只递增页码，limit 与 folderId 保持不变（不整目录拉取）', async () => {
    const scope = effectScope();
    const stores = createStores();
    stores.folderStore.currentFolderId = 'fd-2';
    // 返回满页，令 hasMore 为真，翻页才会真的发第二次请求
    stores.fileStore.fetchFilesPage = vi.fn(async (_page: number, limit: number) => ({
      files: Array.from({ length: limit }, (_, i) => ({ id: 'f-' + _page + '-' + i, originalName: i + '.txt' })),
      total: 10000,
    }));
    const q = scope.run(() => useFileListQuery({
      fileStore: stores.fileStore as any,
      folderStore: stores.folderStore as any,
      route: createRouteQuery() as any,
      router: { replace: vi.fn() } as any,
    }))!;

    await nextTick();
    await q.loadMoreFiles();
    const firstLimit = lastArg(stores, 1);
    await q.loadMoreFiles();
    await nextTick();

    expect(lastArg(stores, 1)).toBe(firstLimit);
    expect(lastArg(stores, 6)).toBe('fd-2');
    expect(lastArg(stores, 0)).toBeGreaterThan(1);
    scope.stop();
  });
});
