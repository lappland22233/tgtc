<template>
  <div class="folder-share-browser">
    <!-- 顶部：文件夹标题 + 面包屑 -->
    <header class="browser-header">
      <div class="folder-title-row">
        <span class="folder-icon-large" aria-hidden="true">
          <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
          </svg>
        </span>
        <h1 class="folder-title">{{ rootFolder.name }}</h1>
      </div>

      <nav v-if="breadcrumb.length > 0" class="breadcrumb" aria-label="分享文件夹路径">
        <button
          v-for="(item, idx) in breadcrumb"
          :key="item.id"
          type="button"
          class="breadcrumb-item"
          :class="{ active: idx === breadcrumb.length - 1 }"
          :aria-current="idx === breadcrumb.length - 1 ? 'page' : undefined"
          :disabled="idx === breadcrumb.length - 1 || loading"
          @click="onBreadcrumbClick(item, idx)"
        >
          <span class="breadcrumb-separator" v-if="idx > 0">/</span>
          <span class="breadcrumb-label">{{ item.name }}</span>
        </button>
      </nav>
    </header>

    <!-- 加载状态 -->
    <div v-if="loading" class="loading-state" role="status">
      <t-loading size="medium" text="加载中..." />
    </div>

    <!-- 表格列表 -->
    <div v-else class="share-table">
      <div v-if="selectableFiles.length > 0" class="share-batchbar">
        <t-checkbox
          :checked="allSelected"
          :indeterminate="selectedFileIds.length > 0 && !allSelected"
          @change="toggleSelectAll"
        >
          全选当前已加载的 {{ selectableFiles.length }} 个文件
        </t-checkbox>
        <span class="share-batch-count">已选 {{ selectedFileIds.length }} 项</span>
        <t-button
          size="small"
          theme="primary"
          :loading="batchSubmitting"
          :disabled="selectedFileIds.length === 0 || batchSubmitting"
          @click="downloadSelected"
        >
          下载所选
        </t-button>
        <t-button
          v-if="shareBatch && !shareBatch.finished && !shareBatch.cancelled"
          size="small"
          theme="default"
          variant="outline"
          @click="downloads.cancelBatch(shareBatch.id)"
        >
          取消批次
        </t-button>
        <span v-if="shareBatch?.message" class="share-batch-count">{{ shareBatch.message }}</span>
      </div>
      <div class="share-table-head">
        <span class="col col-name">名称</span>
        <span class="col col-size">大小</span>
        <span class="col col-date">上传时间</span>
        <span class="col col-ops">操作</span>
      </div>

      <!-- 空状态 -->
      <div v-if="currentContents.subfolders.length === 0 && currentContents.files.length === 0" class="empty-state">
        <div class="empty-icon" aria-hidden="true">
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <path d="M6 14l1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/>
          </svg>
        </div>
        <p>此文件夹为空</p>
      </div>

      <!-- 子文件夹行 -->
      <button
        v-for="sub in currentContents.subfolders"
        :key="sub.id"
        type="button"
        class="share-row folder-row"
        :aria-label="`打开文件夹 ${sub.name}`"
        :disabled="loading"
        @click="openSubfolder(sub)"
      >
        <span class="col col-name">
          <span class="row-icon folder-icon" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
              <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
            </svg>
          </span>
          <span class="row-name" :title="sub.name">{{ sub.name }}</span>
        </span>
        <span class="col col-size">—</span>
        <span class="col col-date">{{ sub.createdAt ? formatRelativeDate(sub.createdAt) : '—' }}</span>
        <span class="col col-ops"><span class="op-link">打开</span></span>
      </button>

      <!-- 文件行 -->
      <div
        v-for="file in currentContents.files"
        :key="file.id"
        class="share-row file-row"
        @contextmenu.prevent="openShareMenu($event, file)"
        @touchstart="onShareTouchStart($event, file)"
        @touchmove="onShareTouchMove"
        @touchend="onShareTouchEnd"
        @touchcancel="onShareTouchEnd"
      >
        <span class="col col-name">
          <input
            v-if="!file.status || file.status === 'ready'"
            type="checkbox"
            class="share-row-check"
            :checked="selectedFileIds.includes(file.id)"
            :aria-label="`选择 ${file.name}`"
            @click.stop
            @change="toggleFileSelect(file.id)"
          />
          <ThumbnailImg
            :file-id="file.id"
            :mime-type="file.mimeType"
            :file-name="file.name"
            :size="40"
            :src="buildShareThumbnailUrl(props.token, file.id)"
            :context="`s:${props.token}`"
            :version="file.uploadVersion"
          />
          <span class="row-name" :title="file.name">{{ file.name }}</span>
        </span>
        <span class="col col-size">{{ formatSize(file.size) }}</span>
        <span class="col col-date">{{ formatRelativeDate(file.createdAt) }}</span>
        <span class="col col-ops">
          <button
            v-if="isPreviewable(file.mimeType, file.name)"
            type="button"
            class="op-link"
            @click.stop="openPreview(file)"
          >
            预览
          </button>
          <button
            type="button"
            class="op-link download-action"
            :disabled="downloadingId === file.id"
            @click.stop="downloadFile(file)"
          >
            {{ downloadingId === file.id ? '下载中...' : '下载' }}
          </button>
        </span>
      </div>

      <!-- 分页提示与「加载更多」：仅当仍有未加载文件时显示 -->
      <div v-if="hasUnloadedFiles" class="load-more-row">
        <span class="load-more-hint">已加载 {{ currentContents.files.length }} / 共 {{ filesTotal }} 个文件</span>
        <t-button
          v-if="filesHasMore"
          theme="default"
          variant="text"
          :disabled="loadingMore"
          @click="loadMoreFiles"
        >
          {{ loadingMore ? '加载中...' : '加载更多' }}
        </t-button>
      </div>
    </div>

    <!-- 返回上级 -->
    <div v-if="currentFolderId !== rootFolder.id && !loading" class="back-to-parent">
      <t-button theme="default" variant="text" @click="goBack">
        ← 返回上级
      </t-button>
    </div>

    <SelectionContextMenu
      v-model:visible="shareMenu.visible"
      :x="shareMenu.x"
      :y="shareMenu.y"
      :count="shareMenu.count"
      :actions="shareMenu.actions"
      aria-label="分享文件操作菜单"
      @action="onShareMenuAction"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, onUnmounted, onMounted, watch } from 'vue';
