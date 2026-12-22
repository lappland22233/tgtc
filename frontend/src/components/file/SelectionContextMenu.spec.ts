// @vitest-environment jsdom
import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SelectionContextMenu from './SelectionContextMenu.vue';

describe('SelectionContextMenu', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('打开后短时间内的外部 click 不会立刻关闭菜单', async () => {
    const wrapper = mount(SelectionContextMenu, {
      props: {
        visible: true,
        x: 20,
        y: 20,
        count: 2,
        actions: [{ id: 'batch-download', label: '下载所选' }],
      },
      attachTo: document.body,
    });
    document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(wrapper.emitted('update:visible')).toBeUndefined();
    await new Promise(resolve => setTimeout(resolve, 420));
    document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(wrapper.emitted('update:visible')?.[0]).toEqual([false]);
    wrapper.unmount();
  });

  it('卸载后不再响应 Escape', async () => {
    const wrapper = mount(SelectionContextMenu, {
      props: {
        visible: true,
        x: 20,
        y: 20,
        count: 1,
        actions: [{ id: 'download', label: '下载' }],
      },
      attachTo: document.body,
    });
    wrapper.unmount();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(wrapper.emitted('update:visible')).toBeUndefined();
  });
});
