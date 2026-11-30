import * as bcrypt from 'bcryptjs';
import { hashPassword, comparePassword, shutdownBcryptPool } from './bcrypt-pool';

/**
 * C-12：bcrypt 移出主线程。算法与输出必须与 bcryptjs 逐字节兼容
 * （既有哈希不迁移），且并发任务不得互相串结果。
 * 用 4 轮降低用例耗时——轮数只影响耗时，不影响这里的契约。
 */
describe('bcrypt worker 池（C-12）', () => {
  afterAll(() => {
    shutdownBcryptPool();
  });

  it('池内哈希可被 bcryptjs 直接校验（输出兼容，既有哈希无需迁移）', async () => {
    const hash = await hashPassword('s3cret-pass', 4);
    expect(hash).toMatch(/^\$2[aby]\$/);
    expect(await bcrypt.compare('s3cret-pass', hash)).toBe(true);
    expect(await bcrypt.compare('wrong', hash)).toBe(false);
  });

  it('池内比对能校验 bcryptjs 生成的既有哈希', async () => {
    const hash = await bcrypt.hash('legacy-pass', 4);
    expect(await comparePassword('legacy-pass', hash)).toBe(true);
    expect(await comparePassword('nope', hash)).toBe(false);
  });

  it('并发超过池容量时排队执行，结果与各自输入一一对应', async () => {
    const inputs = Array.from({ length: 12 }, (_, i) => `pass-${i}`);
    const hashes = await Promise.all(inputs.map((p) => hashPassword(p, 4)));
    const checks = await Promise.all(hashes.map((h, i) => comparePassword(inputs[i], h)));
    expect(checks.every(Boolean)).toBe(true);

    // 交叉比对必须全部失败：证明结果没有串到别的任务上
    const crossed = await Promise.all(hashes.map((h, i) => comparePassword(inputs[(i + 1) % inputs.length], h)));
    expect(crossed.some(Boolean)).toBe(false);
  });

  it('同一密码两次哈希得到不同盐值，但都可校验', async () => {
    const [a, b] = await Promise.all([hashPassword('same', 4), hashPassword('same', 4)]);
    expect(a).not.toBe(b);
    expect(await comparePassword('same', a)).toBe(true);
    expect(await comparePassword('same', b)).toBe(true);
  });

  it('非法哈希格式返回 false 而不是抛错（与 bcryptjs 行为一致）', async () => {
    expect(await comparePassword('x', 'not-a-bcrypt-hash')).toBe(false);
  });

  it('shutdown 后仍可继续工作（池按需重建）', async () => {
    shutdownBcryptPool();
    const hash = await hashPassword('after-shutdown', 4);
    expect(await comparePassword('after-shutdown', hash)).toBe(true);
  });
});