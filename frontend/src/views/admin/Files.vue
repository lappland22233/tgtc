<template>
  <div>
    <WorkspacePageHeader title="文件管理" subtitle="管理系统所有文件，支持批量操作" />

    <div class="card">
      <div class="admin-toolbar">
        <div class="file-admin-filters">
          <div class="filter-search">
            <t-input v-model="searchFile" placeholder="搜索文件名..." @enter="loadInitialFiles" autocomplete="off" name="admin-search-file" />
          </div>
          <div class="filter-uploader">
            <t-select v-model="filterUploader" placeholder="筛选上传者" clearable @change="loadInitialFiles">
              <t-option v-for="u in uploaders" :key="u.id" :value="u.id" :label="u.email" />
            </t-select>
          </div>
        </div>
        <div class="admin-toolbar-actions">
          <t-button v-if="!isMobile" theme="primary" variant="outline" @click="batchDelete">批量删除（冷静期）</t-button>
          <t-button
            v-if="!isMobile"
            theme="primary"
            :loading="batchDownloading"
            :disabled="selectedRows.length === 0 || batchDownloading"
            @click="downloadSelected"
          >
            下载所选
          </t-button>
          <!-- 移动端批量操作（G14-18）：进入多选模式后卡片显示勾选框，可批量删除 -->
          <t-button v-if="isMobile" theme="primary" variant="outline" @click="toggleMobileSelect">
            {{ mobileSelectMode ? '退出多选' : '多选' }}
          </t-button>
          <t-button
            v-if="isMobile && mobileSelectMode"
            theme="primary"
            variant="outline"
            :loading="batchDownloading"
            :disabled="selectedRows.length === 0 || batchDownloading"
            @click="downloadSelected"
          >
            下载所选 ({{ selectedRows.length }})
          </t-button>
          <t-button
            v-if="isMobile && mobileSelectMode"
            theme="danger"
            variant="outline"
            :disabled="selectedRows.length === 0"
            @click="batchDelete"
          >
            批量删除 ({{ selectedRows.length }})
          </t-button>
          <t-button theme="warning" variant="outline" @click="openVerifyDialog">文件体检</t-button>
          <t-button theme="warning" variant="outline" @click="openCleanupDialog">清理失效路径</t-button>
        </div>
      </div>

      <t-table
        v-if="!isMobile"
        v-model:selected-row-keys="selectedRows"
        :data="files"
        :columns="columns"
        :loading="loading"
        :row-class-name="getRowClassName"
        :pagination="pagination"
        row-key="id"
        hover
        table-layout="auto"
        @sort-change="handleSortChange"
        @page-change="onPageChange"
      >
        <template #uploader="{ row }">
          <span class="uploader-email">{{ row.uploader?.email || '未知' }}</span>
        </template>
        <template #filename="{ row }">
          <div class="filename-cell" @contextmenu.prevent="openAdminMenu($event, row)">
            <ThumbnailImg :file-id="row.id" :mime-type="row.mimeType" :size="36" :file-name="row.originalName" />
            <div>
              <div :class="{ 'deleted-name': row.isDeleted }">{{ row.originalName }}</div>
              <div class="filename-tags">
                <t-tag v-if="row.isDeleted && row.deletedByAdmin" theme="danger" size="small">管理员已删除</t-tag>
                <t-tag v-else-if="row.isDeleted" theme="warning" size="small">用户删除中</t-tag>
              </div>
            </div>
          </div>
        </template>
        <template #size="{ row }">{{ formatSize(row.size) }}</template>
        <template #accessType="{ row }">
          <t-tag v-if="!row.isDeleted" :theme="row.accessType === 'public' ? 'success' : 'warning'" size="small">
            {{ row.accessType === 'public' ? '公开' : '私有' }}
          </t-tag>
          <span v-else class="inaccessible-label">不可访问</span>
        </template>
        <template #createdAt="{ row }">
          <div>
            <div>{{ formatDate(row.createdAt) }}</div>
            <div v-if="row.isDeleted && row.deleteRequestedAt" class="deleted-at-hint">
              删除于 {{ formatDate(row.deleteRequestedAt) }}
            </div>
          </div>
        </template>
        <template #operations="{ row }">
          <!-- 已删除状态：显示恢复和强制删除 -->
          <template v-if="row.isDeleted">
            <t-button size="small" theme="success" variant="text" @click="restoreFile(row.id)">
              恢复
            </t-button>
            <t-button size="small" theme="danger" variant="text" @click="forceDeleteFile(row)">
              强制删除
            </t-button>
          </template>
          <!-- 正常状态：显示普通删除 -->
          <template v-else>
            <t-button size="small" theme="danger" variant="text" @click="deleteFile(row)">
              删除
            </t-button>
          </template>
        </template>
      </t-table>

      <!-- 移动端：卡片列表 -->
      <div v-if="isMobile" class="mobile-card-list">
        <t-loading :loading="loading" size="small">
        <div
          v-for="file in files"
          :key="file.id"
          class="mobile-file-admin-card"
          :class="{ 'mobile-card-selected': mobileSelectMode && isSelected(file.id) }"
          @click="mobileSelectMode && toggleRowSelect(file.id)"
          @contextmenu.prevent="openAdminMenu($event, file)"
        >
          <div class="mobile-card-main">
            <t-checkbox
              v-if="mobileSelectMode"
              :checked="isSelected(file.id)"
              class="mobile-select-checkbox"
              @click.stop
              @change="() => toggleRowSelect(file.id)"
            />
            <ThumbnailImg :file-id="file.id" :mime-type="file.mimeType" :size="40" :file-name="file.originalName" />
            <div class="mobile-file-info">
              <div class="mobile-file-title" :class="{ 'deleted-name': file.isDeleted }">
                {{ file.originalName }}
              </div>
              <div class="mobile-file-meta">
                {{ formatSize(file.size) }} · 上传者: {{ file.uploader?.email || '未知' }}
              </div>
              <div class="mobile-file-tags">
                <t-tag v-if="file.isDeleted && file.deletedByAdmin" theme="danger" size="small">管理员已删除</t-tag>
                <t-tag v-else-if="file.isDeleted" theme="warning" size="small">用户删除中</t-tag>
                <t-tag v-else-if="file.accessType === 'public'" theme="success" size="small">公开</t-tag>
                <t-tag v-else theme="default" size="small">私有</t-tag>
              </div>
            </div>
          </div>
          <div class="mobile-file-actions">
            <template v-if="file.isDeleted">
              <t-button size="small" theme="success" variant="outline" @click="restoreFile(file.id)">恢复</t-button>
              <t-button size="small" theme="danger" variant="outline" @click="forceDeleteFile(file)">强制删除</t-button>
            </template>
            <template v-else>
              <t-button size="small" theme="danger" variant="outline" @click="deleteFile(file)">删除</t-button>
            </template>
          </div>
        </div>
        <div v-if="files.length > 0" class="mobile-pagination">
          <t-pagination
            :current="pagination.current"
            :total="pagination.total"
            :page-size="pagination.pageSize"
            size="small"
            @change="onPageChange"
          />
        </div>
        </t-loading>
      </div>
    </div>

    <SelectionContextMenu
      v-model:visible="adminMenu.visible"
      :x="adminMenu.x"
      :y="adminMenu.y"
      :count="adminMenu.count"
      :actions="adminMenu.actions"
      aria-label="后台文件批量操作菜单"
      @action="onAdminMenuAction"
    />

    <!-- 文件体检确认弹窗 -->
    <t-dialog
      v-model:visible="verifyDialogVisible"
      header="文件体检"
      width="480px"
      :confirm-btn="null"
      cancel-btn="关闭"
      @close="verifyDialogVisible = false"
    >
      <div class="dialog-body-stack">
        <div>体检将校验 ready 文件的 Telegram file_id 是否仍然有效（默认仅检查路径为空的历史文件）。</div>
        <div class="dialog-warn-text">
          <svg class="dialog-warn-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
          <span>apply 模式会修改数据：确认失效的文件标记为"上传失败"，有效的文件回填路径。</span>
        </div>
        <div class="dialog-action-row">
          <t-button theme="primary" variant="outline" :loading="verifyRunning" @click="runVerify('dry-run')">仅预览统计（dry-run）</t-button>
          <t-button theme="danger" variant="outline" :loading="verifyRunning" @click="runVerify('apply')">执行修复（apply）</t-button>
        </div>
      </div>
    </t-dialog>

    <!-- 文件体检结果弹窗 -->
    <t-dialog
      v-model:visible="verifyResultVisible"
      :header="verifyResultHeader"
      width="460px"
      confirm-btn="确定"
      :cancel-btn="null"
      @confirm="closeVerifyResult"
      @close="verifyResultVisible = false"
    >
      <div class="dialog-result-list">
        <div v-for="line in verifyResultLines" :key="line">{{ line }}</div>
      </div>
    </t-dialog>

    <!-- 文件体检进度弹窗 -->
    <t-dialog
      v-model:visible="verifyProgressVisible"
      header="文件体检进度"
      width="480px"
      :confirm-btn="null"
      :cancel-btn="null"
      :footer="false"
      :close-on-overlay-click="false"
      :close-btn="false"
    >
      <div class="progress-body-stack">
        <div class="progress-header">
          <span class="progress-status">状态：{{ verifyStatusText }}</span>
          <span class="progress-muted">{{ verifyProgress }}%</span>
        </div>
        <t-progress :percentage="verifyProgress" :label="false" />
        <div class="progress-muted">
          已处理：{{ verifyProcessedText }}
        </div>
        <div class="progress-stats-grid">
          <div>有效：{{ verifyTask?.valid ?? 0 }}</div>
          <div>永久失效：{{ verifyTask?.invalid ?? 0 }}</div>
          <div>缺少 file_id：{{ verifyTask?.emptyFileId ?? 0 }}</div>
          <div>暂时性失败：{{ verifyTask?.temporaryFailure ?? 0 }}</div>
          <div>大小不一致：{{ verifyTask?.sizeMismatch ?? 0 }}</div>
          <template v-if="verifyTask?.mode === 'apply'">
            <div>已回填路径：{{ verifyTask?.backfilled ?? 0 }}</div>
            <div>已标记 error：{{ verifyTask?.markedError ?? 0 }}</div>
          </template>
        </div>
      </div>
    </t-dialog>

    <!-- 存量旧路径清理确认弹窗 -->
    <t-dialog
      v-model:visible="cleanupDialogVisible"
      header="清理失效路径"
      width="520px"
      :confirm-btn="null"
      cancel-btn="关闭"
      @close="cleanupDialogVisible = false"
    >
      <div class="dialog-body-stack">
        <div>将清空数据库中以 <code class="inline-path-code">/data/cb/tgtc-beta/</code> 开头的旧 telegramFilePath（仅清空路径，不下载、不删除文件、不影响 <code class="inline-path-code">/root/cb</code> 路径）。</div>
        <div class="dialog-warn-text">
          <svg class="dialog-warn-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
          <span>apply 模式会清空匹配记录的路径字段，操作前请先预览统计。</span>
        </div>
        <div class="dialog-action-row">
          <t-button theme="primary" variant="outline" :loading="cleanupRunning" @click="runCleanup('dry-run')">仅预览统计（dry-run）</t-button>
          <t-button theme="danger" variant="outline" :loading="cleanupRunning" @click="runCleanup('apply')">清空路径（apply）</t-button>
        </div>
      </div>
    </t-dialog>

    <!-- 存量旧路径清理结果弹窗 -->
    <t-dialog
      v-model:visible="cleanupResultVisible"
      :header="cleanupResultHeader"
      width="460px"
      confirm-btn="确定"
      :cancel-btn="null"
      @confirm="closeCleanupResult"
      @close="cleanupResultVisible = false"
    >
      <div class="dialog-result-list">
        <div v-for="line in cleanupResultLines" :key="line">{{ line }}</div>
      </div>
    </t-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, onMounted, onUnmounted } from 'vue';