import MessagePlugin from '@/utils/message';
import { useDownloadsStore } from '@/stores/downloads';
import { downloadContextKey } from '@/api/download-task';
import { getDownloadErrorMessage } from '@/utils/error';
import { triggerBrowserDownload, LARGE_FILE_DOWNLOAD_TIP, isLargeFile } from '@/utils/download';
import { isPreviewable, getPreviewKind, buildSharePreviewUrl, buildShareThumbnailUrl } from '@/utils/preview';
import { formatSizeCompact as formatSize } from '@/utils/format';
import ThumbnailImg from '@/components/ThumbnailImg.vue';
import SelectionContextMenu, { type SelectionMenuAction } from '@/components/file/SelectionContextMenu.vue';
import { useMediaPlaybackStore, type MediaSessionItem } from '../../stores/mediaPlayback';

interface FolderSummary {
  id: string;
  name: string;
  createdAt?: string;
}
interface FileSummary {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  createdAt: string;
  downloadUrl: string;
  /** 文件内容版本（覆盖上传时递增），用于进度记录版本校验 */
  uploadVersion?: number;
  /** 文件状态（ready/processing/error），用于过滤可预览文件 */
  status?: string;
}
interface FolderContents {
  subfolders: FolderSummary[];
  files: FileSummary[];
  /** 文件分页信息（后端目录内容接口返回；缺省时不展示分页提示） */
  pagination?: unknown;
}

/** 目录内容每页条数：与后端 limit 上限（100）一致 */
const CONTENTS_PAGE_LIMIT = 100;

const props = defineProps<{
  token: string;
  /** 该分享是否设置过密码（凭据本身存于 HttpOnly Cookie，前端不持有 access JWT） */
  encrypted?: boolean;
  rootFolder: FolderSummary;
  initialContents: FolderContents;
  initialBreadcrumb: FolderSummary[];
}>();

/** 通知父级 ShareView：HttpOnly Cookie 凭据过期，需重新拉取元数据以切回密码输入状态 */
const emit = defineEmits<{
  (e: 'credential-expired'): void;
}>();

