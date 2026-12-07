import { describe, expect, it } from 'vitest';
import source from './BotOperations.vue?raw';

/**
 * A-28：`:deep()` 只应穿透**子组件内部**，不应穿透本组件模板自己的类。
 *
 * Vue SFC 会给本模板的每个元素打上 scope 属性，因此 `.ops-x[data-v-x]` 与
 * `[data-v-x] .ops-x` 匹配同一批元素——对自有类用 :deep() 纯属多余，
 * 还会把私有设计系统伪装成「穿透第三方组件」。
 *
 * 本守卫按选择器实际目标判定：只由自有 class 组成（含 :is 分组与后代组合）
 * 且不含裸标签/属性选择器的，一律不得再用 :deep()。
 * 含裸标签或属性选择器的（如 `.ops-tabs a`、`[aria-current="page"]`）可能命中
 * 子组件渲染的内部节点，保留 :deep() 是正确的。
 */

function extractDeeps(src: string): string[] {
  const out: string[] = [];
  let i = 0;
  while ((i = src.indexOf(':deep(', i)) >= 0) {
    let j = i + ':deep('.length;
    let depth = 1;
    while (j < src.length && depth > 0) {
      if (src[j] === '(') depth++;
      else if (src[j] === ')') depth--;
      j++;
    }
    out.push(src.slice(i + ':deep('.length, j - 1));
    i = j;
  }
  return out;
}

describe('BotOperations 的 :deep() 使用边界（A-28）', () => {
  const template = source.slice(0, source.indexOf('<script'));
  const style = source.slice(source.indexOf('<style'));
  const ownClasses = new Set([
    ...[...template.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/)).filter(Boolean),
    // 动态 :class 绑定里的字面量同样是本模板自有类
    ...[...template.matchAll(/'(ops-[a-z0-9-]+)'/g)].map((m) => m[1]),
  ]);

  it('模板里确实有自建 ops-* 类（否则本守卫形同虚设）', () => {
    expect([...ownClasses].filter((c) => c.startsWith('ops-')).length).toBeGreaterThan(10);
  });

  it('没有 v-html：本模板元素必然带 scope 属性，去 :deep() 才等价', () => {
    expect(template).not.toContain('v-html');
  });

  it('纯自有 class 的选择器不得再使用 :deep()', () => {
    const offenders = extractDeeps(style).filter((inner) => {
      const rest = inner.replace(/:is\(([^()]*)\)/g, '$1');
      const leftover = rest.replace(/\.[a-zA-Z0-9_-]+/g, '').replace(/[\s,>+~.]/g, '');
      if (/[a-z]/.test(leftover)) return false; // 含裸标签/属性 → 允许穿透
      const cls = [...rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
      return cls.length > 0 && cls.every((c) => ownClasses.has(c));
    });
    expect(offenders).toEqual([]);
  });

  it('已去 :deep() 的自有类选择器仍能在本模板中找到目标', () => {
    // 只看**不含 :deep()** 的规则：含 :deep() 的允许命中子组件（.ops-user / .ops-list
    // 由 BotOperationsList / BotOperationsUser 渲染），不在本断言范围内。
    const rules = [...style.matchAll(/([^{}]+)\{[^{}]*\}/g)].map((m) => m[1]).filter((sel) => !sel.includes(':deep('));
    const referenced = new Set(rules.flatMap((sel) => [...sel.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((m) => m[1])));
    const missing = [...referenced].filter((c) => c !== 'bot-operations' && !ownClasses.has(c));
    expect(missing).toEqual([]);
  });
});