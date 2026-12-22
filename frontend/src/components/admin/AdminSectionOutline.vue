<template>
  <nav class="admin-section-outline" aria-label="页内分区导航">
    <a
      v-for="item in items"
      :key="item.id"
      :href="`#${item.id}`"
      class="admin-section-outline__link"
      :aria-current="activeId === item.id ? 'location' : undefined"
      @click.prevent="select(item.id)"
    >
      {{ item.label }}
    </a>
  </nav>
</template>

<script setup lang="ts">
defineProps<{
  items: Array<{ id: string; label: string }>;
  activeId?: string;
}>();

const emit = defineEmits<{ select: [id: string] }>();

function select(id: string): void {
  emit('select', id);
  const target = document.getElementById(id);
  if (!target) return;
  target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  target.setAttribute('tabindex', '-1');
  target.focus({ preventScroll: true });
}
</script>

<style scoped>
.admin-section-outline {
  display: flex;
  gap: 6px;
  margin-bottom: 16px;
  padding: 6px;
  overflow-x: auto;
  border: 1px solid var(--workspace-border);
  border-radius: var(--radius-lg);
  background: var(--workspace-canvas);
  scrollbar-width: thin;
}

.admin-section-outline__link {
  flex: none;
  display: inline-flex;
  align-items: center;
  min-height: 40px;
  padding: 6px 10px;
  border-radius: var(--radius-md);
  color: var(--workspace-muted);
  font-size: 13px;
  text-decoration: none;
  white-space: nowrap;
}

.admin-section-outline__link:is(:hover, [aria-current='location']) {
  background: var(--workspace-selected);
  color: var(--workspace-accent);
}

.admin-section-outline__link[aria-current='location'] {
  font-weight: 650;
}

.admin-section-outline__link:focus-visible {
  outline: 2px solid var(--workspace-accent);
  outline-offset: 2px;
}
</style>