const loading = ref(false);
/** 「加载更多」进行中（用于禁用重复点击） */
const loadingMore = ref(false);
const downloadingId = ref<string | null>(null);
const downloads = useDownloadsStore();
const selectedFileIds = ref<string[]>([]);
const batchSubmitting = ref(false);
const selectableFiles = computed(() => currentContents.files.filter(file => !file.status || file.status === 'ready'));
const allSelected = computed(() =>
  selectableFiles.value.length > 0 && selectableFiles.value.every(file => selectedFileIds.value.includes(file.id)),
);
const shareContextKey = computed(() => downloadContextKey({ kind: 'share', token: props.token }));
const shareBatch = computed(() => downloads.latestBatchForContext(shareContextKey.value));
const shareMenu = reactive({
  visible: false,
  x: 0,
  y: 0,
  count: 0,
  fileIds: [] as string[],
  actions: [] as SelectionMenuAction[],
});
let shareLongPressTimer: ReturnType<typeof setTimeout> | null = null;
const shareTouchStart = { x: 0, y: 0 };

function toggleFileSelect(fileId: string): void {
  const index = selectedFileIds.value.indexOf(fileId);
  if (index >= 0) selectedFileIds.value.splice(index, 1);
  else selectedFileIds.value.push(fileId);
}

function toggleSelectAll(): void {
  if (allSelected.value) {
    selectedFileIds.value = [];
  } else {
    selectedFileIds.value = selectableFiles.value.map(file => file.id);
  }
}

function resolveShareMenuFileIds(file: FileSummary): string[] {
  if (selectedFileIds.value.includes(file.id) && selectedFileIds.value.length > 1) {
    return [...selectedFileIds.value];
  }
  if (!file.status || file.status === 'ready') selectedFileIds.value = [file.id];
  return [file.id];
}

function openShareMenuAt(x: number, y: number, file: FileSummary) {
  const fileIds = resolveShareMenuFileIds(file);
  shareMenu.fileIds = fileIds;
  shareMenu.count = fileIds.length;
  shareMenu.x = x;
  shareMenu.y = y;
  shareMenu.actions = fileIds.length > 1
    ? [{ id: 'batch-download', label: '下载所选' }]
    : [
        { id: 'download', label: '下载' },
        ...(isPreviewable(file.mimeType, file.name) ? [{ id: 'preview', label: '预览' }] : []),
      ];
  shareMenu.visible = true;
}

function openShareMenu(event: MouseEvent, file: FileSummary) {
  openShareMenuAt(event.clientX, event.clientY, file);
}

function onShareTouchStart(event: TouchEvent, file: FileSummary) {
  if (event.touches.length !== 1) {
    onShareTouchEnd();
    return;
  }
  const touch = event.touches[0]!;
  shareTouchStart.x = touch.clientX;
  shareTouchStart.y = touch.clientY;
  if (shareLongPressTimer) clearTimeout(shareLongPressTimer);
  shareLongPressTimer = setTimeout(() => {
    shareLongPressTimer = null;
    openShareMenuAt(shareTouchStart.x, shareTouchStart.y, file);
  }, 550);
}

function onShareTouchMove(event: TouchEvent) {
  if (!shareLongPressTimer) return;
  const touch = event.touches[0];
  if (!touch) return;
  if (Math.abs(touch.clientX - shareTouchStart.x) > 10 || Math.abs(touch.clientY - shareTouchStart.y) > 10) {
    clearTimeout(shareLongPressTimer);
    shareLongPressTimer = null;
  }
}

function onShareTouchEnd() {
  if (shareLongPressTimer) {
    clearTimeout(shareLongPressTimer);
    shareLongPressTimer = null;
  }
}

async function onShareMenuAction(action: string) {
  if (action === 'batch-download') {
    await downloadSelected();
    return;
  }
  const file = currentContents.files.find(item => item.id === shareMenu.fileIds[0]);
  if (!file) return;
  if (action === 'download') await downloadFile(file);
  if (action === 'preview') openPreview(file);
}