import { DialogPlugin } from 'tdesign-vue-next/es/dialog';
import MessagePlugin from '@/utils/message';
import { api } from '../../stores/auth';
import {
  fetchAllAdminFiles,
  createFileVerifyTask,
  fetchActiveFileVerifyTask,
  fetchFileVerifyTask,
  cleanupStalePaths,
  type AdminFileItem,
  type FileVerifyTask,
  type StalePathCleanupResult,
} from '../../api/admin-files';
import { formatSize, formatDate } from '@/utils/format';
import { getErrorMessage, getDownloadErrorMessage } from '../../utils/error';
import { useDownloadsStore } from '../../stores/downloads';
import { useMobile } from '../../composables/useMobile';
import ThumbnailImg from '../../components/ThumbnailImg.vue';
import SelectionContextMenu, { type SelectionMenuAction } from '../../components/file/SelectionContextMenu.vue';

const files = ref<AdminFileItem[]>([]);
const uploaders = ref<{ id: string; email: string }[]>([]);
const total = ref(0);
const searchFile = ref('');
const filterUploader = ref('');
const selectedRows = ref<string[]>([]);
const batchDownloading = ref(false);
const downloads = useDownloadsStore();
const adminMenu = reactive({
  visible: false,
  x: 0,
  y: 0,
  count: 0,
  actions: [] as SelectionMenuAction[],
});
const sortBy = ref<string>('');
const sortOrder = ref<string>('');

