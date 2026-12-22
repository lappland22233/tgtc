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
/** 当前仍按下的指针。菜单打开时若手势未结束，要等这些指针抬起后才允许外部关闭。 */
const activePointers = new Set<number>();
let dismissArmed = false;
/** 触摸长按松手后通常还会补一次 click；这次 click 不能当成外部关闭。 */
let ignoreReleaseClick = false;
/** 菜单尚未打开时，刚结束的触摸/手写笔手势。只服务紧接着的那一次打开，不能带到后续键盘打开。 */
let pendingTouchRelease = false;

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

function onKeydown(event: KeyboardEvent) {
  if (!props.visible) {
    pendingTouchRelease = false;
    return;
  }
  if (event.key === 'Escape') close();
}

function isInsideMenu(target: EventTarget | null): boolean {
  return Boolean(target && menuRef.value?.contains(target as Node));
}

function isTouchLike(pointerType: string): boolean {
  return pointerType === 'touch' || pointerType === 'pen';
}

function onPointerDown(event: PointerEvent) {
  pendingTouchRelease = false;
  activePointers.add(event.pointerId);
  if (!props.visible) return;
  if (!dismissArmed) {
    if (activePointers.size === 1) return;
    dismissArmed = true;
  }
  if (isInsideMenu(event.target)) return;
  close();
}

function onPointerRelease(event: PointerEvent, cancelled = false) {
  activePointers.delete(event.pointerId);
  if (activePointers.size !== 0) return;
  const touchLike = isTouchLike(event.pointerType);
  if (props.visible) {
    dismissArmed = true;
    if (!cancelled && touchLike) ignoreReleaseClick = true;
    return;
  }
  pendingTouchRelease = !cancelled && touchLike;
}

function onPointerUp(event: PointerEvent) {
  onPointerRelease(event);
}

function onPointerCancel(event: PointerEvent) {
  onPointerRelease(event, true);
}

function onDocClick(event: MouseEvent) {
  if (!props.visible) {
    pendingTouchRelease = false;
    return;
  }
  if (!dismissArmed) return;
  if (ignoreReleaseClick) {
    ignoreReleaseClick = false;
    return;
  }
  if (isInsideMenu(event.target)) return;
  close();
}

watch(() => props.visible, (visible) => {
  if (!visible) {
    dismissArmed = false;
    ignoreReleaseClick = false;
    pendingTouchRelease = false;
    return;
  }
  dismissArmed = activePointers.size === 0;
  ignoreReleaseClick = dismissArmed && pendingTouchRelease;
  pendingTouchRelease = false;
  pos.x = props.x;
  pos.y = props.y;
  void nextTick(() => adjustPosition());
}, { immediate: true });

onMounted(() => {
  document.addEventListener('keydown', onKeydown);
  document.addEventListener('click', onDocClick);
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('pointerup', onPointerUp, true);
  document.addEventListener('pointercancel', onPointerCancel, true);
});
onUnmounted(() => {
  document.removeEventListener('keydown', onKeydown);
  document.removeEventListener('click', onDocClick);
  document.removeEventListener('pointerdown', onPointerDown, true);
  document.removeEventListener('pointerup', onPointerUp, true);
  document.removeEventListener('pointercancel', onPointerCancel, true);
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