async function downloadSelected(): Promise<void> {
  if (batchSubmitting.value) return;
  const files = selectableFiles.value.filter(file => selectedFileIds.value.includes(file.id));
  if (files.length === 0) {
    MessagePlugin.warning('请先选择当前目录中已加载且可下载的文件');
    return;
  }
  batchSubmitting.value = true;
  try {
    await downloads.requestBatch(
      files.map(file => ({ fileId: file.id, fileName: file.name, size: file.size })),
      { kind: 'share', token: props.token },
    );
  } catch (error) {
    MessagePlugin.error(getDownloadErrorMessage(error) ?? '批量下载创建失败，请稍后重试');
  } finally {
    batchSubmitting.value = false;
  }
}

watch(() => shareBatch.value?.pausedReason, (reason) => {
  if (reason === 'credential') emit('credential-expired');
});

onMounted(() => {
  const active = shareBatch.value;
  if (active?.pausedReason === 'credential') downloads.resumeBatch(active.id);
});

const currentFolderId = ref<string>(props.rootFolder.id);
const currentContents = reactive<FolderContents>({
  subfolders: [...props.initialContents.subfolders],
  files: [...props.initialContents.files],
});
const breadcrumb = ref<FolderSummary[]>([...props.initialBreadcrumb]);
// 仅记录已通过接口校验并提交的路径，返回上级不依赖可能陈旧的展示状态。
const verifiedPath = ref<FolderSummary[]>([...props.initialBreadcrumb]);

const mediaPlaybackStore = useMediaPlaybackStore();
let loadGeneration = 0;

// ============ 文件列表分页 ============
// 后端目录内容接口按 page/limit 分页（limit 上限 100）。目录切换/子目录导航
// 时整个分页状态与目录内容一起重置，避免残留上一个目录的分页结果。

interface FilePagination {
  page: number;
  total: number;
  hasMore: boolean;
}

/** 当前目录已加载到的页码（「加载更多」请求 page + 1） */
const filesPage = ref(1);
/** 当前目录文件总数（响应 pagination.total；缺省回退为已加载数） */
const filesTotal = ref(props.initialContents.files.length);
/** 是否还有下一页（响应 pagination.hasMore；缺省时用「已加载数 < total」推导） */
const filesHasMore = ref(false);

/**
 * 规范化后端分页信息：契约形如 { page, limit, total, hasMore }。
 * 结构无效时返回 null，由调用方按「没有更多」保守处理，避免误发请求。
 */
function normalizePagination(value: unknown, loadedCount: number): FilePagination | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as { page?: unknown; total?: unknown; hasMore?: unknown };
  if (typeof raw.total !== 'number' || !Number.isFinite(raw.total) || raw.total < 0) return null;
  const total = Math.floor(raw.total);
  const page = typeof raw.page === 'number' && Number.isFinite(raw.page) && raw.page >= 1
    ? Math.floor(raw.page)
    : 1;
  const hasMore = typeof raw.hasMore === 'boolean' ? raw.hasMore : loadedCount < total;
  return { page, total, hasMore };
}

/** 用目录内容同步分页状态（首屏/目录切换均为第一页语义） */
function syncPaginationFrom(contents: FolderContents): void {
  const resolved = normalizePagination(contents.pagination, contents.files.length);
  filesPage.value = resolved?.page ?? 1;
  filesTotal.value = resolved?.total ?? contents.files.length;
  filesHasMore.value = resolved?.hasMore ?? false;
}

syncPaginationFrom(props.initialContents);

/** 是否仍有未加载文件：用于截断提示与「加载更多」按钮的显示条件 */
const hasUnloadedFiles = computed(() => filesHasMore.value || filesTotal.value > currentContents.files.length);

watch(
  () => [props.token, props.rootFolder.id, props.initialContents, props.initialBreadcrumb] as const,
  () => {
    onShareTouchEnd();
    loadGeneration++;
    loadController?.abort();
    loadMoreController?.abort();
    loadingMore.value = false;
    currentFolderId.value = props.rootFolder.id;
    currentContents.subfolders = [...props.initialContents.subfolders];
    currentContents.files = [...props.initialContents.files];
    selectedFileIds.value = [];
    syncPaginationFrom(props.initialContents);
    breadcrumb.value = [...props.initialBreadcrumb];
    verifiedPath.value = [...props.initialBreadcrumb];
    loading.value = false;
  },
);
let loadController: AbortController | null = null;
let loadMoreController: AbortController | null = null;

