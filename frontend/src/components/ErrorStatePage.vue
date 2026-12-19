<template>
  <div class="error-page" :class="`tone-${view.tone}`">
    <header class="error-topbar">
      <WorkspaceBrand link="/" />
      <ThemeToggle variant="icon" />
    </header>

    <main class="error-shell">
      <section class="error-card" aria-labelledby="error-page-title">
        <div class="error-icon" aria-hidden="true">
          <svg
            v-if="view.icon === 'search'"
            width="28"
            height="28"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.8-3.8" />
          </svg>
          <svg
            v-else-if="view.icon === 'ban'"
            width="28"
            height="28"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="9" />
            <path d="m5.7 5.7 12.6 12.6" />
          </svg>
          <svg
            v-else-if="view.icon === 'clock'"
            width="28"
            height="28"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="9" />
            <path d="M12 7v5l3 2" />
          </svg>
          <svg
            v-else-if="view.icon === 'alert'"
            width="28"
            height="28"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M10.3 4.2 2.4 17.4A2 2 0 0 0 4.1 20.5h15.8a2 2 0 0 0 1.7-3.1L13.7 4.2a2 2 0 0 0-3.4 0Z" />
            <path d="M12 9v4M12 16.5h.01" />
          </svg>
          <svg
            v-else
            width="28"
            height="28"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="9" />
            <path d="M12 8v4M12 16h.01" />
          </svg>
        </div>

        <p class="error-status">{{ clientError ? '客户端异常' : `HTTP ${status}` }}</p>
        <h1 id="error-page-title">{{ view.title }}</h1>
        <p class="error-desc">{{ view.description }}</p>
        <p v-if="view.meta" class="error-meta">{{ view.meta }}</p>
        <p v-if="detail" class="error-detail">{{ detail }}</p>
        <ul class="error-tips">
          <li v-for="(tip, index) in view.tips" :key="index">{{ tip }}</li>
        </ul>

        <div class="error-actions">
          <template v-if="view.canReload">
            <t-button theme="primary" @click="emit('reload')">重新加载</t-button>
            <t-button variant="outline" @click="emit('home')">返回首页</t-button>
          </template>
          <template v-else>
            <t-button theme="primary" @click="emit('home')">返回首页</t-button>
            <t-button v-if="view.showLogin" variant="outline" @click="emit('login')">前往登录</t-button>
            <t-button v-else-if="view.canBack" variant="outline" @click="emit('back')">返回上一页</t-button>
          </template>
        </div>
      </section>
    </main>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import WorkspaceBrand from '@/components/WorkspaceBrand.vue';
import ThemeToggle from '@/components/ThemeToggle.vue';

interface ErrorView {
  icon: 'search' | 'ban' | 'clock' | 'alert' | 'info';
  tone: 'brand' | 'danger' | 'warning';
  title: string;
  description: string;
  tips: string[];
  meta?: string;
  canReload: boolean;
  canBack: boolean;
  showLogin: boolean;
}

const props = withDefaults(
  defineProps<{
    status?: number;
    detail?: string;
    /** 客户端组件异常边界（如 App.onErrorCaptured）：使用浏览器端文案，避免误导为服务端故障 */
    clientError?: boolean;
  }>(),
  {
    status: 500,
    detail: '',
    clientError: false,
  },
);

const emit = defineEmits<{
  (e: 'home'): void;
  (e: 'back'): void;
  (e: 'reload'): void;
  (e: 'login'): void;
}>();