const isMobile = useMobile();

// 移动端多选模式（G14-18）：进入多选后卡片显示勾选框并支持批量删除
const mobileSelectMode = ref(false);
function isSelected(id: string): boolean {
  return selectedRows.value.includes(id);
}
function toggleRowSelect(id: string) {
  const idx = selectedRows.value.indexOf(id);
  if (idx >= 0) {
    selectedRows.value.splice(idx, 1);
  } else {
    selectedRows.value.push(id);
  }
}
function toggleMobileSelect() {
  mobileSelectMode.value = !mobileSelectMode.value;
  if (!mobileSelectMode.value) {
    selectedRows.value = [];
  }
}

// 有界服务端分页：仅保留当前页数据，避免全量累积导致 DOM/缩略图线性增长（G14-03）
const currentPage = ref(1);
const pageSize = ref(20);
const loading = ref(false);
const pagination = reactive({
  current: 1,
  pageSize: 20,
  total: 0,
  showJumper: true,
  pageSizeOptions: [10, 20, 50],
});

const columns = [
  { colKey: 'row-select', type: 'multiple' as const, width: '50' },
  { colKey: 'uploader', title: '上传者', width: '160', sorter: true },
  { colKey: 'filename', title: '文件名', width: '280', ellipsis: true, sorter: true },
  { colKey: 'size', title: '大小', width: '100' },
  { colKey: 'accessType', title: '访问权限', width: '110' },
  { colKey: 'createdAt', title: '上传时间', width: '170', sorter: true },
  { colKey: 'operations', title: '操作', width: '180' },
];