/** 打开全局预览会话（分享上下文；跨路由/收起不中断播放）。仅 ready 文件可预览（H-12）。 */
function openPreview(file: FileSummary) {
  const kind = getPreviewKind(file.mimeType, file.name);
  if (!kind) return;
  if (file.status && file.status !== 'ready') return;
  const list = buildMediaPlaylist(kind);
  const index = Math.max(0, list.findIndex((i) => i.id === file.id));
  mediaPlaybackStore.open({
    context: { type: 'share', token: props.token, encrypted: props.encrypted },
    item: list[index] ?? {
      id: file.id,
      name: file.name,
      mimeType: file.mimeType,
      kind,
      size: file.size,
      src: buildSharePreviewUrl(props.token, file.id),
      downloadUrl: buildShareDownloadUrl(file.id),
      contentVersion: file.uploadVersion,
    },
    playlist: list,
    playlistIndex: index,
  });
}

// ============ 媒体快速预览列表 ============
function buildMediaPlaylist(kind: MediaSessionItem['kind']): MediaSessionItem[] {
  return currentContents.files
    // 仅 ready 文件进入播放列表（H-12）；错误/处理中文件展示失败状态，不发起预览
    .filter((file) => getPreviewKind(file.mimeType, file.name) === kind && (!file.status || file.status === 'ready'))
    .map((file) => ({
      id: file.id,
      name: file.name,
      mimeType: file.mimeType,
      kind,
      size: file.size,
      src: buildSharePreviewUrl(props.token, file.id),
      downloadUrl: buildShareDownloadUrl(file.id),
      contentVersion: file.uploadVersion,
    }));
}

/** 固定构造同源分享下载路径；凭据由 HttpOnly Cookie 携带，URL 不含访问 JWT */
function buildShareDownloadUrl(fileId: string): string {
  return `/api/s/${encodeURIComponent(props.token)}/download/${encodeURIComponent(fileId)}`;
}

/**
 * 分享域下载。
 *
 * 说明（为何不走两阶段「下载任务」流程）：
 * 后端暂未提供**分享域**（`/api/s/:token`）的下载任务创建端点——任务化创建入口
 * 仅存在于需登录的 `POST /api/files/:id/download-tasks`（见 backend/file/file.controller.ts），
 * 分享域只有同源下载入口 `GET /api/s/:token/download/:fileId`（见 backend/share/share.controller.ts）。
 * 因此这里**不伪造不存在的接口**，改为复用既有同源下载 URL 直接触发浏览器原生下载，
 * 并对大文件提示「使用支持断点续传的下载器」。待后端补齐分享域任务端点后再接入。
 *
 * 浏览器原生下载器不回传完成状态，故只提示「已开始下载」，不写「下载成功」。
 * 后端返回 Content-Disposition: attachment，浏览器下载器自带进度条/暂停/恢复/保存对话框，
 * 不在此使用 fetch + blob（会把整个文件读进内存，大文件会挂起）。
 */
function downloadFile(file: FileSummary) {
  if (downloadingId.value) return;
  downloadingId.value = file.id;
  triggerBrowserDownload(buildShareDownloadUrl(file.id), file.name);
  MessagePlugin.success(
    isLargeFile(file.size) ? LARGE_FILE_DOWNLOAD_TIP : '已开始下载，请查看浏览器下载进度',
  );
  // 短暂禁用避免重复点击；浏览器接管后无需等待前端异步完成
  window.setTimeout(() => { downloadingId.value = null; }, 1000);
}

async function openSubfolder(folder: FolderSummary) {
  if (folder.id === currentFolderId.value) return;
  await loadFolderContents(folder.id);
}

async function onBreadcrumbClick(item: FolderSummary, _idx: number) {
  if (item.id === currentFolderId.value) return;
  await loadFolderContents(item.id);
}

async function goBack() {
  // 只使用最近一次成功提交的路径，避免展示中的陈旧 breadcrumb 让返回按钮静默失效。
  const idx = verifiedPath.value.findIndex((item) => item.id === currentFolderId.value);
  if (idx <= 0 || currentFolderId.value === props.rootFolder.id) return;
  const parent = verifiedPath.value[idx - 1];
  if (!parent?.id || parent.id === currentFolderId.value) return;
  await loadFolderContents(parent.id);
}

class CredentialExpiredError extends Error {}

function isCredentialExpiredResponse(response: Response): boolean {
  return response.status === 401;
}

