import api from './client';

/** 下载任务状态：pending 延迟激活；queued 排队；streamable 可交给浏览器 */
export type DownloadTaskStatus = 'pending' | 'queued' | 'streamable' | 'cancelled' | 'expired';

export type DownloadQueueReason = 'disk' | 'upstream' | 'server_load';
export type DownloadTaskMode = 'cache' | 'direct';
export type DownloadTaskContext = { kind: 'user' } | { kind: 'share'; token: string };

export function downloadContextKey(context: DownloadTaskContext): string {
  return context.kind === 'user' ? 'user' : `share:${context.token}`;
}

export interface DownloadTaskView {
  taskId: string;
  status: DownloadTaskStatus;
  queueReason?: DownloadQueueReason;
  queuePosition?: number;
  retryAfterMs?: number;
  expectedSize: number;
  downloadUrl?: string;
  ticket?: string;
  ticketExpiresAt?: string;
  mode?: DownloadTaskMode;
  expiresAt: string;
  errorCode?: string;
  message?: string;
}

export interface DownloadBatchItemView {
  fileId: string;
  fileName?: string;
  size?: number;
  taskId?: string;
  status: string;
  errorCode?: string;
  message?: string;
}

export interface DownloadBatchView {
  batchId: string | null;
  items: DownloadBatchItemView[];
}

function batchPath(context: DownloadTaskContext): string {
  return context.kind === 'user'
    ? '/files/download-tasks/batch'
    : `/s/${encodeURIComponent(context.token)}/download-tasks/batch`;
}

function taskPath(context: DownloadTaskContext, taskId: string): string {
  return context.kind === 'user'
    ? `/download-tasks/${encodeURIComponent(taskId)}`
    : `/s/${encodeURIComponent(context.token)}/download-tasks/${encodeURIComponent(taskId)}`;
}

export async function createDownloadTask(
  fileId: string,
  params?: { nocache?: boolean },
  _context: DownloadTaskContext = { kind: 'user' },
): Promise<DownloadTaskView> {
  const res = await api.post(`/files/${encodeURIComponent(fileId)}/download-tasks`, params ?? {});
  return res.data?.data;
}

export async function createDownloadBatch(
  fileIds: string[],
  params?: { nocache?: boolean },
  context: DownloadTaskContext = { kind: 'user' },
): Promise<DownloadBatchView> {
  const res = await api.post(batchPath(context), { fileIds, ...(params ?? {}) }, { timeout: 0 });
  return res.data?.data;
}

export async function activateDownloadTask(
  taskId: string,
  context: DownloadTaskContext = { kind: 'user' },
): Promise<DownloadTaskView> {
  const path = context.kind === 'user'
    ? `/download-tasks/${encodeURIComponent(taskId)}/activate`
    : `/s/${encodeURIComponent(context.token)}/download-tasks/${encodeURIComponent(taskId)}/activate`;
  const res = await api.post(path, {});
  return res.data?.data;
}

export async function fetchDownloadTask(
  taskId: string,
  context: DownloadTaskContext = { kind: 'user' },
): Promise<DownloadTaskView> {
  const res = await api.get(taskPath(context, taskId));
  return res.data?.data;
}

export async function cancelDownloadTask(
  taskId: string,
  context: DownloadTaskContext = { kind: 'user' },
): Promise<DownloadTaskView> {
  const res = await api.delete(taskPath(context, taskId));
  return res.data?.data;
}