function getRowClassName({ row }: { row: AdminFileItem }) {
  return row.isDeleted ? 'row-deleted' : '';
}

/** 提取上传者列表 */
function extractUploaders(fileList: AdminFileItem[]) {
  const uploaderMap = new Map<string, { id: string; email: string }>();
  fileList.forEach(f => {
    if (f.uploader && !uploaderMap.has(f.uploader.id)) {
      uploaderMap.set(f.uploader.id, f.uploader);
    }
  });
  // 合并现有上传者（跨页累积，供筛选下拉使用）
  const existing = new Map(uploaders.value.map(u => [u.id, u]));
  uploaderMap.forEach((v, k) => existing.set(k, v));
  uploaders.value = Array.from(existing.values());
}

/** 按页获取系统全部文件。 */
async function fetchAdminPage(pageNum: number, signal?: AbortSignal): Promise<{ files: AdminFileItem[]; total: number }> {
  const sortField = sortBy.value === 'uploader' ? 'uploader.email' : sortBy.value;
  return fetchAllAdminFiles({
    page: pageNum,
    limit: pageSize.value,
    keyword: searchFile.value || undefined,
    userId: filterUploader.value || undefined,
    sortBy: sortField || undefined,
    sortOrder: sortOrder.value || undefined,
    signal,
  });
}

/** 加载指定页（有界分页：仅保留当前页数据） */
async function loadPage(pageNum: number) {
  if (loading.value) return;
  selectedRows.value = [];
  loading.value = true;
  try {
    const result = await fetchAdminPage(pageNum);
    files.value = result.files;
    total.value = result.total;
    currentPage.value = pageNum;
    pagination.current = pageNum;
    pagination.pageSize = pageSize.value;
    pagination.total = result.total;
    // 页越界防护：当前页已无数据且非首页时回退到最后一页
    if (result.files.length === 0 && pageNum > 1) {
      const lastPage = Math.max(1, Math.ceil(result.total / pageSize.value));
      if (lastPage < pageNum) {
        await loadPage(lastPage);
        return;
      }
    }
    extractUploaders(result.files);
  } catch (error) {
    MessagePlugin.error(getErrorMessage(error) || '加载文件列表失败');
  } finally {
    loading.value = false;
  }
}

/** 初始加载 / 重置加载 */
async function loadInitialFiles() {
  selectedRows.value = [];
  await loadPage(1);
}

/** 刷新列表（操作后调用） */
async function refreshList() {
  await loadPage(currentPage.value);
}

/** 分页切换 */
function onPageChange(pageInfo: { current: number; pageSize: number }) {
  if (pageInfo.pageSize !== pageSize.value) {
    pageSize.value = pageInfo.pageSize;
    loadPage(1);
    return;
  }
  loadPage(pageInfo.current);
}

