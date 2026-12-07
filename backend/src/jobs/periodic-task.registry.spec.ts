import { PeriodicTaskRegistry } from './periodic-task.registry';

/**
 * A-09：进程内周期任务的统一注册点。核心不变量是「异常不外溢、重入不叠加、
 * 停止后不再触发」，以及供运维观测判停摆的成功时刻记录。
 */
describe('PeriodicTaskRegistry（A-09）', () => {
  let registry: PeriodicTaskRegistry;

  beforeEach(() => {
    jest.useFakeTimers();
    registry = new PeriodicTaskRegistry();
  });

  afterEach(() => {
    registry.onApplicationShutdown();
    jest.useRealTimers();
  });

  it('按周期驱动回调，并记录成功时刻', async () => {
    const fn = jest.fn();
    registry.register('t', 1000, fn);
    expect(registry.snapshot()[0]).toMatchObject({ name: 't', intervalMs: 1000, lastSuccessAt: null });

    await jest.advanceTimersByTimeAsync(1000);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(registry.snapshot()[0].lastSuccessAt).not.toBeNull();

    await jest.advanceTimersByTimeAsync(2000);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('同名重复注册幂等，不产生第二个定时器', async () => {
    const first = jest.fn();
    const second = jest.fn();
    registry.register('t', 1000, first);
    registry.register('t', 1000, second);
    expect(registry.snapshot()).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1000);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  });

  it('回调抛错被吞掉并计数，下一轮照常执行', async () => {
    const fn = jest.fn()
      .mockImplementationOnce(() => { throw new Error('boom'); })
      .mockImplementation(() => {});
    registry.register('t', 1000, fn);

    await jest.advanceTimersByTimeAsync(1000);
    expect(registry.snapshot()[0]).toMatchObject({ consecutiveFailures: 1, lastError: 'boom', lastSuccessAt: null });

    await jest.advanceTimersByTimeAsync(1000);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(registry.snapshot()[0]).toMatchObject({ consecutiveFailures: 0, lastError: null });
    expect(registry.snapshot()[0].lastSuccessAt).not.toBeNull();
  });

  it('异步回调未跑完时跳过本轮（重入保护）', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fn = jest.fn(() => gate);
    registry.register('t', 1000, fn);

    await jest.advanceTimersByTimeAsync(1000);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(registry.snapshot()[0].running).toBe(true);

    await jest.advanceTimersByTimeAsync(3000);
    expect(fn).toHaveBeenCalledTimes(1);

    release();
    await jest.advanceTimersByTimeAsync(1000);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(registry.snapshot()[0].running).toBe(false);
  });

  it('连续失败累计到停摆判据所需的次数', async () => {
    registry.register('t', 1000, () => { throw new Error('down'); });
    await jest.advanceTimersByTimeAsync(3000);
    expect(registry.snapshot()[0].consecutiveFailures).toBe(3);
  });

  it('停止函数与 shutdown 都摘除任务，之后不再触发', async () => {
    const a = jest.fn();
    const b = jest.fn();
    const stopA = registry.register('a', 1000, a);
    registry.register('b', 1000, b);

    stopA();
    expect(registry.snapshot().map((t) => t.name)).toEqual(['b']);
    await jest.advanceTimersByTimeAsync(1000);
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);

    registry.onApplicationShutdown();
    expect(registry.snapshot()).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(5000);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('停止不存在的任务是无操作（幂等）', () => {
    expect(() => registry.stop('nope')).not.toThrow();
  });

  it('定时器 unref，不阻止进程退出', () => {
    const unref = jest.fn();
    const realSetInterval = global.setInterval;
    const spy = jest.spyOn(global, 'setInterval').mockImplementation(((fn: () => void, ms: number) => {
      const timer = realSetInterval(fn, ms);
      return Object.assign(timer, { unref }) as unknown as NodeJS.Timeout;
    }) as typeof setInterval);
    try {
      registry.register('t', 1000, () => {});
      expect(unref).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});