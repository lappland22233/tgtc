// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';

const replace = vi.fn();
const back = vi.fn();

vi.mock('vue-router', () => ({
  useRouter: () => ({ replace, back }),
}));

const authState: { user: { id: string } | null } = { user: null };
vi.mock('../stores/auth', () => ({
  useAuthStore: () => authState,
}));

vi.mock('../components/ErrorStatePage.vue', () => ({
  default: {
    name: 'ErrorStatePage',
    props: ['status'],
    emits: ['home', 'back'],
    template: '<div class="error-stub"><button class="go-home" @click="$emit(\'home\')">home</button><button class="go-back" @click="$emit(\'back\')">back</button></div>',
  },
}));

import NotFound from './NotFound.vue';

describe('NotFound.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authState.user = null;
  });

  it('以 404 渲染统一错误页并透传事件', () => {
    const wrapper = mount(NotFound);
    expect(wrapper.findComponent({ name: 'ErrorStatePage' }).props('status')).toBe(404);
    expect(wrapper.find('.go-home').exists()).toBe(true);
    expect(wrapper.find('.go-back').exists()).toBe(true);
  });

  it('已登录返回首页跳 /files，未登录跳 /login', async () => {
    authState.user = { id: 'u1' };
    const loggedIn = mount(NotFound);
    await loggedIn.find('.go-home').trigger('click');
    expect(replace).toHaveBeenCalledWith('/files');

    replace.mockClear();
    authState.user = null;
    const anonymous = mount(NotFound);
    await anonymous.find('.go-home').trigger('click');
    expect(replace).toHaveBeenCalledWith('/login');
  });

  it('无历史记录时返回上一页降级为返回首页', async () => {
    const wrapper = mount(NotFound);
    const originalHistory = window.history;
    Object.defineProperty(window, 'history', {
      configurable: true,
      value: { length: 1, back },
    });
    try {
      await wrapper.find('.go-back').trigger('click');
      expect(back).not.toHaveBeenCalled();
      expect(replace).toHaveBeenCalledWith('/login');
    } finally {
      Object.defineProperty(window, 'history', { configurable: true, value: originalHistory });
    }
  });
});
