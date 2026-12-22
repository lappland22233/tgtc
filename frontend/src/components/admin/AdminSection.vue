<template>
  <section class="admin-section" :class="{ 'admin-section--plain': plain }">
    <header v-if="title || $slots.title || $slots.actions" class="admin-section-head">
      <div class="admin-section-heading">
        <slot name="title">
          <h2 class="admin-section-title">{{ title }}</h2>
        </slot>
        <p v-if="subtitle" class="admin-section-subtitle">{{ subtitle }}</p>
      </div>
      <div v-if="$slots.actions" class="admin-section-actions">
        <slot name="actions" />
      </div>
    </header>
    <div class="admin-section-body">
      <slot />
    </div>
  </section>
</template>

<script setup lang="ts">
defineProps<{
  title?: string;
  subtitle?: string;
  plain?: boolean;
}>();
</script>

<style scoped>
.admin-section {
  min-width: 0;
  margin-bottom: 16px;
  padding: clamp(14px, 2vw, 20px);
  border: 1px solid var(--workspace-border);
  border-radius: var(--radius-lg);
  background: var(--workspace-surface);
}

.admin-section--plain {
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
}

.admin-section-head {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 14px;
}

.admin-section-heading {
  min-width: 0;
}

.admin-section-title {
  margin: 0;
  color: var(--workspace-text);
  font-family: var(--font-display);
  font-size: 15px;
  font-weight: 650;
  letter-spacing: -0.01em;
}

.admin-section-subtitle {
  margin: 4px 0 0;
  color: var(--workspace-muted);
  font-size: 12px;
  line-height: 1.5;
}

.admin-section-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

@media (min-width: 769px) {
  .admin-section-head {
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
  }

  .admin-section-actions {
    flex: none;
  }
}
</style>
