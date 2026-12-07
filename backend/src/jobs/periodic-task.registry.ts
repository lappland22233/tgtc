import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';

export interface PeriodicTaskStatus {
  name: string;
  intervalMs: number;
  /** 最近一次开始执行的时刻；null 表示注册后还没跑过 */
  lastRunAt: number | null;
  /** 最近一次成功完成的时刻；null 表示从未成功 */
  lastSuccessAt: number | null;
  lastError: string | null;
  consecutiveFailures: number;
  running: boolean;
}

interface PeriodicTask extends PeriodicTaskStatus {
  timer: NodeJS.Timeout;
}

/**
 * A-09（单实例口径）：进程内周期任务的统一注册点。
 *
 * ## 为什么不搬进 Bull repeatable
 *
 * 这些任务维护的是**本进程内存状态**（上传任务 Map、下载任务 Map、租约轮询）。
 * 搬到 Bull 会让它们的存活取决于 Redis：Redis 抖动时内存清理反而停摆，
 * 恰好在最需要清理的时候泄漏。故保留 setInterval，只统一注册与失败可见性。
 *
 * ## 提供什么
 *
 * - 统一的重入保护（上一轮未跑完就跳过本轮）与异常捕获，避免未处理拒绝；
 * - 每个任务的 lastRunAt / lastSuccessAt / 连续失败数，供运维观测判定「静默停摆」；
 * - 统一的 unref 与停止入口，调用方不再各自管理 timer 生命周期。
 */
@Injectable()
export class PeriodicTaskRegistry implements OnApplicationShutdown {
  private readonly logger = new Logger(PeriodicTaskRegistry.name);
  private readonly tasks = new Map<string, PeriodicTask>();

  /**
   * 注册周期任务，返回停止函数。同名重复注册视为幂等（返回既有任务的停止函数）。
   * 回调抛错只记录并计数，绝不影响下一轮。
   */
  register(name: string, intervalMs: number, fn: () => unknown): () => void {
    const existing = this.tasks.get(name);
    if (existing) return () => this.stop(name);

    const task: PeriodicTask = {
      name,
      intervalMs,
      lastRunAt: null,
      lastSuccessAt: null,
      lastError: null,
      consecutiveFailures: 0,
      running: false,
      timer: setInterval(() => { void this.run(task, fn); }, intervalMs),
    };
    // 周期任务不应阻止进程退出
    task.timer.unref?.();
    this.tasks.set(name, task);
    return () => this.stop(name);
  }

  private async run(task: PeriodicTask, fn: () => unknown): Promise<void> {
    if (task.running) return;
    task.running = true;
    task.lastRunAt = Date.now();
    try {
      await fn();
      task.lastSuccessAt = Date.now();
      task.lastError = null;
      task.consecutiveFailures = 0;
    } catch (error) {
      task.consecutiveFailures += 1;
      task.lastError = (error as Error)?.message ?? String(error);
      this.logger.warn(`周期任务 ${task.name} 执行失败（连续 ${task.consecutiveFailures} 次）: ${task.lastError}`);
    } finally {
      task.running = false;
    }
  }

  stop(name: string): void {
    const task = this.tasks.get(name);
    if (!task) return;
    clearInterval(task.timer);
    this.tasks.delete(name);
  }

  snapshot(): PeriodicTaskStatus[] {
    return Array.from(this.tasks.values()).map((task) => ({
      name: task.name,
      intervalMs: task.intervalMs,
      lastRunAt: task.lastRunAt,
      lastSuccessAt: task.lastSuccessAt,
      lastError: task.lastError,
      consecutiveFailures: task.consecutiveFailures,
      running: task.running,
    }));
  }

  onApplicationShutdown(): void {
    for (const name of Array.from(this.tasks.keys())) this.stop(name);
  }
}