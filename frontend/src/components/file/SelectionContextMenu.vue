<template>
  <teleport to="body">
    <div
      v-if="visible"
      ref="menuRef"
      class="selection-ctx-menu"
      :style="{ top: `${pos.y}px`, left: `${pos.x}px` }"
      role="menu"
      :aria-label="ariaLabel"
      @click.stop
      @contextmenu.prevent.stop
    >
      <div class="selection-ctx-header">已选 {{ count }} 项</div>
      <button
        v-for="action in actions"
        :key="action.id"
        type="button"
        class="selection-ctx-item"
        :class="{ danger: action.danger }"
        role="menuitem"
        @click="emitAction(action.id)"
      >
        {{ action.label }}
      </button>
    </div>
  </teleport>
</template>

<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue';

export interface SelectionMenuAction {
  id: string;
  label: string;
  danger?: boolean;
}

const props = defineProps<{
  visible: boolean;
  x: number;
  y: number;
  count: number;
  actions: SelectionMenuAction[];
  ariaLabel?: string;
}>();

const emit = defineEmits<{
  'update:visible': [value: boolean];
  action: [id: string];
}>();

const menuRef = ref<HTMLElement | null>(null);
const pos = reactive({ x: 0, y: 0 });
/** 长按打开菜单时手指往往还按着；松手后的合成 click 不能立刻关掉菜单。 */
let touchGestureActive = false;
let consumeReleaseClick = false;

function emitAction(id: string) {
  emit('action', id);
  emit('update:visible', false);
}

function adjustPosition() {
  const el = menuRef.value;
  const width = el?.offsetWidth || 180;
  const height = el?.offsetHeight || 120;
  pos.x = props.x + width > window.innerWidth - 8 ? Math.max(8, window.innerWidth - width - 8) : props.x;
  pos.y = props.y + height > window.innerHeight - 8 ? Math.max(8, window.innerHeight - height - 8) : props.y;
}

function close() {
  if (props.visible) emit('update:visible', false);
}

function onDocClick() {
  if (!props.visible) return;
  if (consumeReleaseClick) {
    consumeReleaseClick = false;
    return;
  }
  close();
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') close();
}

function onTouchStart() {
  touchGestureActive = true;
}

function onTouchEnd() {
  touchGestureActive = false;
}

function onPointerDown(event: PointerEvent) {
  if (event.pointerType === 'touch' || event.pointerType === 'pen') {
    touchGestureActive = true;
  }
}

function onPointerUp(event: PointerEvent) {
  if (event.pointerType === 'touch' || event.pointerType === 'pen') {
    touchGestureActive = false;
  }
}

watch(() => props.visible, (visible) => {
  if (!visible) {
    consumeReleaseClick = false;
    return;
  }
  consumeReleaseClick = touchGestureActive;
  pos.x = props.x;
  pos.y = props.y;
  void nextTick(() => adjustPosition());
}, { immediate: true });

onMounted(() => {
  document.addEventListener('click', onDocClick);
  document.addEventListener('keydown', onKeydown);
  document.addEventListener('touchstart', onTouchStart, true);
  document.addEventListener('touchend', onTouchEnd, true);
  document.addEventListener('touchcancel', onTouchEnd, true);
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('pointerup', onPointerUp, true);
  document.addEventListener('pointercancel', onPointerUp, true);
});
onUnmounted(() => {
  document.removeEventListener('click', onDocClick);
  document.removeEventListener('keydown', onKeydown);
  document.removeEventListener('touchstart', onTouchStart, true);
  document.removeEventListener('touchend', onTouchEnd, true);
  document.removeEventListener('touchcancel', onTouchEnd, true);
  document.removeEventListener('pointerdown', onPointerDown, true);
  document.removeEventListener('pointerup', onPointerUp, true);
  document.removeEventListener('pointercancel', onPointerUp, true);
});
</script>

<style scoped>
.selection-ctx-menu {
  position: fixed;
  z-index: 9999;
  min-width: 168px;
  padding: 6px 0;
  background: var(--color-bg-overlay);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-md);
}

.selection-ctx-header {
  padding: 6px 14px 8px;
  font-size: 12px;
  color: var(--text-tertiary);
  border-bottom: 1px solid var(--border-default);
  margin-bottom: 4px;
}

.selection-ctx-item {
  display: block;
  width: 100%;
  padding: 8px 14px;
  border: 0;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.selection-ctx-item:hover,
.selection-ctx-item:focus-visible {
  background: var(--color-accent-soft);
  color: var(--text-accent);
}

.selection-ctx-item.danger {
  color: var(--color-danger);
}
</style>