/** 尽量保留后端业务消息；非 JSON 错误响应则回退为明确的 HTTP 错误。 */
async function createHttpError(response: Response, fallback: string): Promise<Error> {
  try {
    const data = await response.json();
    if (data && typeof data === 'object' && typeof (data as { message?: unknown }).message === 'string') {
      return new Error((data as { message: string }).message);
    }
  } catch {
    // 响应体不可解析时使用调用方提供的 HTTP 回退消息。
  }
  return new Error(fallback);
}

function isFolderContents(value: unknown): value is FolderContents {
  if (!value || typeof value !== 'object') return false;
  const data = value as Partial<FolderContents>;
  return Array.isArray(data.subfolders) && Array.isArray(data.files);
}

function isBreadcrumb(value: unknown): value is FolderSummary[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => (
    item && typeof item === 'object' && typeof item.id === 'string' && typeof item.name === 'string'
  ));
}

/** 构造目录内容请求 URL：显式携带 page/limit（目录切换固定第一页，加载更多请求后续页） */
function buildFolderContentsUrl(folderId: string, page: number): string {
  return `/api/s/${encodeURIComponent(props.token)}/folder/${encodeURIComponent(folderId)}/contents`
    + `?page=${page}&limit=${CONTENTS_PAGE_LIMIT}`;
}

async function loadFolderContents(folderId: string) {
  onShareTouchEnd();
  const generation = ++loadGeneration;
  loadController?.abort();
  loadMoreController?.abort();
  loadingMore.value = false;
  loadController = new AbortController();
  const { signal } = loadController;
  loading.value = true;
  try {
    // 两个请求必须同时成功且数据结构有效，之后才一次性提交目录状态。
    // 目录内容固定从第一页请求，切换目录会整体替换已加载条目并重置分页状态。
    const [contentsRes, bcRes] = await Promise.all([
      fetch(buildFolderContentsUrl(folderId, 1), { signal }),
      fetch(`/api/s/${encodeURIComponent(props.token)}/folder/${encodeURIComponent(folderId)}/breadcrumb`, { signal }),
    ]);
    if (isCredentialExpiredResponse(contentsRes) || isCredentialExpiredResponse(bcRes)) {
      throw new CredentialExpiredError('分享凭据已过期，请重新验证');
    }
    if (!contentsRes.ok) {
      throw await createHttpError(contentsRes, `目录内容加载失败（HTTP ${contentsRes.status}）`);
    }
    if (!bcRes.ok) {
      throw await createHttpError(bcRes, `目录路径加载失败（HTTP ${bcRes.status}）`);
    }

    const [contentsData, bcData] = await Promise.all([contentsRes.json(), bcRes.json()]);
    if (generation !== loadGeneration) return;
    if (contentsData?.data?.requiresPassword || bcData?.data?.requiresPassword) {
      throw new CredentialExpiredError('分享凭据已过期，请重新验证');
    }
    if (contentsData?.code !== 0) throw new Error(contentsData?.message || '目录内容加载失败');
    if (bcData?.code !== 0) throw new Error(bcData?.message || '目录路径加载失败');

    const nextContents = contentsData.data;
    const nextBreadcrumb = bcData.data?.breadcrumb;
    if (!isFolderContents(nextContents)) throw new Error('目录内容响应无效');
    if (!isBreadcrumb(nextBreadcrumb)) throw new Error('目录路径响应无效');
    if (nextBreadcrumb[nextBreadcrumb.length - 1].id !== folderId) {
      throw new Error('目录路径与当前目录不一致');
    }

    // 所有校验完成后原子更新，任一必要响应失败都不会污染旧状态。
    currentFolderId.value = folderId;
    currentContents.subfolders = [...nextContents.subfolders];
    currentContents.files = [...nextContents.files];
    selectedFileIds.value = [];
    syncPaginationFrom(nextContents);
    breadcrumb.value = [...nextBreadcrumb];
    verifiedPath.value = [...nextBreadcrumb];
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return;
    if (generation !== loadGeneration) return;
    if (err instanceof CredentialExpiredError) {
      emit('credential-expired');
      return;
    }
    console.error('文件夹加载失败:', err);
    MessagePlugin.error(err instanceof Error ? err.message : '目录加载失败，请稍后重试');
  } finally {
    if (generation === loadGeneration) loading.value = false;
  }
}

