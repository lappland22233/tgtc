<template>
  <div
    v-if="store.hasActiveJobs || activeBatches.length > 0"
    class="download-queue"
    :class="{ 'queue-embedded': embedded }"
    role="status"
    aria-live="polite"
  >
    <div class="download-queue__header">
      <span class="download-queue__title">
        下载队列（{{ queueTotal }}）
      </span>
      <span class="download-queue__hint">{{ headerHint }}</span>
    </div>
    <ul class="download-queue__list">
      <li v-for="job in store.jobs" :key="job.taskId" class="download-queue__item">
        <div class="download-queue__row">
          <FileTypeIcon :fileName="job.fileName" :size="18" />
          <span class="download-queue__name" :title="job.fileName">{{ job.fileName }}</span>
        </div>
        <div class="download-queue__row download-queue__row--meta">
          <span class="download-queue__status" :data-status="job.status" :data-mode="job.mode">
            <svg v-if="job.status === 'queued'" class="download-queue__spinner" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-dasharray="42 60" />
            </svg>
            <svg v-else-if="job.status === 'streamable'" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 3v12m0 0 4-4m-4 4-4-4M4 21h16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
            </svg>
            <svg v-else viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 3 2 20h20L12 3z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" />
              <path d="M12 10v4M12 17h.01" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
            </svg>
            <span class="download-queue__status-text">{{ downloadStatusLabel(job) }}</span>
          </span>
          <button
            v-if="job.status === 'queued'"
            type="button"
            class="download-queue__cancel"
            :aria-label="`取消下载 ${job.fileName}`"
            @click="store.cancel(job.taskId)"
          >
            取消
          </button>
        </div>
      </li>
    </ul>
    <div v-for="batch in activeBatches" :key="batch.id" class="download-queue__batch">
      <div class="download-queue__row">
        <span class="download-queue__name">批量下载 · 共 {{ batch.items.length }} 个文件</span>
        <button
          type="button"
          class="download-queue__cancel"
          :aria-label="'取消尚未开始的批量下载'"
          @click="store.cancelBatch(batch.id)"
        >
          取消
        </button>
      </div>
      <div class="download-queue__batch-progress" :title="batch.message || ''">
        <template v-for="entry in batchProgress(batch)" :key="entry.label">
          <span v-if="entry.count > 0" class="download-queue__status">{{ entry.label }} {{ entry.count }}</span>
        </template>
      </div>
      <p v-if="batch.message" class="download-queue__batch-message">{{ batch.message }}</p>
      <p v-if="failedBatchNames(batch).length > 0" class="download-queue__batch-message">
        未开始：{{ failedBatchNames(batch).join('、') }}
      </p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import FileTypeIcon from './FileTypeIcon.vue';
import { useDownloadsStore, downloadStatusLabel, type DownloadBatch } from '../stores/downloads';

defineProps<{ embedded?: boolean }>();

const store = useDownloadsStore();
const activeBatches = computed(() =>
  store.batches.filter(batch => !batch.cancelled && (!batch.finished || batch.pausedReason)),
);
const queueTotal = computed(() =>
  store.jobs.length + activeBatches.value.reduce(
    (sum, batch) => sum + batch.items.filter(item => !['started', 'error', 'cancelled'].includes(item.status)).length,
    0,
  ),
);

function batchProgress(batch: DownloadBatch): Array<{ label: string; count: number }> {
  const count = (statuses: string[]) => batch.items.filter(item => statuses.includes(item.status)).length;
  return [
    { label: '已交给浏览器', count: count(['started']) },
    { label: '准备/排队', count: count(['activating', 'queued']) },
    { label: '待激活', count: count(['pending']) },
    { label: '未开始', count: count(['error', 'cancelled']) },
  ];
}

function failedBatchNames(batch: DownloadBatch): string[] {
  return batch.items.filter(item => item.status === 'error').map(item => item.fileName);
}

