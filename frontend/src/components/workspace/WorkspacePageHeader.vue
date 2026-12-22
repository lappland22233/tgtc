<template>
  <header class="workspace-page-header">
    <nav v-if="eyebrow || $slots.eyebrow" class="workspace-page-eyebrow" aria-label="当前位置">
      <slot name="eyebrow">{{ eyebrow }}</slot>
    </nav>
    <div class="workspace-page-heading">
      <div class="workspace-page-title">
        <slot name="title">
          <h1>{{ title }}</h1>
        </slot>
        <p v-if="subtitle || $slots.subtitle" class="workspace-page-subtitle">
          <slot name="subtitle">{{ subtitle }}</slot>
        </p>
      </div>
      <div v-if="$slots.actions" class="workspace-page-actions">
        <slot name="actions" />
      </div>
    </div>
  </header>
</template>

<script setup lang="ts">
defineProps<{
  title?: string;
  subtitle?: string;
  eyebrow?: string;
}>();
</script>

<style scoped>
.workspace-page-header {
  min-width: 0;
  margin-bottom: clamp(16px, 2.5vw, 26px);
}

.workspace-page-eyebrow {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 24px;
  color: var(--workspace-muted);
  font-size: 12px;
}

.workspace-page-heading {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 16px;
  margin-top: 4px;
}

.workspace-page-title {
  flex: 1 1 16rem;
  min-width: 0;
}

.workspace-page-title :deep(h1) {
  margin: 0;
  color: var(--workspace-text);
  font-family: var(--font-display);
  font-size: clamp(24px, 3.2vw, 34px);
  font-weight: 690;
  line-height: 1.2;
  letter-spacing: -0.035em;
  overflow-wrap: anywhere;
}

.workspace-page-subtitle {
  margin: 4px 0 0;
  color: var(--workspace-muted);
  font-size: 12px;
  line-height: 1.5;
}

.workspace-page-actions {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.workspace-page-actions :deep(button) {
  min-height: 44px;
  border-radius: var(--radius-md);
}
</style>
