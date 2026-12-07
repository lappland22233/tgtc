import { Worker } from 'worker_threads';
import * as os from 'os';
import * as bcrypt from 'bcryptjs';

/**
 * C-12：bcryptjs 是纯 JS 实现，12 轮约 250ms 纯 CPU。
 * 登录、改密、分享密码校验都在主线程跑它，期间整个事件循环停摆——
 * 一个受保护分享的并发校验足以拖垮所有其他请求的延迟。
 *
 * 这里把哈希/比对放进 worker_threads 池：算法与输出与 bcryptjs 完全一致
 * （同一个库，只是换了执行线程），因此既有哈希无需迁移。
 *
 * 池是进程级共享资源（与连接池同性质），故为模块单例而非注入服务。
 */

const POOL_SIZE = Math.max(1, Math.min(4, (os.cpus()?.length ?? 2) - 1));
/** 空闲 worker 自毁时限：服务器保持热池，测试/短任务进程可自然退出 */
const IDLE_MS = 5_000;
/** 单个任务超时：worker 卡死时不能把登录永久挂住 */
const JOB_TIMEOUT_MS = 30_000;

const WORKER_SOURCE = `
const { parentPort, workerData } = require('worker_threads');
const bcrypt = require(workerData.bcryptPath);
parentPort.on('message', async (job) => {
  try {
    const result = job.op === 'hash'
      ? await bcrypt.hash(job.plain, job.rounds)
      : await bcrypt.compare(job.plain, job.hash);
    parentPort.postMessage({ id: job.id, result });
  } catch (error) {
    parentPort.postMessage({ id: job.id, error: (error && error.message) || String(error) });
  }
});
`;

interface Job {
  id: number;
  op: 'hash' | 'compare';
  plain: string;
  rounds?: number;
  hash?: string;
  resolve: (value: never) => void;
  reject: (error: Error) => void;
}

interface Slot {
  worker: Worker;
  idleTimer: NodeJS.Timeout | null;
  job: Job | null;
  timeout: NodeJS.Timeout | null;
}

const slots = new Set<Slot>();
const idleSlots: Slot[] = [];
const queue: Job[] = [];
let nextId = 1;
/** worker 不可用（受限运行环境）时退回主线程，绝不因此让认证不可用 */
let workerUnavailable = false;

function disposeSlot(slot: Slot): void {
  if (slot.idleTimer) clearTimeout(slot.idleTimer);
  if (slot.timeout) clearTimeout(slot.timeout);
  slot.idleTimer = null;
  slot.timeout = null;
  const idx = idleSlots.indexOf(slot);
  if (idx >= 0) idleSlots.splice(idx, 1);
  slots.delete(slot);
  void slot.worker.terminate();
}

function createSlot(): Slot | null {
  try {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { bcryptPath: require.resolve('bcryptjs') },
    });
    const slot: Slot = { worker, idleTimer: null, job: null, timeout: null };
    worker.on('message', (msg: { id: number; result?: unknown; error?: string }) => {
      const job = slot.job;
      if (!job || job.id !== msg.id) return;
      if (slot.timeout) clearTimeout(slot.timeout);
      slot.timeout = null;
      slot.job = null;
      if (msg.error) job.reject(new Error(msg.error));
      else job.resolve(msg.result as never);
      releaseSlot(slot);
    });
    worker.on('error', (error: Error) => {
      const job = slot.job;
      disposeSlot(slot);
      if (job) job.reject(error);
      drain();
    });
    slots.add(slot);
    return slot;
  } catch {
    workerUnavailable = true;
    return null;
  }
}

function releaseSlot(slot: Slot): void {
  const next = queue.shift();
  if (next) {
    dispatch(slot, next);
    return;
  }
  idleSlots.push(slot);
  slot.idleTimer = setTimeout(() => disposeSlot(slot), IDLE_MS);
  slot.idleTimer.unref?.();
}

function dispatch(slot: Slot, job: Job): void {
  if (slot.idleTimer) clearTimeout(slot.idleTimer);
  slot.idleTimer = null;
  slot.job = job;
  slot.timeout = setTimeout(() => {
    disposeSlot(slot);
    job.reject(new Error('bcrypt worker 超时'));
    drain();
  }, JOB_TIMEOUT_MS);
  slot.timeout.unref?.();
  slot.worker.postMessage({ id: job.id, op: job.op, plain: job.plain, rounds: job.rounds, hash: job.hash });
}

function drain(): void {
  while (queue.length > 0) {
    let slot = idleSlots.pop() ?? null;
    if (slot?.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
    if (!slot) {
      if (slots.size >= POOL_SIZE) return;
      slot = createSlot();
      if (!slot) {
        // 运行环境不支持 worker：把排队任务全部退回主线程执行
        const pending = queue.splice(0);
        for (const job of pending) void runInline(job);
        return;
      }
    }
    dispatch(slot, queue.shift()!);
  }
}

async function runInline(job: Job): Promise<void> {
  try {
    const result = job.op === 'hash'
      ? await bcrypt.hash(job.plain, job.rounds!)
      : await bcrypt.compare(job.plain, job.hash!);
    job.resolve(result as never);
  } catch (error) {
    job.reject(error as Error);
  }
}

function submit<T>(payload: Omit<Job, 'id' | 'resolve' | 'reject'>): Promise<T> {
  if (workerUnavailable) {
    return new Promise<T>((resolve, reject) => {
      void runInline({ ...payload, id: 0, resolve: resolve as never, reject });
    });
  }
  return new Promise<T>((resolve, reject) => {
    queue.push({ ...payload, id: nextId++, resolve: resolve as never, reject });
    drain();
  });
}

export function hashPassword(plain: string, rounds: number): Promise<string> {
  return submit<string>({ op: 'hash', plain, rounds });
}

export function comparePassword(plain: string, hash: string): Promise<boolean> {
  return submit<boolean>({ op: 'compare', plain, hash });
}

/** 进程退出时终止全部 worker（空闲自毁之外的显式收尾） */
export function shutdownBcryptPool(): void {
  for (const slot of Array.from(slots)) disposeSlot(slot);
  queue.length = 0;
}