/** 管理员删除文件（7天冷静期，再次点击强制删除） */
function deleteFile(row: AdminFileItem) {
  const isFirstDelete = !row.isDeleted;
  const message = isFirstDelete
    ? `确定要删除文件 "${row.originalName}" 吗？文件将进入 7 天冷静期。`
    : `文件 "${row.originalName}" 已处于待删除状态，再次确认将立即永久删除！`;

  const confirmDialog = DialogPlugin.confirm({
    header: '删除文件',
    body: message,
    theme: 'warning',
    confirmBtn: '确定',
    cancelBtn: '取消',
    onConfirm: async () => {
      try {
        const result = await api.delete(`/admin/files/${row.id}`);
        const msg = result.data?.message || '删除成功';
        MessagePlugin.success(msg);
        // 就地更新行状态（进入冷静期），保留滚动位置（G14-17）
        patchRow(row.id, { isDeleted: true, deleteRequestedAt: new Date().toISOString() });
      } catch (error: unknown) {
        MessagePlugin.error(getErrorMessage(error));
      }
      confirmDialog.destroy();
    },
    onClose: () => confirmDialog.destroy(),
  });
}

/**
 * 就地更新行状态（G14-17）：操作成功后直接更新当前页对应行，避免整页 refreshList 丢滚动位置。
 * @param id 文件 id
 * @param patch 应用到该行的字段
 */
function patchRow(id: string, patch: Partial<AdminFileItem>) {
  const idx = files.value.findIndex((f) => f.id === id);
  if (idx >= 0) {
    files.value[idx] = { ...files.value[idx], ...patch };
  }
}

/** 恢复已删除文件 */
async function restoreFile(id: string) {
  try {
    await api.post(`/files/${id}/restore`);
    MessagePlugin.success('文件已恢复');
    // 就地更新行状态，保留滚动位置（G14-17）
    patchRow(id, { isDeleted: false, deletedByAdmin: false, deleteRequestedAt: null });
  } catch (error: unknown) {
    MessagePlugin.error(getErrorMessage(error));
  }
}

/** 强制永久删除（管理员第二次确认） */
function forceDeleteFile(row: AdminFileItem) {
  const confirmDialog = DialogPlugin.confirm({
    header: '永久删除文件',
    body: `确定要永久删除文件 "${row.originalName}" 吗？此操作不可恢复！`,
    theme: 'danger',
    confirmBtn: '永久删除',
    cancelBtn: '取消',
    onConfirm: async () => {
      try {
        await api.delete(`/admin/files/${row.id}`);
        MessagePlugin.success('文件已永久删除');
        // 就地移除行，保留滚动位置（G14-17）
        files.value = files.value.filter((f) => f.id !== row.id);
      } catch (error: unknown) {
        MessagePlugin.error(getErrorMessage(error));
      }
      confirmDialog.destroy();
    },
    onClose: () => confirmDialog.destroy(),
  });
}

function openAdminMenu(event: MouseEvent, file: AdminFileItem) {
  if (file.isDeleted) return;
  if (!(selectedRows.value.includes(file.id) && selectedRows.value.length > 1)) {
    selectedRows.value = [file.id];
  }
  adminMenu.count = selectedRows.value.length;
  adminMenu.x = event.clientX;
  adminMenu.y = event.clientY;
  adminMenu.actions = selectedRows.value.length > 1
    ? [
        { id: 'batch-download', label: '下载所选' },
        { id: 'batch-delete', label: '批量删除', danger: true },
      ]
    : [{ id: 'batch-download', label: '下载' }];
  adminMenu.visible = true;
}

async function onAdminMenuAction(action: string) {
  if (action === 'batch-download') await downloadSelected();
  if (action === 'batch-delete') batchDelete();
}

async function downloadSelected() {
  if (batchDownloading.value) return;
  const readyFiles = files.value.filter(file =>
    selectedRows.value.includes(file.id) && !file.isDeleted && (!file.status || file.status === 'ready'),
  );
  if (readyFiles.length === 0) {
    MessagePlugin.warning('当前没有已就绪且可下载的选中文件');
    return;
  }
  batchDownloading.value = true;
  try {
    await downloads.requestBatch(
      readyFiles.map(file => ({
        fileId: file.id,
        fileName: file.originalName,
        size: Number(file.size),
      })),
      { kind: 'user' },
    );
  } catch (error: unknown) {
    MessagePlugin.error(getDownloadErrorMessage(error) ?? getErrorMessage(error));
  } finally {
    batchDownloading.value = false;
  }
}

