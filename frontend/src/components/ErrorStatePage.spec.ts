// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';

// 隔离 TDesign message 的样式副作用（其 es/message 会 import 一个 .css）
vi.mock('../utils/message', () => ({
  default: { info: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
// 组件在 <script setup> 中直接 import 这两个组件：用模块级 mock 替代 global.stubs，
// 避免 stub 失效时引入 Pinia / 主题 / TDesign 依赖导致用例失败。
vi.mock('./WorkspaceBrand.vue', () => ({
  default: { name: 'WorkspaceBrand', template: '<a class="brand-stub" href="/">brand</a>' },
}));
vi.mock('./ThemeToggle.vue', () => ({
  default: { name: 'ThemeToggle', template: '<span class="theme-stub" />' },
}));

import ErrorStatePage from './ErrorStatePage.vue';

function mountPage(props: { status?: number; detail?: string; clientError?: boolean } = {}) {
  return mount(ErrorStatePage, {
    props,
    global: {
      stubs: {
        't-button': {
          inheritAttrs: false,
          emits: ['click'],
          template: '<button type="button" class="t-button" @click="$emit(\'click\')"><slot /></button>',
        },
      },
    },
  });
}

describe('ErrorStatePage 统一错误页', () => {
  it.each([
    [404, '页面不存在', 'tone-brand', '地址栏'],
    [403, '访问被拒绝', 'tone-danger', '站内页面'],
    [429, '请求过于频繁', 'tone-warning', '排队'],
    [500, '服务暂时不可用', 'tone-danger', '错误编号'],
  ] as const)('状态 %i 使用独立标题、色调与解决建议', (status, title, tone, tipKeyword) => {
    const wrapper = mountPage({ status });
    expect(wrapper.find('.brand-stub').exists()).toBe(true);
    expect(wrapper.find('.theme-stub').exists()).toBe(true);
    expect(wrapper.find('.error-page').classes()).toContain(tone);
    expect(wrapper.find('h1').text()).toBe(title);
    expect(wrapper.find('.error-status').text()).toContain(`HTTP ${status}`);
    expect(wrapper.text()).toContain(tipKeyword);
    expect(wrapper.find('.error-icon svg').exists()).toBe(true);
  });

  it('404 提供返回首页与返回上一页，并触发对应事件', async () => {
    const wrapper = mountPage({ status: 404 });
    const buttons = wrapper.findAll('button');
    expect(buttons.map((b) => b.text())).toEqual(['返回首页', '返回上一页']);

    await buttons[0].trigger('click');
    await buttons[1].trigger('click');
    expect(wrapper.emitted('home')).toHaveLength(1);
    expect(wrapper.emitted('back')).toHaveLength(1);
  });

  it('403 提供前往登录入口并触发 login 事件', async () => {
    const wrapper = mountPage({ status: 403 });
    const buttons = wrapper.findAll('button');
    expect(buttons.map((b) => b.text())).toEqual(['返回首页', '前往登录']);

    await buttons[1].trigger('click');
    expect(wrapper.emitted('login')).toHaveLength(1);
  });

  it.each([
    [429, '请稍等片刻后重试'],
    [503, '请稍后重试'],
  ] as const)('状态 %i 提供重新加载与返回首页', async (status, retryHint) => {
    const wrapper = mountPage({ status });
    const buttons = wrapper.findAll('button');
    expect(buttons.map((b) => b.text())).toEqual(['重新加载', '返回首页']);

    await buttons[0].trigger('click');
    await buttons[1].trigger('click');
    expect(wrapper.emitted('reload')).toHaveLength(1);
    expect(wrapper.emitted('home')).toHaveLength(1);
    expect(wrapper.text()).toContain(retryHint);
  });

  it('500 展示错误详情，通用 4xx 落通用变体', () => {
    const serverError = mountPage({ status: 500, detail: '组件渲染失败' });
    expect(serverError.find('.error-detail').text()).toBe('组件渲染失败');
    expect(serverError.find('h1').text()).toBe('服务暂时不可用');
    expect(serverError.text()).toContain('服务端已记录本次异常');

    const requestError = mountPage({ status: 400 });
    expect(requestError.find('h1').text()).toBe('请求无法完成');
    expect(requestError.find('.error-detail').exists()).toBe(false);
    expect(requestError.findAll('button').map((b) => b.text())).toEqual(['返回首页', '返回上一页']);
  });

  it('客户端错误边界使用浏览器端文案，不暗示服务端已记录日志', () => {
    const wrapper = mountPage({ status: 500, clientError: true, detail: 'boom' });
    expect(wrapper.find('h1').text()).toBe('页面渲染异常');
    expect(wrapper.find('.error-status').text()).toBe('客户端异常');
    expect(wrapper.text()).not.toContain('HTTP 500');
    expect(wrapper.text()).toContain('该异常发生在浏览器端，服务端未收到本次请求');
    expect(wrapper.text()).not.toContain('服务端已记录本次异常');
    expect(wrapper.text()).not.toContain('服务器处理请求时发生异常');
    expect(wrapper.find('.error-detail').text()).toBe('boom');
    expect(wrapper.findAll('button').map((b) => b.text())).toEqual(['重新加载', '返回首页']);
  });
});
