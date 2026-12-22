import { expect, test, type Page } from '@playwright/test';

const adminRoutes: Array<{ path: string; label: string }> = [
  { path: '/admin', label: '管理后台' },
  { path: '/admin/users', label: '用户管理' },
  { path: '/admin/files', label: '文件管理' },
  { path: '/admin/access-logs', label: '访问统计' },
  { path: '/admin/security', label: '安全监控' },
  { path: '/admin/user-activity', label: '用户活跃' },
  { path: '/admin/audit-logs', label: '操作审计' },
  { path: '/admin/telegram-accounts', label: 'Telegram 账号池' },
  { path: '/admin/storage-backends', label: '存储后端管理' },
  { path: '/admin/bot-operations', label: 'Bot 收件管理' },
  { path: '/admin/config', label: '系统配置' },
];

async function installAdminFixtures(page: Page, role: 'admin' | 'super_admin'): Promise<void> {
  await page.route(/^https?:\/\/[^/]+\/api\//, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/me') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 0,
          message: 'ok',
          data: {
            id: '00000000-0000-4000-8000-000000000001',
            email: `${role}@example.test`,
            role,
            isBanned: false,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        }),
      });
      return;
    }
    if (url.pathname === '/api/admin/stats') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 0,
          message: 'ok',
          data: {
            totalUsers: 0,
            activeUsers: 0,
            bannedUsers: 0,
            totalFiles: 0,
            totalStorage: 0,
            totalAccessCount: 0,
            monthlyAccess: [],
          },
        }),
      });
      return;
    }
    if (url.pathname === '/api/admin/my-files-stats') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 0,
          message: 'ok',
          data: { fileCount: 0, totalSize: 0, totalAccessCount: 0 },
        }),
      });
      return;
    }
    if (url.pathname === '/api/admin/user-activity/stats') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 0,
          message: 'ok',
          data: { dau: 0, wau: 0, mau: 0, newUsers: 0, topActiveUsers: [] },
        }),
      });
      return;
    }
    if (
      url.pathname === '/api/admin/telegram-accounts/overview'
      || url.pathname === '/api/admin/telegram-mirror'
      || url.pathname === '/api/admin/telegram-accounts/replication-audit'
      || url.pathname === '/api/admin/telegram-mirror/tasks'
      || url.pathname === '/api/admin/telegram-mirror/backfill'
      || url.pathname === '/api/admin/bot-operations/overview'
    ) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ code: 0, message: 'ok', data: null }),
      });
      return;
    }
    if (url.pathname === '/api/admin/files') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ code: 0, message: 'ok', data: { files: [], total: 0 } }),
      });
      return;
    }
    // 布局回归只需要稳定的空业务响应；所有页面按空数据态/错误态渲染。
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ code: 0, message: 'ok', data: [] }),
    });
  });
}

async function expectNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  await expect.poll(async () => page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth + 1,
  ), { message: `${label}: 页面出现横向溢出` }).toBe(true);
}

test.describe('后台工作台布局矩阵', () => {
  test.beforeEach(async ({ page }) => {
    await installAdminFixtures(page, 'super_admin');
  });

  test('所有后台路由在移动与桌面视口均渲染单一页头且不横向溢出', async ({ page }, testInfo) => {
    const viewports = [
      { width: 390, height: 844 },
      { width: 1440, height: 900 },
    ];
    for (const viewport of viewports) {
      await page.setViewportSize(viewport);
      for (const route of adminRoutes) {
        await page.goto(route.path, { waitUntil: 'domcontentloaded' });
        await expect(page.locator('main')).toBeVisible();
        await expect(page.locator('h1')).toHaveCount(1);
        await expect(page.locator('h1').first()).toContainText(route.label);
        await expectNoHorizontalOverflow(page, `${route.path}@${viewport.width}`);
        await testInfo.attach(`${route.path.replace(/\//g, '_')}_${viewport.width}.png`, {
          body: await page.screenshot({ fullPage: false }),
          contentType: 'image/png',
        });
      }
    }
  });

  test('后台各宽度断点无横向溢出，浅深主题均可渲染', async ({ page }, testInfo) => {
    for (const width of [390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const theme of ['light', 'dark'] as const) {
        await page.goto('/admin/config', { waitUntil: 'domcontentloaded' });
        await page.evaluate((value) => {
          localStorage.setItem('filecloud-theme', value);
          document.documentElement.dataset.theme = value;
          document.documentElement.setAttribute('theme-mode', value === 'dark' ? 'dark' : '');
        }, theme);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await expect(page.locator('h1')).toHaveCount(1);
        await expectNoHorizontalOverflow(page, `/admin/config@${width}/${theme}`);
        const nav = page.locator('.workspace-admin-rail');
        await expect(nav).toBeVisible();
        if (width >= 1024) {
          await expect(nav.locator('.admin-rail-links')).toBeVisible();
        } else {
          await expect(nav.locator('.admin-rail-select')).toBeVisible();
        }
        await testInfo.attach(`config_${width}_${theme}.png`, {
          body: await page.screenshot({ fullPage: false }),
          contentType: 'image/png',
        });
      }
    }
  });
});