function resolveView(status: number, clientError: boolean): ErrorView {
  if (status === 404) {
    return {
      icon: 'search',
      tone: 'brand',
      title: '页面不存在',
      description: '你访问的地址不存在、已失效，或输入有误。',
      tips: [
        '检查地址栏中的链接是否拼写正确、是否完整。',
        '从首页或站内导航重新进入所需页面。',
        '如果是他人分享的链接，请向分享者确认链接是否仍然有效。',
      ],
      canReload: false,
      canBack: true,
      showLogin: false,
    };
  }

  if (status === 403) {
    return {
      icon: 'ban',
      tone: 'danger',
      title: '访问被拒绝',
      description: '请求未通过安全校验，或当前入口无权访问。',
      tips: [
        '请从站内页面重新发起操作，不要使用旧的或跨站的请求。',
        '刷新登录状态后重试；若账号权限不足，请联系管理员。',
      ],
      canReload: false,
      canBack: false,
      showLogin: true,
    };
  }

  if (status === 429) {
    return {
      icon: 'clock',
      tone: 'warning',
      title: '请求过于频繁',
      description: '操作触发了访问限流，请稍候再试。',
      tips: [
        '避免连续刷新或重复提交，等待一段时间后再操作。',
        '如果正在排队下载或上传，请保留页面并等待队列放行。',
      ],
      meta: '请稍等片刻后重试。',
      canReload: true,
      canBack: false,
      showLogin: false,
    };
  }

  if (status >= 500) {
    if (clientError) {
      return {
        icon: 'alert',
        tone: 'danger',
        title: '页面渲染异常',
        description: '页面组件在渲染或运行过程中发生了客户端异常。',
        tips: [
          '尝试刷新页面或返回首页后重新进入。',
          '如果问题持续出现，请清理浏览器缓存或联系管理员反馈。',
        ],
        meta: '该异常发生在浏览器端，服务端未收到本次请求。',
        canReload: true,
        canBack: false,
        showLogin: false,
      };
    }
    return {
      icon: 'alert',
      tone: 'danger',
      title: '服务暂时不可用',
      description: '服务器处理请求时发生异常，本次错误已记录日志，请稍后重试。',
      tips: [
        '稍等片刻后刷新页面或重新发起操作。',
        '若问题持续出现，请携带错误编号或错误信息联系管理员排查。',
      ],
      meta: '服务端已记录本次异常，请稍后重试。',
      canReload: true,
      canBack: false,
      showLogin: false,
    };
  }

  return {
    icon: 'info',
    tone: 'warning',
    title: '请求无法完成',
    description: '请求内容无法被处理，请检查操作后重试。',
    tips: [
      '确认提交的内容与格式符合要求。',
      '返回上一页或首页后重新操作。',
    ],
    canReload: false,
    canBack: true,
    showLogin: false,
  };
}

const view = computed(() => resolveView(props.status, props.clientError));
</script>

<style scoped>
.error-page {
  display: flex;
  flex-direction: column;
  min-height: 100vh;
  min-height: 100dvh;
  background: var(--workspace-canvas);
  color: var(--workspace-text);
}

.tone-brand {
  --error-tone: var(--workspace-accent);
}

.tone-danger {
  --error-tone: var(--color-danger);
}

.tone-warning {
  --error-tone: var(--color-warning);
}

.error-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-4);
}

.error-shell {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-2) var(--space-4) var(--space-8);
}

.error-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-3);
  width: 100%;
  max-width: 560px;
  padding: var(--space-8) var(--space-5);
  border: 1px solid var(--workspace-border);
  border-radius: var(--radius-xl);
  background: var(--workspace-surface);
  box-shadow: var(--shadow-sm);
  text-align: center;
}

.error-icon {
  display: grid;
  place-items: center;
  width: 56px;
  height: 56px;
  border-radius: var(--radius-xl);
  background: color-mix(in srgb, var(--error-tone) 10%, transparent);
  color: var(--error-tone);
}

.error-status {
  margin: var(--space-1) 0 0;
  color: var(--workspace-muted);
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 0.08em;
}

.error-card h1 {
  margin: 0;
  font-size: 24px;
  font-weight: 700;
  line-height: 1.3;
}

.error-desc {
  margin: 0;
  font-size: 14px;
  opacity: 0.85;
}

.error-meta {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--error-tone) 10%, transparent);
  color: var(--error-tone);
  font-size: 13px;
  font-weight: 600;
  word-break: break-word;
}

.error-detail {
  margin: 0;
  max-width: 100%;
  color: var(--workspace-muted);
  font-size: 13px;
  word-break: break-word;
}

.error-tips {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  width: 100%;
  margin: var(--space-1) 0 0;
  padding: 0;
  list-style: none;
  text-align: left;
}

.error-tips li {
  position: relative;
  padding-left: 18px;
  color: var(--workspace-muted);
  font-size: 13px;
}

.error-tips li::before {
  content: '';
  position: absolute;
  top: 0.55em;
  left: 4px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--error-tone);
}

.error-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: var(--space-3);
  width: 100%;
  margin-top: var(--space-2);
}

.error-actions :deep(.t-button) {
  min-height: 44px;
}

@media (min-width: 481px) {
  .error-topbar {
    padding: var(--space-5) var(--space-8);
  }

  .error-card {
    padding: var(--space-8);
    gap: 14px;
  }
}
</style>