function batchDelete() {
  if (selectedRows.value.length === 0) {
    MessagePlugin.warning('请先选择要删除的文件');
    return;
  }
  const count = selectedRows.value.length;
  const confirmDialog = DialogPlugin.confirm({
    header: '批量删除文件',
    body: `确定要批量删除选中的 ${count} 个文件吗？文件将进入 7 天冷静期。`,
    theme: 'warning',
    confirmBtn: '批量删除',
    cancelBtn: '取消',
    onConfirm: async () => {
      try {
        await api.post('/admin/files/batch-delete', { ids: selectedRows.value });
        MessagePlugin.success('批量删除成功（已进入 7 天冷静期）');
        selectedRows.value = [];
        refreshList();
      } catch (error: unknown) {
        MessagePlugin.error(getErrorMessage(error));
      }
      confirmDialog.destroy();
    },
    onClose: () => confirmDialog.destroy(),
  });
}

function handleSortChange(sortInfo: { sortBy: string; descending: boolean } | { sortBy: string; descending: boolean }[]) {
  const info = Array.isArray(sortInfo) ? sortInfo[0] : sortInfo;
  if (!info) return;
  sortBy.value = info.sortBy;
  sortOrder.value = info.descending ? 'DESC' : 'ASC';
  loadInitialFiles();
}

/** 体检确认弹窗可见性 */
const verifyDialogVisible = ref(false);

/** 体检结果弹窗状态 */
const verifyResultVisible = ref(false);
const verifyResultHeader = ref('');
const verifyResultLines = ref<string[]>([]);
const verifyResultApplied = ref(false);

/** 是否正在创建体检任务（按钮 loading，仅至创建请求完成） */
const verifyRunning = ref(false);

/** 体检进度弹窗状态 */
const verifyProgressVisible = ref(false);
const verifyTask = ref<FileVerifyTask | null>(null);

/** 轮询定时器与在途请求控制器 */
let verifyPollTimer: ReturnType<typeof setInterval> | null = null;
let verifyPollAbortController: AbortController | null = null;
let verifyPageHidden = false;

/** 打开体检确认弹窗 */
function openVerifyDialog() {
  verifyDialogVisible.value = true;
}

/** 状态中文文案 */
const verifyStatusText = computed(() => {
  switch (verifyTask.value?.status) {
    case 'queued': return '排队中';
    case 'running': return '执行中';
    case 'completed': return '已完成';
    case 'failed': return '失败';
    default: return '未知';
  }
});

/** 已处理文本（totalCandidates 为 0 时显示等待开始） */
const verifyProcessedText = computed(() => {
  const t = verifyTask.value;
  if (!t) return '等待开始…';
  return t.totalCandidates > 0 ? `${t.processed} / ${t.totalCandidates}` : '等待开始…';
});

/** 进度百分比（0~100，后端已算好） */
const verifyProgress = computed(() => verifyTask.value?.progress ?? 0);

/** 执行文件体检：创建任务后立即返回，进入进度跟踪 */
async function runVerify(mode: 'dry-run' | 'apply') {
  if (verifyRunning.value) return;
  verifyRunning.value = true;
  try {
    const { task, isNewTask } = await createFileVerifyTask({ mode });
    verifyDialogVisible.value = false;
    if (!isNewTask) {
      MessagePlugin.info('已有体检任务正在进行，将跟踪当前任务');
    }
    startVerifyTracking(task);
  } catch (error) {
    MessagePlugin.error(getErrorMessage(error) || '体检请求失败');
  } finally {
    verifyRunning.value = false;
  }
}

/** 进入进度跟踪状态（从创建结果或刷新恢复进入） */
function startVerifyTracking(task: FileVerifyTask) {
  stopVerifyPolling();
  verifyTask.value = task;
  verifyProgressVisible.value = true;
  pollVerifyTask();
}

/** 停止轮询并 abort 在途请求 */
function stopVerifyPolling() {
  if (verifyPollTimer) {
    clearInterval(verifyPollTimer);
    verifyPollTimer = null;
  }
  if (verifyPollAbortController) {
    verifyPollAbortController.abort();
    verifyPollAbortController = null;
  }
}

/** 轮询体检任务进度 */
function pollVerifyTask() {
  const taskId = verifyTask.value?.taskId;
  if (!taskId) return;
  void fetchVerifyOnce(taskId);
  if (!verifyPollTimer) {
    verifyPollTimer = setInterval(() => {
      if (verifyPageHidden) return; // 页面隐藏时暂停轮询
      void fetchVerifyOnce(taskId);
    }, 1500);
  }
}

