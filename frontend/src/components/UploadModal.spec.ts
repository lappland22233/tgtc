// @vitest-environment jsdom
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const { warning } = vi.hoisted(() => ({ warning: vi.fn() }));
vi.mock('tdesign-vue-next/es/message', () => ({
  MessagePlugin: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning },
}));
vi.mock('tdesign-vue-next/es/dialog', () => ({
  DialogPlugin: { confirm: vi.fn(), alert: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

import UploadModal from './UploadModal.vue';
import { useUploadConfigStore } from '@/stores/upload-config';
import { useUploadStore } from '@/stores/upload';
import { useTagStore } from '@/stores/tags';
import { api } from '@/stores/auth';

/**
 * B-14：上传弹窗此前无行为测试。这里锁定入队前的前端校验契约：
 * 超限/白名单外文件必须被拦下并提示，配置读取失败不得静默消费文件载荷。
 * 这些是「后端拒绝前先在本地给出确定答案」的边界，回归会让用户白等一次上传。
 */

function fileOf(name: string, type: string, bytes = 8): File {
  return new File([new Uint8Array(bytes)], name, { type });
}

describe('UploadModal 入队校验（B-14）', () => {
  let enqueue: ReturnType<typeof vi.spyOn>;
  let configStore: ReturnType<typeof useUploadConfigStore>;

  beforeEach(() => {
    setActivePinia(createPinia());
    configStore = useUploadConfigStore();
    const uploadStore = useUploadStore();
    enqueue = vi.spyOn(uploadStore, 'enqueue').mockImplementation(() => {});
    vi.spyOn(uploadStore, 'setStrictSerialUpload').mockImplementation(() => {});
    vi.spyOn(useTagStore(), 'fetchTags').mockResolvedValue(undefined as never);
    vi.spyOn(api, 'get').mockResolvedValue({ data: { data: {} } } as never);
    warning.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function openWith(files: File[], config: Record<string, unknown>) {
    // 弹窗打开时会再拉一次规则，mock 必须回同一份配置，否则会被默认值覆盖
    (api.get as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ data: { data: config } });
    configStore.setConfig(config);
    const wrapper = mount(UploadModal, {
      props: { visible: false, initialFiles: files, folderId: null },
      shallow: true,
    });
    await wrapper.setProps({ visible: true });
    await flushPromises();
    return wrapper;
  }

  it('超过大小上限的文件被跳过并提示，其余照常入队', async () => {
    const big = fileOf('big.png', 'image/png', 4096);
    const small = fileOf('small.png', 'image/png', 8);
    await openWith([big, small], { maxFileSize: 1024, fileTypeMode: 'blacklist' });

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0][0]).toEqual([small]);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('big.png'));
  });

  it('全部文件都超限时不调用 enqueue', async () => {
    await openWith([fileOf('big.png', 'image/png', 4096)], { maxFileSize: 1024, fileTypeMode: 'blacklist' });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('白名单模式：image/* 前缀与 .pdf 后缀均放行，其余类型拦下', async () => {
    const png = fileOf('a.png', 'image/png');
    const pdf = fileOf('b.pdf', '');
    const exe = fileOf('c.exe', 'application/x-msdownload');
    await openWith([png, pdf, exe], {
      maxFileSize: 1024 * 1024,
      fileTypeMode: 'whitelist',
      fileTypeFilter: ['image/*', '.pdf'],
    });

    expect(enqueue.mock.calls[0][0]).toEqual([png, pdf]);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('c.exe'));
  });

  it('白名单模式：MIME 精确匹配生效，不接受同前缀的其它类型', async () => {
    const pdf = fileOf('a.pdf', 'application/pdf');
    const txt = fileOf('a.txt', 'text/plain');
    await openWith([pdf, txt], {
      maxFileSize: 1024 * 1024,
      fileTypeMode: 'whitelist',
      fileTypeFilter: ['application/pdf'],
    });
    expect(enqueue.mock.calls[0][0]).toEqual([pdf]);
  });

  it('黑名单模式不做前端类型限制（交由后端校验），但仍限制大小', async () => {
    const exe = fileOf('c.exe', 'application/x-msdownload');
    await openWith([exe], { maxFileSize: 1024 * 1024, fileTypeMode: 'blacklist', fileTypeFilter: ['image/*'] });
    expect(enqueue.mock.calls[0][0]).toEqual([exe]);
    expect(warning).not.toHaveBeenCalled();
  });

  it('上传规则读取失败：不入队、提示可重试，不静默丢弃文件', async () => {
    (api.get as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('network'));
    const wrapper = mount(UploadModal, {
      props: { visible: false, initialFiles: [fileOf('a.png', 'image/png')], folderId: null },
      shallow: true,
    });
    await wrapper.setProps({ visible: true });
    await flushPromises();

    expect(enqueue).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('无法读取上传规则'));
  });

  it('消费载荷后通知宿主，弹窗 close 事件转发给宿主清理', async () => {
    const wrapper = await openWith([fileOf('a.png', 'image/png')], { maxFileSize: 1024 * 1024, fileTypeMode: 'blacklist' });
    expect(wrapper.emitted('dropConsumed')).toBeTruthy();
    // 关闭由 t-dialog 的 close 事件驱动（外部改 visible 不应反向再 emit close）
    await wrapper.findComponent({ name: 't-dialog' }).vm.$emit('close');
    expect(wrapper.emitted('close')).toBeTruthy();
    expect(wrapper.emitted('dropConsumed')!.length).toBeGreaterThanOrEqual(2);
  });
});