/**
 * 加载当前目录的下一页文件（「加载更多」）。
 * - 追加而非替换已加载条目（按 id 去重，防止分页边界重叠产生重复 key）；
 * - 加载中禁用重复触发；目录切换（loadGeneration 变化）后丢弃迟到响应。
 */
async function loadMoreFiles() {
  if (loading.value || loadingMore.value || !filesHasMore.value) return;
  const generation = loadGeneration;
  const nextPage = filesPage.value + 1;
  loadMoreController?.abort();
  loadMoreController = new AbortController();
  const { signal } = loadMoreController;
  loadingMore.value = true;
  try {
    const response = await fetch(buildFolderContentsUrl(currentFolderId.value, nextPage), { signal });
    if (generation !== loadGeneration) return;
    if (isCredentialExpiredResponse(response)) {
      throw new CredentialExpiredError('分享凭据已过期，请重新验证');
    }
    if (!response.ok) {
      throw await createHttpError(response, `目录内容加载失败（HTTP ${response.status}）`);
    }
    const data = await response.json();
    if (generation !== loadGeneration) return;
    if (data?.data?.requiresPassword) {
      throw new CredentialExpiredError('分享凭据已过期，请重新验证');
    }
    if (data?.code !== 0) throw new Error(data?.message || '目录内容加载失败');
    const nextContents = data.data;
    if (!isFolderContents(nextContents)) throw new Error('目录内容响应无效');

    const loadedIds = new Set(currentContents.files.map((f) => f.id));
    const appended = nextContents.files.filter((f) => !loadedIds.has(f.id));
    currentContents.files = [...currentContents.files, ...appended];
    filesPage.value = nextPage;
    const resolved = normalizePagination(nextContents.pagination, currentContents.files.length);
    if (resolved) {
      filesPage.value = Math.max(nextPage, resolved.page);
      filesTotal.value = resolved.total;
      filesHasMore.value = resolved.hasMore;
    } else {
      // 响应未携带分页信息：保守标记为无更多，避免无终止的重复请求
      filesHasMore.value = false;
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return;
    if (generation !== loadGeneration) return;
    if (err instanceof CredentialExpiredError) {
      emit('credential-expired');
      return;
    }
    console.error('加载更多失败:', err);
    MessagePlugin.error(err instanceof Error ? err.message : '加载失败，请稍后重试');
  } finally {
    if (generation === loadGeneration) loadingMore.value = false;
  }
}

onUnmounted(() => {
  onShareTouchEnd();
  loadGeneration++;
  loadController?.abort();
  loadMoreController?.abort();
});

function formatRelativeDate(dateStr: string): string {
  try {
    const date = new Date(dateStr);
    const now = new Date();
    const diff = now.getTime() - date.getTime();
    const minutes = Math.floor(diff / 60000);
    const hours = Math.floor(diff / 3600000);
    const days = Math.floor(diff / 86400000);
    if (minutes < 1) return '刚刚';
    if (minutes < 60) return `${minutes} 分钟前`;
    if (hours < 24) return `${hours} 小时前`;
    if (days < 7) return `${days} 天前`;
    if (days < 365) return `${date.getMonth() + 1}月${date.getDate()}日`;
    return dateStr.slice(0, 10);
  } catch {
    return '';
  }
}
</script>

<style scoped>
.share-batchbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--workspace-border);
  background: var(--workspace-selected);
}

.share-batch-count {
  color: var(--workspace-muted);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.share-row-check {
  width: 16px;
  height: 16px;
  margin-inline-end: 8px;
  accent-color: var(--workspace-accent);
}

.folder-share-browser {
  border: 1px solid var(--workspace-border);
  border-radius: 12px;
  background: var(--workspace-surface);
  --share-gutter: clamp(12px, 3vw, 24px);
}

.browser-header { padding: 16px var(--share-gutter) 8px; }

.folder-title-row,
.breadcrumb,
.col-name,
.col-ops,
.load-more-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.folder-icon-large,
.row-icon {
  display: inline-grid;
  place-items: center;
  flex: none;
  width: 40px;
  height: 40px;
  border-radius: 8px;
  background: var(--workspace-selected);
  color: var(--workspace-accent);
}

.folder-icon-large svg { width: 24px; height: 24px; }
.folder-title {
  min-width: 0;
  margin: 0;
  font-size: clamp(23px, 4vw, 32px);
  font-weight: 690;
  line-height: 1.25;
  overflow-wrap: anywhere;
}

.breadcrumb {
  flex-wrap: wrap;
  gap: 0 4px;
  margin-top: 4px;
  font-size: 13px;
}

.breadcrumb-item,
.op-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 36px;
  padding: 4px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--workspace-accent);
  font: inherit;
  cursor: pointer;
}