/** 发起一次轮询请求并处理结果 */
async function fetchVerifyOnce(taskId: string) {
  if (verifyPollAbortController) {
    verifyPollAbortController.abort();
  }
  const controller = new AbortController();
  verifyPollAbortController = controller;
  try {
    const task = await fetchFileVerifyTask(taskId, controller.signal);
    verifyPollAbortController = null;
    // 竞态防护：若期间已停止跟踪，丢弃结果
    if (verifyTask.value?.taskId !== taskId) return;
    verifyTask.value = task;
    if (task.status === 'completed' || task.status === 'failed') {
      stopVerifyPolling();
      handleVerifyTerminal(task);
    }
  } catch (error) {
    const canceled =
      (error as { code?: string })?.code === 'ERR_CANCELED' ||
      (error instanceof Error && error.name === 'AbortError');
    if (canceled) return;
    // 轮询失败不打断用户，静默继续，终态由后续轮询补齐
  }
}

/** 处理体检终态 */
function handleVerifyTerminal(task: FileVerifyTask) {
  verifyProgressVisible.value = false;
  if (task.status === 'failed') {
    MessagePlugin.error(task.errorSummary || '体检任务失败');
    return;
  }
  // completed
  showVerifyResult(task.mode, task);
}

/** 展示体检统计结果 */
function showVerifyResult(mode: 'dry-run' | 'apply', task: FileVerifyTask) {
  const isApply = mode === 'apply';
  const lines = [
    `模式：${isApply ? '执行修复（apply）' : '仅预览统计（dry-run）'}`,
    `本次检查候选：${task.totalCandidates} 个`,
    `已校验：${task.processed}`,
    `有效：${task.valid}`,
    `永久失效：${task.invalid}`,
    `缺少 file_id：${task.emptyFileId}`,
    `暂时性失败（未修改）：${task.temporaryFailure}`,
    `大小不一致（仅报告）：${task.sizeMismatch}`,
  ];
  if (isApply) {
    lines.push(`已标记 error：${task.markedError}`);
    lines.push(`已回填路径：${task.backfilled}`);
  }
  verifyResultHeader.value = isApply ? '体检完成（已应用修复）' : '体检预览结果';
  verifyResultLines.value = lines;
  verifyResultApplied.value = isApply;
  verifyResultVisible.value = true;
}

/** 关闭结果弹窗，apply 后刷新列表 */
function closeVerifyResult() {
  verifyResultVisible.value = false;
  if (verifyResultApplied.value) refreshList();
}

/** 页面可见性变化：隐藏时暂停轮询，恢复时继续 */
function handleVisibilityChange() {
  verifyPageHidden = document.hidden;
}

onMounted(() => {
  loadInitialFiles();
  // 刷新恢复：存在进行中的活动任务时自动进入进度跟踪
  fetchActiveFileVerifyTask()
    .then((task) => {
      if (task && (task.status === 'queued' || task.status === 'running')) {
        startVerifyTracking(task);
      }
    })
    .catch(() => {
      // 刷新恢复失败不打扰用户
    });
  document.addEventListener('visibilitychange', handleVisibilityChange);
});

onUnmounted(() => {
  stopVerifyPolling();
  document.removeEventListener('visibilitychange', handleVisibilityChange);
});

// ==================== 存量旧路径清理 ====================

/** 清理确认弹窗可见性 */
const cleanupDialogVisible = ref(false);

/** 清理结果弹窗状态 */
const cleanupResultVisible = ref(false);
const cleanupResultHeader = ref('');
const cleanupResultLines = ref<string[]>([]);
const cleanupResultApplied = ref(false);

/** 是否正在执行清理请求（防重复提交） */
const cleanupRunning = ref(false);

/** 打开清理确认弹窗 */
function openCleanupDialog() {
  cleanupDialogVisible.value = true;
}

/** 执行存量旧路径清理：dry-run 统计 / apply 清空 */
async function runCleanup(mode: 'dry-run' | 'apply') {
  if (cleanupRunning.value) return;
  // apply 为破坏性操作，二次确认
  if (mode === 'apply') {
    const confirmDialog = DialogPlugin.confirm({
      header: '确认清空旧路径',
      body: '确定要清空所有以 /data/cb/tgtc-beta/ 开头的旧 telegramFilePath 吗？此操作仅清空路径字段，不影响文件状态。',
      theme: 'danger',
      confirmBtn: '确认清空',
      cancelBtn: '取消',
      onConfirm: () => {
        confirmDialog.destroy();
        void doCleanup(mode);
      },
      onClose: () => confirmDialog.destroy(),
    });
    return;
  }
  await doCleanup(mode);
}

