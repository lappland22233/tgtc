// @vitest-environment jsdom
import { DOMWrapper, mount } from '@vue/test-utils';
import { describe, expect, it, vi, afterEach } from 'vitest';

vi.mock('tdesign-vue-next/es/message', () => ({
  MessagePlugin: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
vi.mock('tdesign-vue-next/es/dialog', () => ({
  DialogPlugin: { confirm: vi.fn(), alert: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

import FileContextMenu from './FileContextMenu.vue';
import type { FileItem } from '@/types/file';

/**
 * B-14：右键菜单此前无行为测试。这里的断言集中在「不该给的操作不能给」：
 * 媒体直链四项约束、回收站冷静期、管理员删除不可自助恢复、处理中文件无操作。
 * 这些门禁一旦失效，UI 会引导用户发起必然被后端拒绝（或越权）的请求。
 */

function file(overrides: Partial<FileItem> = {}): FileItem {
  return {
    id: 'f-1',
    filename: 'a.png',
    originalName: 'a.png',
    mimeType: 'image/png',
    size: 1024,
    accessType: 'public',
    maxAccessCount: -1,
    currentAccessCount: 0,
    expiresIn: null,
    expiresStartAt: null,
    hasPassword: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    uploader: null,
    isDeleted: false,
    deletedByAdmin: false,
    deleteScheduledAt: null,
    deleteRequestedAt: null,
    status: 'ready',
    ...overrides,
  };
}

function mountMenu(target: unknown, isAdmin = false) {
  const wrapper = mount(FileContextMenu, {
    props: { visible: true, x: 10, y: 10, target: target as never, clipboardCount: 0, isAdmin },
    global: { stubs: { 't-icon': { template: '<i class="icon-stub" />' } } },
    attachTo: document.body,
  });
  return { wrapper, page: new DOMWrapper(document.body) };
}

/** 按可见文案定位菜单项（菜单项没有 data-testid，文案即契约） */
function itemByText(page: DOMWrapper<Element>, text: string) {
  return page.findAll('.ctx-item').find((el) => el.text().includes(text));
}

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('FileContextMenu 媒体直链门禁', () => {
  it('无约束公开图片可复制媒体直链', async () => {
    const { wrapper, page } = mountMenu({ kind: 'file', file: file() });
    const item = itemByText(page, '复制媒体直链')!;
    expect(item.classes()).not.toContain('disabled');
    await item.trigger('click');
    expect(wrapper.emitted('action')?.[0]).toEqual(['copy-media-link', { kind: 'file', file: expect.objectContaining({ id: 'f-1' }) }]);
    expect(wrapper.emitted('update:visible')?.[0]).toEqual([false]);
  });

  it.each([
    ['私有', { accessType: 'private' as const }],
    ['带密码', { hasPassword: true }],
    ['有次数限制', { maxAccessCount: 5 }],
    ['限时', { expiresIn: 3600 }],
  ])('%s 文件媒体直链置灰且点击不发出 action', async (_label, overrides) => {
    const { wrapper, page } = mountMenu({ kind: 'file', file: file(overrides) });
    const item = itemByText(page, '复制媒体直链')!;
    expect(item.classes()).toContain('disabled');
    await item.trigger('click');
    expect(wrapper.emitted('action')).toBeUndefined();
    expect(wrapper.emitted('update:visible')).toBeUndefined();
  });

  it('非媒体类型不渲染媒体直链项', () => {
    const { page } = mountMenu({ kind: 'file', file: file({ mimeType: 'application/pdf', originalName: 'a.pdf' }) });
    expect(itemByText(page, '复制媒体直链')).toBeUndefined();
  });
});

describe('FileContextMenu 回收站与冷静期', () => {
  it('管理员删除的文件：普通用户恢复置灰、无强制删除入口', async () => {
    const { wrapper, page } = mountMenu({
      kind: 'file',
      file: file({ isDeleted: true, deletedByAdmin: true, deleteRequestedAt: new Date().toISOString() }),
    });
    const restore = itemByText(page, '恢复')!;
    expect(restore.classes()).toContain('disabled');
    await restore.trigger('click');
    expect(wrapper.emitted('action')).toBeUndefined();
    expect(itemByText(page, '强制删除')).toBeUndefined();
    expect(itemByText(page, '永久删除')).toBeUndefined();
  });

  it('管理员对管理员删除的文件可立即强制删除（不受冷静期限制）', async () => {
    const { wrapper, page } = mountMenu({
      kind: 'file',
      file: file({ isDeleted: true, deletedByAdmin: true, deleteRequestedAt: new Date().toISOString() }),
    }, true);
    const force = itemByText(page, '强制删除')!;
    expect(force.classes()).not.toContain('disabled');
    await force.trigger('click');
    expect(wrapper.emitted('action')?.[0][0]).toBe('force-delete');
  });

  it('自助删除冷静期未满：只显示等待提示，无永久删除', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:30.000Z'));
    const { page } = mountMenu({
      kind: 'file',
      file: file({ isDeleted: true, deleteRequestedAt: '2026-01-01T00:00:00.000Z' }),
    });
    const waiting = itemByText(page, '后可永久删除')!;
    expect(waiting.classes()).toContain('disabled');
    expect(waiting.text()).toContain('30 秒');
    // 等待提示文案本身含「永久删除」，故按可操作项判定而非文案存在性
    expect(page.findAll('.ctx-item:not(.disabled)').filter((el) => el.text().includes('永久删除'))).toHaveLength(0);
  });

  it('冷静期满 60 秒后允许自助永久删除', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:01:01.000Z'));
    const { wrapper, page } = mountMenu({
      kind: 'file',
      file: file({ isDeleted: true, deleteRequestedAt: '2026-01-01T00:00:00.000Z' }),
    });
    const item = itemByText(page, '永久删除')!;
    expect(item.classes()).not.toContain('disabled');
    await item.trigger('click');
    expect(wrapper.emitted('action')?.[0][0]).toBe('force-delete');
  });
});

describe('FileContextMenu 多选目标', () => {
  it('多选菜单只显示批量动作，并携带选择集合', async () => {
    const target = { kind: 'selection', fileIds: ['f-1', 'f-2'], count: 2, imageCount: 1 };
    const { wrapper, page } = mountMenu(target);
    expect(itemByText(page, '下载所选')).toBeDefined();
    expect(itemByText(page, '复制下载链接')).toBeDefined();
    expect(itemByText(page, '批量标签')).toBeDefined();
    expect(itemByText(page, '移动到...')).toBeDefined();
    expect(itemByText(page, '批量 MK（1）')).toBeDefined();
    expect(itemByText(page, '批量删除')).toBeDefined();
    expect(itemByText(page, '清除选择')).toBeDefined();
    expect(itemByText(page, '重命名')).toBeUndefined();
    expect(itemByText(page, '复制分享链接')).toBeUndefined();
    expect(itemByText(page, '获取下载链接')).toBeUndefined();
    expect(itemByText(page, '访问次数限制')).toBeUndefined();

    await itemByText(page, '下载所选')!.trigger('click');
    expect(wrapper.emitted('action')?.[0]).toEqual(['batch-download', target]);
  });

  it('没有图片时不展示批量 MK', () => {
    const { page } = mountMenu({ kind: 'selection', fileIds: ['f-1', 'f-2'], count: 2, imageCount: 0 });
    expect(itemByText(page, '批量 MK')).toBeUndefined();
  });
});

describe('FileContextMenu 处理中与键盘可达性', () => {
  it('处理中文件只给提示，不给任何可操作项', () => {
    const { page } = mountMenu({ kind: 'file', file: file({ status: 'processing' }) });
    expect(itemByText(page, '文件处理中')).toBeDefined();
    expect(page.findAll('.ctx-item:not(.disabled)')).toHaveLength(0);
  });

  it('打开后焦点落在首个可操作项，ArrowDown 逐项推进并回绕', async () => {
    const { page } = mountMenu({ kind: 'file', file: file() });
    await vi.waitFor(() => expect(page.find('.ctx-item').exists()).toBe(true));
    const menu = page.find('.file-ctx-menu');
    const items = page.findAll('.ctx-item:not(.disabled)');
    expect(items.length).toBeGreaterThan(2);

    await menu.trigger('keydown', { key: 'Home' });
    expect(document.activeElement).toBe(items[0].element);
    await menu.trigger('keydown', { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1].element);
    await menu.trigger('keydown', { key: 'End' });
    expect(document.activeElement).toBe(items[items.length - 1].element);
    await menu.trigger('keydown', { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[0].element);
  });

  it('Enter 激活已聚焦项并发出 action', async () => {
    const { wrapper, page } = mountMenu({ kind: 'file', file: file() });
    const menu = page.find('.file-ctx-menu');
    await menu.trigger('keydown', { key: 'Home' });
    await menu.trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('action')?.[0][0]).toBe('copy-link');
  });

  it('Esc 关闭菜单但不发出 action', async () => {
    const { wrapper } = mountMenu({ kind: 'file', file: file() });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(wrapper.emitted('update:visible')?.[0]).toEqual([false]);
    expect(wrapper.emitted('action')).toBeUndefined();
  });
});