// @vitest-environment jsdom
import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import SelectionContextMenu from './SelectionContextMenu.vue';

function pointer(type: string, pointerId: number, pointerType = 'mouse') {
  return new PointerEvent(type, { bubbles: true, pointerId, pointerType });
}

describe('SelectionContextMenu', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('桌面外部 pointerdown 会关闭菜单', async () => {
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
    document.dispatchEvent(pointer('pointerdown', 1));
    expect(wrapper.emitted('update:visible')?.[0]).toEqual([false]);
    wrapper.unmount();
  });

  it('长按松手后的合成 click 不会关闭菜单', async () => {
    const wrapper = mount(SelectionContextMenu, {
      props: {
        visible: false,
        x: 20,
        y: 20,
        count: 2,
        actions: [{ id: 'batch-download', label: '下载所选' }],
      },
      attachTo: document.body,
    });
    document.dispatchEvent(pointer('pointerdown', 7, 'touch'));
    await wrapper.setProps({ visible: true });
    document.dispatchEvent(pointer('pointerup', 7, 'touch'));
    document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(wrapper.emitted('update:visible')).toBeUndefined();
    document.dispatchEvent(pointer('pointerdown', 8, 'touch'));
    expect(wrapper.emitted('update:visible')?.[0]).toEqual([false]);
    wrapper.unmount();
  });

  it('松手后才打开的菜单不会被随后的 click 关掉', async () => {
    const wrapper = mount(SelectionContextMenu, {
      props: {
        visible: false,
        x: 20,
        y: 20,
        count: 1,
        actions: [{ id: 'download', label: '下载' }],
      },
      attachTo: document.body,
    });
    document.dispatchEvent(pointer('pointerdown', 3, 'touch'));
    document.dispatchEvent(pointer('pointerup', 3, 'touch'));
    await wrapper.setProps({ visible: true });
    document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(wrapper.emitted('update:visible')).toBeUndefined();
    wrapper.unmount();
  });

  it('另一指抬起不会提前结束长按手势', async () => {
    const wrapper = mount(SelectionContextMenu, {
      props: {
        visible: false,
        x: 20,
        y: 20,
        count: 2,
        actions: [{ id: 'batch-download', label: '下载所选' }],
      },
      attachTo: document.body,
    });
    document.dispatchEvent(pointer('pointerdown', 1, 'touch'));
    document.dispatchEvent(pointer('pointerdown', 2, 'touch'));
    document.dispatchEvent(pointer('pointerup', 2, 'touch'));
    await wrapper.setProps({ visible: true });
    document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(wrapper.emitted('update:visible')).toBeUndefined();
    document.dispatchEvent(pointer('pointerup', 1, 'touch'));
    document.dispatchEvent(pointer('pointerdown', 9, 'touch'));
    expect(wrapper.emitted('update:visible')?.[0]).toEqual([false]);
    wrapper.unmount();
  });

  it('先前触摸不会让随后键盘打开的菜单吞掉外部 click', async () => {
    const wrapper = mount(SelectionContextMenu, {
      props: {
        visible: false,
        x: 20,
        y: 20,
        count: 1,
        actions: [{ id: 'download', label: '下载' }],
      },
      attachTo: document.body,
    });
    document.dispatchEvent(pointer('pointerdown', 5, 'touch'));
    document.dispatchEvent(pointer('pointerup', 5, 'touch'));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await wrapper.setProps({ visible: true });
    document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(wrapper.emitted('update:visible')?.[0]).toEqual([false]);
    wrapper.unmount();
  });

  it('键盘或辅助技术触发的外部 click 会关闭菜单', async () => {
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
    document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(wrapper.emitted('update:visible')?.[0]).toEqual([false]);
    wrapper.unmount();
  });

  it('长按松手后焦点回到行控件不会关闭菜单', async () => {
    const row = document.createElement('button');
    document.body.appendChild(row);
    const wrapper = mount(SelectionContextMenu, {
      props: {
        visible: false,
        x: 20,
        y: 20,
        count: 1,
        actions: [{ id: 'download', label: '下载' }],
      },
      attachTo: document.body,
    });
    document.dispatchEvent(pointer('pointerdown', 4, 'touch'));
    await wrapper.setProps({ visible: true });
    document.dispatchEvent(pointer('pointerup', 4, 'touch'));
    row.focus();
    row.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(wrapper.emitted('update:visible')).toBeUndefined();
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