/** 实际发起清理请求 */
async function doCleanup(mode: 'dry-run' | 'apply') {
  if (cleanupRunning.value) return;
  cleanupRunning.value = true;
  try {
    const result: StalePathCleanupResult = await cleanupStalePaths(mode);
    cleanupDialogVisible.value = false;
    showCleanupResult(result);
  } catch (error) {
    MessagePlugin.error(getErrorMessage(error) || '清理请求失败');
  } finally {
    cleanupRunning.value = false;
  }
}

/** 展示清理统计结果 */
function showCleanupResult(result: StalePathCleanupResult) {
  const isApply = result.mode === 'apply';
  const lines = isApply
    ? [`apply：已清空 ${result.updated} 条旧路径。`, `本次命中 ${result.matched} 条旧路径（幂等，重复执行将命中 0 条）。`]
    : [`dry-run：命中 ${result.matched} 条旧路径，将清空为 NULL（不修改状态）。`];
  cleanupResultHeader.value = isApply ? '清理完成' : '预览统计';
  cleanupResultLines.value = lines;
  cleanupResultApplied.value = isApply;
  cleanupResultVisible.value = true;
}

/** 关闭清理结果弹窗，apply 后刷新列表 */
function closeCleanupResult() {
  cleanupResultVisible.value = false;
  if (cleanupResultApplied.value) refreshList();
}
</script>

<style scoped>
.admin-toolbar {
  display: flex;
  justify-content: space-between;
  margin-bottom: 16px;
  flex-wrap: wrap;
  gap: 12px;
}

.admin-toolbar-actions {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
}

.file-admin-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  min-inline-size: 0;
  max-inline-size: 100%;
}

.filter-search {
  width: min(100%, 250px);
}

.filter-uploader {
  width: min(100%, 200px);
}

.uploader-email {
  font-size: 13px;
}

.filename-cell {
  display: flex;
  align-items: center;
  gap: 12px;
}

.filename-tags {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.inaccessible-label {
  color: var(--text-disabled);
  font-size: 12px;
}

.deleted-at-hint {
  font-size: 11px;
  color: var(--color-warning);
  margin-top: 2px;
}

.deleted-name {
  text-decoration: line-through;
  opacity: 0.6;
}

:deep(.row-deleted) {
  background: var(--color-bg-elevated);
  opacity: 0.85;
}

.mobile-file-admin-card {
  background: var(--workspace-canvas);
  border: 1px solid var(--workspace-border);
  border-radius: var(--radius-md);
  padding: 12px;
  margin-bottom: 10px;
  overflow-wrap: anywhere;
}

/* 多选模式下选中态高亮（G14-18） */
.mobile-file-admin-card.mobile-card-selected {
  border-color: var(--workspace-accent);
  background: var(--workspace-selected);
}

.mobile-card-main {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}

.mobile-select-checkbox {
  margin-top: 10px;
}

.mobile-file-info {
  flex: 1;
  min-width: 0;
}

.mobile-file-title {
  font-weight: 500;
  word-break: break-all;
  font-size: 14px;
}

.mobile-file-meta {
  font-size: 12px;
  color: var(--text-secondary);
  margin-top: 2px;
}

.mobile-file-tags {
  display: flex;
  gap: 4px;
  margin-top: 4px;
  flex-wrap: wrap;
}

.mobile-file-actions {
  display: flex;
  gap: 4px;
  margin-top: 8px;
  flex-wrap: wrap;
  border-top: 1px solid var(--workspace-border);
  padding-top: 8px;
}

.mobile-pagination {
  margin-top: 12px;
  display: flex;
  justify-content: center;
}

.dialog-body-stack {
  display: flex;
  flex-direction: column;
  gap: 12px;
  color: var(--text-secondary);
  font-size: 14px;
}

.dialog-warn-text {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  color: var(--color-warning);
  font-weight: 500;
}

.dialog-warn-icon {
  flex-shrink: 0;
  margin-top: 2px;
}

.dialog-action-row {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}

.dialog-action-row :deep(.t-button) {
  flex: 1;
}

.dialog-result-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 14px;
}

.progress-body-stack {
  display: flex;
  flex-direction: column;
  gap: 16px;
  font-size: 14px;
}

.progress-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.progress-status {
  font-weight: 500;
}

.progress-muted {
  color: var(--text-secondary);
}

.progress-stats-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 6px;
  color: var(--text-secondary);
}

.inline-path-code {
  background: var(--workspace-canvas);
  padding: 1px 4px;
  border-radius: var(--radius-sm);
}
</style>