/** 头部提示：排队时说明原因，就绪/直通时说明正在交给浏览器下载 */
const headerHint = computed(() => {
  if (activeBatches.value.some(batch => batch.pausedReason === 'rate')) return '下载频率受限，稍后自动继续';
  if (activeBatches.value.some(batch => batch.pausedReason === 'capacity')) return '下载连接繁忙，稍后自动继续';
  if (activeBatches.value.some(batch => batch.pausedReason === 'credential')) return '分享凭据失效，等待重新验证';
  if (activeBatches.value.length > 0) return '逐个准备文件，请允许浏览器多文件下载';
  if (store.queuedJobs.length > 0) {
    const reason = store.queuedJobs[0]?.queueReason;
    return reason === 'upstream' ? '下载连接繁忙，等待中' : '服务器资源紧张，排队中';
  }
  if (store.jobs.some(job => job.status === 'streamable' && job.mode === 'direct')) {
    return '直通下载（不占本地缓存）';
  }
  if (store.jobs.some(job => job.status === 'streamable')) {
    return '已就绪，正在交给浏览器下载';
  }
  return '下载任务已结束';
});
</script>

<style scoped>
.download-queue:not(.queue-embedded) {
  position: fixed;
  right: var(--space-2);
  bottom: var(--space-2);
  left: var(--space-2);
  z-index: 1000;
  width: auto;
  max-width: calc(100vw - var(--space-8));
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  background: var(--color-bg-surface);
  box-shadow: var(--shadow-lg);
}

.queue-embedded {
  min-width: 0;
}

.queue-embedded .download-queue__header {
  flex-wrap: wrap;
}

.queue-embedded .download-queue__item {
  border-color: var(--workspace-border);
  background: var(--workspace-canvas);
}

.queue-embedded .download-queue__hint {
  color: var(--workspace-muted);
}

.queue-embedded .download-queue__status-text {
  overflow-wrap: anywhere;
  white-space: normal;
}

.download-queue__header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
}

.download-queue__title {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-primary);
}

.download-queue__hint {
  font-size: 11px;
  color: var(--text-tertiary);
}

.download-queue__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: 220px;
  overflow-y: auto;
}

.download-queue__batch {
  margin-top: var(--space-2);
  padding: var(--space-2);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-sm);
  background: var(--color-bg-overlay);
}

.download-queue__batch-progress {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 10px;
  margin-top: var(--space-1);
}

.download-queue__batch-message {
  margin: 6px 0 0;
  font-size: 12px;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}

.download-queue__item {
  padding: var(--space-2);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-sm);
  background: var(--color-bg-overlay);
}

.download-queue__row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}

.download-queue__row--meta {
  margin-top: var(--space-1);
  justify-content: space-between;
}

.download-queue__name {
  overflow: hidden;
  font-size: 13px;
  color: var(--text-primary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.download-queue__status {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  font-size: 12px;
  color: var(--queue-status-color, var(--text-secondary));
}

.download-queue__status svg {
  width: 12px;
  height: 12px;
  flex: none;
  color: var(--queue-status-color, var(--seed-primary));
}

.download-queue__spinner {
  animation: download-queue-spin 1.2s linear infinite;
}

.download-queue__status-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 图标和文案共用状态色。 */
[data-status="streamable"] { --queue-status-color: var(--color-success); }
[data-status="streamable"][data-mode="direct"] { --queue-status-color: var(--seed-primary); }
[data-status="expired"] { --queue-status-color: var(--color-warning); }
[data-status="cancelled"] { --queue-status-color: var(--text-tertiary); }

@keyframes download-queue-spin {
  to {
    transform: rotate(360deg);
  }
}

.download-queue__cancel {
  flex: none;
  min-height: 44px;
  min-width: 64px;
  padding: 0 var(--space-2);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
  transition: color var(--duration-fast) var(--ease-out-expo), border-color var(--duration-fast) var(--ease-out-expo);
}

.download-queue__cancel:hover {
  border-color: var(--border-accent);
  color: var(--seed-primary);
}

.download-queue__cancel:focus-visible {
  outline: 2px solid var(--seed-primary);
  outline-offset: 2px;
}

@media (min-width: 769px) {
  .download-queue:not(.queue-embedded) {
    left: auto;
    right: var(--space-4);
    bottom: var(--space-4);
    width: 320px;
  }

  .download-queue__cancel {
    min-height: 24px;
    min-width: unset;
  }
}

@media (pointer: coarse) {
  .download-queue__cancel {
    min-height: 44px;
    min-width: 64px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .download-queue__spinner {
    animation: none;
  }
}
</style>
