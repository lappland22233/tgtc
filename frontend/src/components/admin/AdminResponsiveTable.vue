<template>
  <AdminSection :title="title" :subtitle="subtitle">
    <template v-if="$slots.actions" #actions>
      <slot name="actions" />
    </template>

    <div v-if="error" class="admin-table-state admin-table-state--error" role="alert">
      <p>{{ error }}</p>
      <t-button size="small" variant="outline" @click="emit('retry')">重试</t-button>
    </div>
    <div v-else-if="loading" class="admin-table-state" role="status">
      <t-loading size="small" :text="loadingText" />
    </div>
    <div v-else-if="empty" class="admin-table-state" role="status">
      <slot name="empty"><p>{{ emptyText }}</p></slot>
    </div>
    <template v-else>
      <div v-if="!isMobile" class="admin-table-desktop">
        <slot />
      </div>
      <div v-else class="admin-table-mobile">
        <slot name="mobile" />
      </div>
    </template>

    <div v-if="total > pageSize" class="admin-table-pagination">
      <t-pagination
        :current="page"
        :page-size="pageSize"
        :total="total"
        size="small"
        @change="onPageChange"
      />
    </div>
  </AdminSection>
</template>

<script setup lang="ts">
import { useMobile } from '../../composables/useMobile';
import AdminSection from './AdminSection.vue';

withDefaults(defineProps<{
  title?: string;
  subtitle?: string;
  loading?: boolean;
  error?: string;
  empty?: boolean;
  emptyText?: string;
  loadingText?: string;
  page?: number;
  pageSize?: number;
  total?: number;
}>(), {
  loading: false,
  empty: false,
  emptyText: '暂无数据',
  loadingText: '加载中...',
  page: 1,
  pageSize: 20,
  total: 0,
});

const emit = defineEmits<{
  retry: [];
  'page-change': [page: number];
}>();

const isMobile = useMobile();

function onPageChange(info: { current: number; pageSize: number }): void {
  emit('page-change', info.current);
}
</script>

<style scoped>
.admin-table-desktop {
  min-width: 0;
  overflow-x: auto;
}

.admin-table-mobile {
  display: grid;
  gap: 10px;
}

.admin-table-state {
  display: grid;
  place-items: center;
  gap: 8px;
  min-height: 160px;
  padding: 24px 12px;
  color: var(--workspace-muted);
  font-size: 13px;
  text-align: center;
}

.admin-table-state--error {
  color: var(--color-danger);
}

.admin-table-pagination {
  display: flex;
  justify-content: flex-end;
  margin-top: 14px;
}
</style>
