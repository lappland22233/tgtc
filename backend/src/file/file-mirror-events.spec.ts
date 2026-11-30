import 'reflect-metadata';
import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * A-06：file 域与 mirror 域改为事件解耦——file 发事件、mirror 订阅。
 * 守卫两侧：file 域不得再 import 镜像服务；mirror 侧必须真的挂上对应订阅。
 * 少任何一半都会变成「事件发出去没人听」的静默失效。
 */
describe('file → mirror 事件解耦（A-06）', () => {
  const read = (p: string) => readFileSync(join(__dirname, p), 'utf8');

  it.each(['file.service.ts', 'file-source-router.service.ts'])('%s 不再 import 镜像服务', (name) => {
    const src = read(name);
    expect(src).not.toMatch(/from '\.\.\/telegram-mirror\/telegram-mirror-(lazy-)?trigger\.service'/);
  });

  it('FileService 发 file.committed，源路由发 file.mirror.lazy', () => {
    expect(read('file.service.ts')).toContain("emitAsync('file.committed'");
    expect(read('file-source-router.service.ts')).toContain("emit('file.mirror.lazy'");
  });

  it('镜像触发服务订阅 file.committed', () => {
    const src = read('../telegram-mirror/telegram-mirror-trigger.service.ts');
    expect(src).toContain("@OnEvent('file.committed')");
    expect(src).toContain('onFileCommittedEvent');
  });

  it('懒触发服务订阅 file.mirror.lazy', () => {
    const src = read('../telegram-mirror/telegram-mirror-lazy-trigger.service.ts');
    expect(src).toContain("@OnEvent('file.mirror.lazy')");
    expect(src).toContain('onLazyMirrorEvent');
  });
});