.breadcrumb-item { min-width: 0; text-align: start; }
.breadcrumb-label { min-width: 0; overflow-wrap: anywhere; }
.breadcrumb-separator { color: var(--workspace-muted); }
.breadcrumb-item.active { font-weight: 600; }
:where(.breadcrumb-item, .op-link):disabled { color: var(--workspace-muted); cursor: default; }
:where(.breadcrumb-item, .op-link, .folder-row):focus-visible { outline-color: var(--workspace-accent); }

.share-table-head,
.share-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) max-content;
  gap: 8px;
  align-items: center;
  padding: 6px var(--share-gutter);
  border-top: 1px solid var(--workspace-border);
}

.col-date,
.share-table-head .col-size,
.folder-row .col-size {
  display: none;
}

.file-row { row-gap: 2px; }
.file-row .col-size {
  grid-area: 2 / 1;
  padding-inline-start: 48px;
  font-size: 12px;
}
.file-row .col-ops {
  grid-area: 1 / 2 / 3;
}

.share-table-head {
  background: var(--workspace-canvas);
  color: var(--workspace-muted);
  font-size: 12px;
}

.share-row {
  width: 100%;
  min-height: 48px;
  border-inline: 0;
  border-bottom: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: start;
}

.folder-row { cursor: pointer; }
.folder-row:disabled { cursor: not-allowed; }
.share-row:hover,
.breadcrumb-item:hover:not(:disabled),
.op-link:hover:not(:disabled) { background: var(--workspace-selected); }

.col-name,
.row-name { min-width: 0; }
.row-name { font-weight: 550; overflow-wrap: anywhere; }

.col-size,
.col-date,
.load-more-hint { color: var(--workspace-muted); font-size: 13px; }
.col-ops { justify-content: flex-end; gap: 4px; }
.op-link { justify-content: center; padding-inline: 6px; font-size: 13px; white-space: nowrap; }
.download-action { background: var(--workspace-selected); font-weight: 600; }
.download-action:hover:not(:disabled) { box-shadow: inset 0 0 0 1px var(--workspace-accent); }

.load-more-row,
.back-to-parent {
  padding: 8px var(--share-gutter);
  border-top: 1px solid var(--workspace-border);
}

.load-more-row { justify-content: center; flex-wrap: wrap; }

.loading-state,
.empty-state {
  border-top: 1px solid var(--workspace-border);
  padding: 32px var(--share-gutter);
  color: var(--workspace-muted);
  text-align: center;
}

.empty-icon svg { width: 28px; height: 28px; }

@media (min-width: 481px) {
  .share-table-head,
  .share-row { grid-template-columns: minmax(0, 1fr) 76px 112px; }
  .share-table-head .col-size,
  .folder-row .col-size { display: block; }
  .file-row { row-gap: 8px; }
  .file-row .col-size {
    grid-area: auto;
    padding-inline-start: 0;
    font-size: 13px;
  }
  .file-row .col-ops { grid-area: auto; }
  .col-ops { gap: 8px; }
}

@media (min-width: 769px) {
  .share-table-head,
  .share-row { grid-template-columns: minmax(0, 1fr) 84px 112px 120px; }
  .col-date { display: block; }
}

.breadcrumb-item,
.op-link,
.load-more-row :deep(.t-button),
.back-to-parent :deep(.t-button) { min-height: 44px; }
.breadcrumb-item,
.op-link { min-width: 44px; }

@media (min-width: 769px) and (pointer: fine) {
  .breadcrumb-item,
  .op-link,
  .load-more-row :deep(.t-button),
  .back-to-parent :deep(.t-button) { min-height: auto; }
  .breadcrumb-item,
  .op-link { min-width: auto; }
}
</style>
