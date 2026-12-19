<template>
  <t-config-provider :global-config="globalConfig">
    <ErrorStatePage
      v-if="hasError"
      :status="500"
      :detail="errorMessage"
      client-error
      @reload="reload"
      @home="goHome"
    />
    <router-view v-else v-slot="{ Component }">
      <transition name="fade" mode="out-in">
        <component :is="Component" />
      </transition>
    </router-view>
    <!-- 常驻媒体宿主：路由出口之外，保证跨导航/预览收起播放不中断 -->
    <PersistentMediaHost />
    <!-- 分享页独立于工作台，保留下载排队状态及取消入口。 -->
    <DownloadQueueIndicator v-if="hasError || !isWorkspaceRoute" />
  </t-config-provider>
</template>

<script setup lang="ts">
import { ref, computed, defineAsyncComponent, onErrorCaptured, onMounted, onUnmounted, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useAuthStore } from './stores/auth';
import { useDownloadsStore } from './stores/downloads';
import PersistentMediaHost from './components/file/PersistentMediaHost.vue';
import DownloadQueueIndicator from './components/DownloadQueueIndicator.vue';

// 错误边界仅在异常时展示，按需加载避免占用首屏入口资源
const ErrorStatePage = defineAsyncComponent(() => import('./components/ErrorStatePage.vue'));

const authStore = useAuthStore();

// TDesign globalConfig theme follows useTheme()
import { useTheme } from './composables/useTheme';
const { isDark } = useTheme();
const globalConfig = computed(() => ({
  theme: isDark.value ? 'dark' : undefined,
}));

const hasError = ref(false);
const errorMessage = ref('');

const router = useRouter();
const isWorkspaceRoute = computed(() => router.currentRoute.value.meta.requiresAuth === true);
const downloadsStore = useDownloadsStore();

// 仅监听路径变化复位错误边界：避免 query/hash 变化也触发复位导致闪烁
watch(() => router.currentRoute.value.path, () => {
  hasError.value = false;
});

onErrorCaptured((err) => {
  hasError.value = true;
  errorMessage.value = err instanceof Error ? err.message : String(err);
  console.error('[App Error Boundary]', err);
  return false;
});

// 即使工作台的传输面板关闭，返回标签页时仍需立即刷新下载队列。
onMounted(() => {
  document.addEventListener('visibilitychange', downloadsStore.refreshOnVisible);
});

onUnmounted(() => {
  document.removeEventListener('visibilitychange', downloadsStore.refreshOnVisible);
  authStore.closeAuthChannel();
});

function reload() {
  window.location.reload();
}

function goHome() {
  hasError.value = false;
  router.push('/');
}
</script>
