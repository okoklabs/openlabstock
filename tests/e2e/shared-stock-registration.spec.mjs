import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { createBuildInfo } from '../../src/server/build-info.mjs';
import { installTestCamera, scanTestLabel } from './warehouse-test-camera.mjs';

const workspaceUrl = 'https://stock-regression.example.test';
const hosted = createBuildInfo({ deploymentMode: 'hosted', authMode: 'fine', storageMode: 'postgres',
  capabilities: { backupRestore: false } });
const local = createBuildInfo({ capabilities: { warehouseTerminal: true, warehouseSync: false } });
const existingMaterial = {
  id: '98adcc6f-21e0-4be6-bf72-fca503d0f7f4',
  name: '无菌移液管',
  category: '常规耗材',
  quantity: 5,
  availableQuantity: 5,
  safetyStock: 0,
  expiryWarningDays: 30,
  unit: '盒',
  spec: '',
  trackingMode: 'quantity',
  positionCodeHelp: '',
  usageContextHelp: '',
  active: true,
  updatedAt: '2026-11-30T00:00:00.000Z',
};

test.use({ serviceWorkers: 'block', timezoneId: 'Asia/Shanghai' });

// Serve the real build while isolating the shared API from any deployed workspace.
async function serveWorkspace(page, { role = 'member', materials = [], memberCount = 0, recentlyUsedMaterialIds = [], recentDestinations = [], build = hosted, signedIn = true, owner = false, warehouseSettings, userId, expiryAlerts = [], pairedTerminal = false, origin = workspaceUrl, labelOrigin, warehouseSelection = false }) {
  const user = {
    id: userId ?? '6af51843-e527-4dee-9e03-11aa91f54b33',
    username: 'stock-regression',
    name: '回归测试成员',
    note: '',
    role,
    groupId: '',
    tagIds: [],
    active: true,
    lastLoginAt: null,
    isOwner: owner,
    accountManagedBy: owner && build === hosted ? 'fine' : 'local',
  };
  const bootstrap = {
    build,
    pairedTerminal,
    labelOrigin,
    warehouseSelection,
    warehouseSettings,
    warehouseEntry: warehouseSettings === 'terminal',
    version: 'test',
    user,
    settings: {
      appName: 'OpenLabStock',
      labName: '入库回归实验室',
      brandIcon: '',
      alertPreferences: { showOutOfStock: true, showLowStock: true, showExpiry: true },
    },
    groups: [],
    tags: [],
    directory: [],
    members: Array.from({ length: memberCount }, (_, index) => ({
      ...user, id: String(index), name: '实验员 ' + index, username: 'staff-' + index,
    })),
    materials,
    materialStats: [],
    inventorySummaries: [],
    expiryAlerts,
    transactions: [],
    transactionTotal: 0,
    recentlyUsedMaterialIds, recentDestinations,
    stats: {
      items: materials.length,
      categories: new Set(materials.map((material) => material.category)).size,
      lowStock: 0,
      normalStock: materials.length,
      monthInRecords: 0,
      monthOutRecords: 0,
      monthInMaterials: 0,
      monthOutMaterials: 0,
    },
    trend: [],
  };
  const writes = [];
  await page.context().route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (request.method() === 'GET' && url.pathname === '/api/bootstrap') {
      if (!signedIn) return route.fulfill({ status: 401, json: {} });
      return route.fulfill({ json: bootstrap });
    }
    if (url.pathname === '/api/public-settings') {
      return route.fulfill({ json: { build, warehouseEntry: build === local, version: 'test', settings: { ...bootstrap.settings, loginUsername: 'local-owner' } } });
    }
    if (url.pathname === '/api/warehouse/status' && !signedIn && build === local) {
      return route.fulfill({ json: { sync: { enabled: true, pending: 0, conflict: 0, connection: 'online', memberAccessPending: true } } });
    }
    if (request.method() === 'POST' && url.pathname === '/api/transactions') {
      writes.push({ body: request.postDataJSON(), requestId: request.headers()['x-request-id'] });
      return route.fulfill({ json: { transaction: { transactionId: 'test-transaction' }, syncQueued: pairedTerminal } });
    }
    const asset = url.pathname === '/' ? '/index.html' : url.pathname;
    if (request.method() === 'GET' && /^\/(?:index\.html|manifest\.webmanifest|(?:_astro|icons)\/[\w.-]+)$/.test(asset)) {
      return route.fulfill({ path: fileURLToPath(new URL(`../../dist${asset}`, import.meta.url)) });
    }
    return route.fulfill({ status: 404 });
  });

  await page.goto(origin);
  return writes;
}

for (const build of [hosted, local]) {
  test(`同域名按服务配置显示登录方式：${build.deployment.mode}`, async ({ page }) => {
    await serveWorkspace(page, { build, signedIn: false });
    await expect(page.locator('body')).toHaveClass(/auth-login/);
    await expect(page.locator('#login-username')).toBeVisible();
    await expect(page.locator('#login-username')).toHaveValue(build === hosted ? '' : 'local-owner');
    await expect(page.locator('[data-fine-login-link]')).toBeVisible({ visible: build === hosted });
    await expect(page.locator('[data-login-warehouse]')).toBeVisible({ visible: build === local });
    if (build === local) await expect(page.locator('[data-login-sync]')).toContainText('尚未收到成员登录信息');
    const recovery = page.getByRole('button', { name: '忘记密码？' });
    await recovery.click();
    const help = page.getByRole('dialog', { name: '忘记密码' });
    await expect(help).toBeInViewport({ ratio: 1 });
    await expect(help.locator('[data-local-password-recovery]')).toBeVisible({ visible: build === local });
    await expect(help.locator('[data-login-recovery]')).toContainText(build === hosted ? '组内账号' : '成员密码');
    await help.getByRole('button', { name: '返回登录' }).click();
    await expect(recovery).toBeFocused();
    await expect(page.locator('[data-fine-login-link]')).toBeVisible({ visible: build === hosted });
    await expect(page.locator('[data-login-warehouse]')).toBeVisible({ visible: build === local });
  });
}

for (const signedIn of [true, false]) {
  test(`无效配置只允许重新加载：${signedIn ? '工作台' : '登录页'}`, async ({ page }) => {
    await serveWorkspace(page, { build: null, signedIn });
    await expect(page.locator('.startup-status.slow')).toContainText('工作台配置');
    await expect(page.locator('[data-retry-startup]')).toBeVisible();
    await expect(page.locator('#login-username')).toBeHidden();
    await expect(page.locator('[data-open-warehouse]')).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

test('首次连接前保留仓库同步入口，登记入口仍受终端能力控制', async ({ page }) => {
  await serveWorkspace(page, { build: local, role: 'admin', owner: true, warehouseSettings: 'terminal' });
  await expect(page.locator('body')).toHaveClass(/auth-ready/);
  for (const selector of ['[data-open-warehouse]', '[data-open-warehouse-sync]']) {
    await expect(page.locator(selector)).toHaveJSProperty('hidden', false);
  }
  await expect(page.locator('.database-backup-panel')).toHaveCount(1);
});

for (const build of [local, hosted]) {
  test((build === hosted ? '托管' : '本机') + '管理员只读备份摘要，不能下载或替换账本', async ({ page }) => {
    await page.route('**/api/admin/maintenance-status?scope=protection', route => route.fulfill({
      json: { kind: build === hosted ? 'service' : 'local', issue: 'verify', location: '内部目录', canRetry: false },
    }));
    await serveWorkspace(page, { build, role: 'admin', owner: false });
    await page.locator('[data-protection-alert]').click();
    const panel = page.locator('[data-settings-panel=data]');
    await expect(panel).toBeVisible();
    await expect(panel.locator('[data-protection-advice]')).toContainText(build === hosted ? '平台支持' : '账本所有者');
    await expect(panel.locator('[data-download-database], [data-restore-database], [data-copy-panel]')).toHaveCount(0);
    await expect(panel.locator('[data-protection-run]')).toBeHidden();
    await panel.locator('.protection-more summary').click();
    await expect(panel.locator('[data-protection-location]')).toBeHidden();
  });
}

test('托管所有者不展示本机工具，切换账号后重新核对会话', async ({ page }) => {
  await serveWorkspace(page, { role: 'admin', owner: true });
  await expect(page.locator('body')).toHaveClass(/auth-ready/);
  await expect(page.locator('.database-backup-panel')).toHaveCount(0);
  await expect(page.locator('[data-open-warehouse]')).toHaveJSProperty('hidden', true);
  const reload = page.waitForRequest(request => request.isNavigationRequest());
  await page.evaluate(() => {
    document.cookie = 'okk_lab_owner_session_change=changed; path=/';
    window.dispatchEvent(new Event('focus'));
  });
  await reload;
  await expect(page.locator('body')).toHaveClass(/auth-ready/);
});

test('窄屏能核对规格和完整的安全库存，仍可打开耗材详情', async ({ page }, testInfo) => {
  const spec = '20 mL/个';
  const writes = await serveWorkspace(page, {
    build: testInfo.project.name === 'desktop' ? local : hosted,
    materials: [{ ...existingMaterial, spec, safetyStock: 30 }],
  });
  await expect(page.locator('body')).toHaveClass(/auth-ready/);
  await page.locator('[data-view-target="inventory"]:visible').first().click();
  const row = page.locator('[data-inventory-body] tr').first();
  for (const width of [320, 360, 390, 420]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(row.locator('[data-spec-value]')).toBeVisible();
    await expect(row.locator('[data-inventory-safety]')).toHaveText('30');
    expect(await row.locator('[data-inventory-safety]').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await expect(row.locator('button.stock-item')).toHaveAccessibleName(/无菌移液管.*20 mL/);
  }
  await row.locator('button.stock-item').click();
  await expect(page.locator('[data-material-info-spec]')).toHaveText(spec);
  expect(writes).toHaveLength(0);
});

test('首页没有补货提醒时收起空表，找设备与库存概览对齐', async ({ page }) => {
  const writes = await serveWorkspace(page, { materials: [existingMaterial], recentlyUsedMaterialIds: [existingMaterial.id] });
  const entry = page.locator('[data-go-view="equipment"]');
  await expect(entry).toBeVisible();
  await expect(page.locator('[data-alert-summary]')).not.toHaveClass(/has-alerts/);
  await expect(page.locator('.low-stock-panel')).toBeHidden();
  if (page.viewportSize().width > 760) {
    await expect(page.locator('[data-alert-summary] svg:visible')).toHaveCount(1);
    await expect(page.locator('[data-alert-summary] .status-ok svg')).toBeVisible();
  }
  await expect(page.locator('[data-alert-notice]')).toBeHidden();
  await expect(page.locator('.quick-panel')).toBeVisible();
  const summary = await page.locator('.summary-grid').boundingBox();
  const button = await entry.boundingBox();
  expect(button.x).toBeCloseTo(summary.x, 0);
  expect(button.width).toBeCloseTo(summary.width, 0);
  expect(button.y).toBeGreaterThanOrEqual(summary.y + summary.height);
  await entry.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-eq-search]')).toBeVisible();
  expect(writes).toHaveLength(0);
});

test('托管工作台补货提醒和标签按账号保存，已读不遮蔽有效期提醒', async ({ page }, testInfo) => {
  const materials = [{ ...existingMaterial, safetyStock: 8 }];
  const expiryAlerts = [{
    materialId: existingMaterial.id, materialName: existingMaterial.name, inventoryUnitLabel: '一号箱',
    status: 'expiring', quantity: 2, unit: '盒', expiryDate: '2026-12-28', daysRemaining: 1,
  }];
  const writes = await serveWorkspace(page, { role: 'viewer', materials, expiryAlerts });
  await expect(page.locator('[data-alert-summary]')).toHaveClass(/has-alerts/);
  await expect(page.locator('.low-stock-panel')).toBeVisible();
  if (page.viewportSize().width > 760) {
    await expect(page.locator('[data-alert-summary] svg:visible')).toHaveCount(1);
    await expect(page.locator('[data-alert-summary] .status-alert svg')).toBeVisible();
  }
  const bell = page.locator('[data-open-notifications]');
  const dot = page.locator('[data-notification-dot]');
  const action = page.locator('[data-alert-restock]');
  const read = page.locator('[data-stock-read]');
  const template = page.locator('[data-label-template="single"] [data-template-select]');
  await bell.click();
  await expect(page.locator('[data-low-stock-count]')).toHaveText('1');
  await expect(action).toHaveText('查看明细');
  await read.click();
  await expect(dot).not.toHaveClass(/is-hidden/);
  await action.click();
  await expect(page.locator('[data-transaction-form]')).toBeHidden();
  await page.locator('[data-material-info-qr]').click();
  await template.selectOption('compact', { force: true });
  await expect(page.locator('[data-material-label-preview-image]')).toBeVisible();
  await expect(page.locator('[data-print-material-qr]')).toBeInViewport();
  await page.locator('.qr-modal').screenshot({ path: testInfo.outputPath('hosted-template.png'), animations: 'disabled' });
  await page.reload();
  await bell.click();
  await expect(read).toBeHidden();
  await action.click();
  await page.locator('[data-material-info-qr]').click();
  await expect(template).toHaveValue('compact');
  expect(writes).toHaveLength(0);

  await serveWorkspace(page, { role: 'viewer', materials, userId: 'bc4ac555-b848-4852-9323-f46aedfb218c' });
  await bell.click();
  await expect(read).toBeVisible();
  await read.click();
  await expect(dot).toHaveClass(/is-hidden/);
  await action.click();
  await page.locator('[data-material-info-qr]').click();
  await expect(template).toHaveValue('standard');
});

test('浏览器禁用存储时仍能确认补货和用键盘选择模板', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Blocked', 'SecurityError'); } });
  });
  await serveWorkspace(page, { role: 'viewer', materials: [{ ...existingMaterial, safetyStock: 8 }] });
  await page.setViewportSize({ width: 680, height: 375 });
  await page.locator('[data-open-notifications]').click();
  await page.locator('[data-stock-read]').click();
  await expect(page.locator('[data-stock-unread]')).toContainText('仅本次有效');
  await page.locator('[data-alert-restock]').click();
  await page.locator('[data-material-info-qr]').click();
  const template = page.locator('[data-label-template="single"]');
  await template.locator('.m3-select-trigger').press('Enter');
  await expect(template.getByRole('option', { name: '标准' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(template.locator('select')).toHaveValue('compact');
  await expect(template.locator('[data-template-hint]')).toContainText('仅本次使用');
  await expect(page.locator('[data-print-material-qr]')).toBeInViewport();
});

test('库存明细切换时旧请求不能覆盖当前耗材，只读成员可用键盘查看', async ({ page }, testInfo) => {
  const first = { ...existingMaterial, name: '一号瓶', trackingMode: 'tracked' };
  const second = { ...first, id: '20b8e89a-133e-4370-9e68-517a014df0a4', name: '二号瓶', quantity: 17, availableQuantity: 17 };
  const writes = await serveWorkspace(page, { role: 'viewer', materials: [first, second] });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const requested = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route('**/api/inventory-units?*', async route => {
    const material = route.request().url().includes(first.id) ? first : second;
    if (material === first) {
      requested.resolve();
      await release.promise;
    }
    const summary = { sharedUsable: material.quantity, reservedUsable: 0, unavailable: 0, total: material.quantity };
    const unit = {
      id: '27b97b3e-606b-481a-a360-f17f8cd711c5', unitType: 'lot', active: true,
      label: 'A', displayLabel: '批次 A', quantity: material.quantity, expiry: { status: 'none' },
      balances: [{ statusId: 'available', statusName: '可用', displayCode: 'A-01', positionCode: 'A-01',
        usable: true, quantity: material.quantity, accessScope: 'shared' }],
    };
    await route.fulfill({ json: { material, summary, statuses: [{ id: 'available', name: '可用', active: true, usable: true }], units: [unit] } });
  });
  await page.route('**/api/inventory-events?*', route => route.fulfill({ json: { events: [], total: 0 } }));
  await page.locator('[data-view-target="inventory"]:visible').first().click();
  const open = async item => {
    await page.locator('[data-inventory-body] [data-material-info="' + item.id + '"]:visible').first().click();
    await expect(page.locator('[data-material-info-manage]')).toBeHidden();
    await page.locator('[data-material-info-detail]').click();
  };
  const dialog = page.locator('[data-modal="inventory-detail"]');
  const close = dialog.locator('.modal-header [data-close-modal]');
  const late = page.waitForResponse(response => response.url().includes('inventory-units?materialId=' + first.id));
  try {
    await open(first);
    await requested.promise;
    await expect(dialog.locator('[data-detail-loading]')).toBeVisible();
    await close.click();
    await open(second);
    await expect(dialog.locator('[data-tracking-total]')).toHaveText('17 盒');
  } finally {
    release.resolve();
  }
  await (await late).finished();
  await expect(dialog.locator('[data-show-unit-create]')).toBeHidden();
  await dialog.locator('[data-tracking-tab="units"]').press('ArrowRight');
  await expect(dialog.getByRole('tab', { name: '库存状态' })).toBeFocused();
  await expect(dialog.locator('[data-status-create-form]')).toBeHidden();
  await page.keyboard.press('End');
  await expect(dialog.locator('[data-tracking-event-meta]')).toHaveText('共 0 条');
  await page.keyboard.press('Home');
  await expect(dialog.locator('#inventory-detail-title')).toHaveText(second.name);
  await expect(dialog.locator('[data-tracking-total]')).toHaveText('17 盒');
  await expect(dialog.locator('[role="tabpanel"]:visible')).toHaveCount(1);
  await dialog.locator('[data-unit-toggle]').click();
  await expect(dialog.locator('.tracking-unit-details')).toContainText('A-01');
  await expect(dialog.locator('[data-unit-balance-use], [data-team-unit-change-status], [data-unit-in]')).toHaveCount(0);
  await expect(dialog.locator('.modal-footer > [data-close-modal]')).toBeInViewport();
  expect(await dialog.locator('.modal-body').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await dialog.locator('.modal').screenshot({ path: testInfo.outputPath('inventory.png'), animations: 'disabled' });
  expect(errors).toEqual([]);
  expect(writes).toHaveLength(0);
});

test('首页不创建隐藏库存、成员卡与审计选项，进入后显示完整数据', { tag: '@workbench' }, async ({ page }) => {
  const writes = await serveWorkspace(page, { role: 'admin', build: local, memberCount: 120, materials: [existingMaterial] });
  await expect(page.locator('.dashboard-heading')).toBeVisible();
  const rows = page.locator('[data-inventory-body] tr');
  const people = page.locator('[data-directory-row]');
  const actors = page.locator('[data-audit-actor] option');
  await expect(rows).toHaveCount(0);
  await expect(people).toHaveCount(0);
  await expect(actors).toHaveCount(1);
  const visit = view => page.locator('.sidebar [data-view-target=' + view + ']').evaluate(el => el.click());
  await visit('inventory');
  await expect(rows).toContainText([existingMaterial.name]);
  await visit('members');
  await expect(page).toHaveURL(/view=members/);
  await expect(people).toHaveCount(120);
  await page.locator('#member-search').fill('staff-119');
  await expect(page.locator('[data-directory-row]:visible')).toContainText(['实验员 119']);
  await visit('inventory');
  await visit('members');
  await expect(page.locator('#member-search')).toHaveValue('staff-119');
  await expect(actors).toHaveCount(1);
  await page.route('**/api/audit-logs**', route => route.fulfill({ json: { items: [], total: 0, hasMore: false } }));
  await visit('audit');
  await expect(page).not.toHaveURL(/view=members/);
  await expect(actors).toHaveCount(121);
  expect(writes).toEqual([]);
});

test('记录与登记共用等距切换，等待流水时不报空，预填不串单', { tag: '@workbench' }, async ({ page }, testInfo) => {
  const writes = await serveWorkspace(page, { materials: [existingMaterial] });
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  await page.route('**/api/transactions?*', async route => {
    await waiting;
    await route.fulfill({ json: { items: [], total: 0, hasMore: false, nextCursor: '' } });
  });
  await page.locator('[data-view-target=transactions]:visible').first().click();
  await expect(page.locator('[data-records-loading]')).toBeVisible();
  await expect(page.locator('[data-record-empty]')).toHaveCount(0);
  release();
  await expect(page.locator('[data-record-empty]')).toBeVisible();
  const verifyPair = async (pair) => {
    // Wait for the opening scale animation before measuring the actual click targets.
    await pair.evaluate(async group => {
      const dialog = group.closest('.modal');
      if (dialog) await Promise.allSettled(dialog.getAnimations().map(animation => animation.finished));
    });
    const [track, ...buttons] = await pair.evaluate(group => [group, ...group.querySelectorAll('button')].map(el => {
      const rect = el.getBoundingClientRect();
      return { w: rect.width, h: rect.height, r: parseFloat(getComputedStyle(el).borderRadius) };
    }));
    expect(buttons).toHaveLength(2);
    expect(Math.abs(buttons[0].w - buttons[1].w)).toBeLessThan(1);
    for (const b of buttons) {
      expect(b.h).toBeGreaterThanOrEqual(44);
      expect(b.w).toBeGreaterThanOrEqual(44);
      expect(track.r - b.r).toBe(4);
    }
    await expect(pair.locator('[aria-pressed=true]')).toHaveCount(1);
  };
  const scope = page.locator('.record-scope');
  if (testInfo.project.name.startsWith('mobile')) await page.setViewportSize({ width: 320, height: 640 });
  await verifyPair(scope);
  await scope.locator('[data-record-scope=mine]').click();
  await expect(scope.locator('[data-record-scope=mine]')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#global-search').fill(existingMaterial.id);
  await page.locator('#global-search').press('Enter');
  const form = page.locator('[data-transaction-form]');
  await expect(form).toBeVisible();
  await verifyPair(form.locator('.workbench-switch'));
  await expect(form.locator('#material-name')).toHaveValue(existingMaterial.name);
  await form.locator('#material-person').fill('实验室 B');
  await page.keyboard.press('Escape');
  await page.locator('[data-open-modal=out]:visible').first().click();
  await expect(form.locator('#material-person')).toHaveValue('');
  await expect(form.locator('#material-name')).toHaveValue('');
  expect(writes).toEqual([]);
});

test('大目录按需显示登记建议，保留最近领用、规格搜索和去向焦点', { tag: '@workbench' }, async ({ page }, testInfo) => {
  const materials = Array.from({ length: 3000 }, (_, i) => ({ ...existingMaterial,
    id: '17c8971b-caf2-4d27-a0a8-' + String(i).padStart(12, '0'),
    name: '移液管 ' + i, spec: i === 2678 ? '37 mL' : '12 mL',
  }));
  const last = materials.at(-1);
  const writes = await serveWorkspace(page, {
    build: testInfo.project.name === 'desktop' ? local : hosted, materials, recentlyUsedMaterialIds: [last.id],
  });
  await expect(page.locator('.dashboard-heading')).toBeVisible();
  await expect(page.locator('#material-options option')).toHaveCount(0);
  await page.locator('[data-open-modal="out"]:visible').first().click();
  const input = page.locator('#material-name');
  await input.click();
  const choices = page.locator('.m3-autocomplete-option:visible');
  await expect(choices).toHaveCount(8);
  await expect(choices.first()).toContainText(last.name);
  await input.fill('３７ｍＬ 移液管');
  await expect(choices).toHaveCount(1);
  if (testInfo.project.use.hasTouch) await choices.first().tap();
  else {
    await input.press('ArrowDown');
    await expect(choices.first()).toBeFocused();
    await page.keyboard.press('Enter');
  }
  await expect(input).toHaveValue('移液管 2678');
  await expect(page.locator('#material-person')).toBeFocused();
  expect(writes).toHaveLength(0);
});

test('最近去向一排可选可改，入库隐藏，回执可查看本人记录', { tag: '@workbench' }, async ({ page }, testInfo) => {
  const recentDestinations = ['302 实验室', 'A101', '超净间 · 测试用途较长的项目名称与存放位置'];
  const writes = await serveWorkspace(page, { role: 'inventory', materials: [existingMaterial],
    recentlyUsedMaterialIds: [existingMaterial.id], recentDestinations });
  await page.locator('[data-recent-item]').first().click();
  const field = page.locator('#material-person');
  const row = page.locator('[data-destinations]');
  const save = page.locator('[data-transaction-form] button[type=submit]');
  await expect(row.locator('button')).toHaveText(recentDestinations);
  expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  for (const chip of (await row.locator('button').all()).slice(0, 2)) {
    expect(await chip.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('');
  await expect(save).toBeInViewport({ ratio: 0.98 });
  await page.screenshot({ path: testInfo.outputPath('destinations.png'), animations: 'disabled' });
  if (testInfo.project.use.hasTouch) {
    await page.setViewportSize({ width: 390, height: 410 });
    await expect(row.locator('button').first()).toBeInViewport({ ratio: 0.98 });
    await expect(save).toBeInViewport({ ratio: 0.98 });
    await page.screenshot({ path: testInfo.outputPath('choices-keyboard.png'), animations: 'disabled' });
  }
  await row.locator('button').first().click();
  await expect(field).toHaveValue(recentDestinations[0]);
  await expect(field).toBeFocused();
  await field.fill('A202');
  await page.locator('[data-transaction-type=in]').click();
  await expect(row).toBeHidden();
  await expect(field).toHaveValue('');
  await field.fill('供应商');
  await page.locator('[data-transaction-type=out]').click();
  await expect(field).toHaveValue('A202');
  await save.click();
  await expect(page.locator('[data-daily-saved]')).toContainText('已领用');
  await expect(page.locator('[data-correct-last]')).toBeHidden();
  expect(writes).toHaveLength(1);
  expect(writes[0].body.counterparty).toBe('A202');
});

test('上次登记未确认时禁止静默重发，断网恢复后只读核对', { tag: '@workbench' }, async ({ page }) => {
  const writes = await serveWorkspace(page, { materials: [existingMaterial], recentlyUsedMaterialIds: [existingMaterial.id] });
  const id = '98adcc6f-21e0-4be6-bf72-fca503d0f7f4';
  await page.evaluate(id => {
    localStorage.setItem('ols.stock.pending.6af51843-e527-4dee-9e03-11aa91f54b33.' + id, String(Date.now()));
    localStorage.setItem('ols.stock.pending.someone-else.' + id, String(Date.now()));
  }, id);
  let queries = 0;
  await page.route('**/api/transactions?mode=receipt*', route => {
    queries++;
    return route.fulfill({ json: queries === 1 ? { requestId: id, state: 'unknown' }
      : { requestId: id, state: 'local', transaction: { type: 'out', quantity: 1, unit: '盒', materialName: '移液管' } } });
  });
  await page.reload();
  const panel = page.locator('[data-stock-recovery]');
  await expect(panel).toContainText('暂未查到');
  await page.locator('[data-recent-item]').click();
  await page.locator('[data-transaction-form] button[type=submit]').click();
  await expect(page.locator('[data-confirm-message]')).toContainText('先在「我的记录」核对');
  await page.locator('[data-modal=confirm] .modal-footer [data-confirm-cancel]').click();
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(panel).toContainText('已在本机保存');
  expect(queries).toBe(2);
  expect(writes).toHaveLength(0);
  expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('ols.stock.pending.')))).toEqual(['ols.stock.pending.someone-else.' + id]);
});

test('领用按回车确认完整名称，保留有效数量，超量时先改数量', { tag: '@workbench' }, async ({ page }) => {
  const writes = await serveWorkspace(page, { materials: [existingMaterial] });
  await page.locator('[data-open-modal="out"]:visible').first().click();
  const name = page.locator('#material-name');
  const amount = page.locator('#material-quantity');
  await name.fill(existingMaterial.name);
  await expect(name).toBeFocused();
  await name.press('Enter');
  await expect(page.locator('#material-person')).toBeFocused();
  await expect(page.locator('.m3-autocomplete.open')).toHaveCount(0);
  for (const value of ['2', '9']) {
    await amount.fill(value);
    await name.fill('移液');
    await page.locator('.m3-autocomplete-option:visible').first().click();
    await expect(amount).toHaveValue(value);
    await expect(value === '2' ? page.locator('#material-person') : amount).toBeFocused();
  }
  expect(writes).toHaveLength(0);
});

test('库存搜索按名称和规格找同一项，名称和信息按钮打开同一个详情，确认前不写入', async ({ page }, testInfo) => {
  const item = { ...existingMaterial, spec: '20 mL/支' };
  const other = { ...item, id: '17c8971b-caf2-4d27-a0a8-d9843e91477d', name: '移液管架', spec: '10 mL' };
  const writes = await serveWorkspace(page, { materials: [other, item] });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.locator('[data-view-target="inventory"]:visible').first().click();
  const search = page.locator('#inventory-search');
  const global = page.locator('#global-search');
  if (await global.isVisible()) {
    await page.locator('[data-filter-select="stock"]').evaluate(el => {
      el.value = 'low';
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await global.fill('无菌移液管');
    await global.press('Enter');
    await expect(page.locator('[data-filter-select="stock"]')).toHaveValue('active');
  }
  await search.fill('２０ＭＬ  移液管');
  const row = page.locator('[data-inventory-body] tr');
  await expect(row).toHaveCount(1);
  await expect(row.locator('.stock-item')).toContainText(item.name);
  await expect(row.locator('[data-inventory-status]')).toBeInViewport();
  await expect(row.getByRole('button', { name: /领用|入库/ })).toHaveCount(0);
  const info = row.locator('.material-info-action');
  await expect(info).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('search.png'), animations: 'disabled' });
  const detail = page.locator('[data-modal="material-info"]');
  await row.locator('.stock-item').click();
  await expect(detail).toBeVisible();
  const content = await detail.innerText();
  await detail.locator('.modal-footer [data-close-modal]').click();
  await info.click();
  await expect(detail).toBeVisible();
  expect(await detail.innerText()).toBe(content);
  const footer = detail.locator('.modal-footer button:visible');
  await expect(footer).toHaveText(['入库', '领用', '关闭']);
  const boxes = await footer.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().x));
  expect(boxes[2]).toBeGreaterThan(boxes[1]);
  await detail.locator('.modal').screenshot({ path: testInfo.outputPath('detail.png'), animations: 'disabled' });
  await detail.locator('[data-info-register="out"]').click();
  const dialog = page.locator('[data-modal="transaction"]');
  await expect(dialog.locator('#material-name')).toHaveValue(item.name);
  await expect(dialog.locator('#material-quantity')).toHaveValue('1');
  await dialog.getByRole('button', { name: '数量加一' }).click();
  await expect(dialog.locator('[data-out-balance]')).toContainText('还剩 3 盒');
  expect(writes).toEqual([]);
  await dialog.locator('button[type=submit]').click();
  await expect(dialog).toBeHidden();
  expect(writes[0].body).toMatchObject({ type: 'out', materialId: item.id, quantity: 2 });
  await row.locator('button.stock-item').click();
  await page.locator('[data-modal="material-info"]').getByRole('button', { name: '入库', exact: true }).click();
  await expect(dialog.locator('#material-quantity')).toHaveValue('');
  await dialog.getByRole('button', { name: '数量加一' }).click();
  await expect(dialog.locator('#material-quantity')).toHaveValue('1');
  await dialog.locator('#material-quantity').fill('5');
  await expect(dialog.locator('[data-out-balance]')).toContainText('入库后共 10 盒');
  await page.screenshot({ path: testInfo.outputPath('inbound.png'), animations: 'disabled' });
  expect(writes).toHaveLength(1);
  await dialog.locator('button[type=submit]').click();
  await expect(dialog).toBeHidden();
  expect(writes[1].body).toMatchObject({ type: 'in', materialId: item.id, quantity: 5 });
  expect(errors).toEqual([]);
});

test('配对登记机从本机地址打印与网页完全相同的耗材二维码', async ({ page, browser }) => {
  const terminal = await browser.newPage({ viewport: page.viewportSize(), serviceWorkers: 'block' });
  const options = { materials: [existingMaterial], role: 'admin', owner: true };
  const download = async (target) => {
    await target.locator('[data-view-target=inventory]:visible').first().click();
    await target.locator('[data-inventory-body] [data-material-info]:visible').first().click();
    await target.locator('[data-material-info-qr]').click();
    const file = target.waitForEvent('download');
    await target.locator('[data-download-material-qr]').click();
    return readFile(await (await file).path());
  };
  try {
    await serveWorkspace(page, options);
    await serveWorkspace(terminal, { ...options, build: local, origin: 'http://127.0.0.1:4388',
      warehouseSettings: 'terminal', pairedTerminal: true, labelOrigin: workspaceUrl });
    const web = await download(page);
    const station = await download(terminal);
    expect(web.length).toBeGreaterThan(1000);
    expect(station.equals(web)).toBe(true);
    await expect(terminal.locator('[data-modal=material-qr]')).toContainText(new URL(workspaceUrl).host);
    await expect(terminal.locator('[data-modal=material-qr]')).not.toContainText('本机地址');
  } finally { await terminal.close(); }
});

test('我的记录按当前耗材重新登记，不复用数量、去向或探针格位', { tag: '@workbench' }, async ({ page }, testInfo) => {
  const userId = '6af51843-e527-4dee-9e03-11aa91f54b33';
  const probe = { ...existingMaterial, id: '6980b71a-3877-49c4-9f75-448c9f432328', name: '探针', trackingMode: 'tracked', availableQuantity: 0 };
  const empty = { ...existingMaterial, id: '228e80ff-3375-4873-9209-54b23ab4ad95', name: '空盒', availableQuantity: 0 };
  const writes = await serveWorkspace(page, { materials: [existingMaterial, probe, empty], userId,
    role: 'admin', build: testInfo.project.name === 'tablet-900x1200' ? hosted : local });
  const occurredAt = '2026-10-06T08:00:00.000Z';
  const record = { id: 'test-history', userId, userName: '甲', type: 'out', materialId: existingMaterial.id,
    materialName: '旧名称', sourceType: 'manual', quantity: 9, unit: '盒', counterparty: '旧去向', note: '旧备注', occurredAt };
  const items = [
    { kind: 'transaction', occurredAt, record },
    { kind: 'event', occurredAt, event: { ...record, id: 'test-use', eventType: 'use', materialId: probe.id,
      materialName: probe.name, inventoryUnitId: 'old-unit', inventoryUnitLabel: '探针盒 A', fromPositionCode: '第 3 排第 6 格', fromStatusName: '已开封',
      counterparty: '低温实验室 · 样品表面形貌测量', note: '样品编号 SAMPLE-2026-10-06-TEST-0402' } },
    { kind: 'event', occurredAt, event: { ...record, id: 'test-status', eventType: 'state_change', materialId: probe.id,
      materialName: probe.name, inventoryUnitId: 'old-unit', inventoryUnitLabel: '探针盒 A', fromStatusName: '未开封', toStatusName: '已开封' } },
    { kind: 'transaction', occurredAt, record: { ...record, id: 'test-missing', materialId: 'removed' } },
    { kind: 'transaction', occurredAt, record: { ...record, id: 'test-empty', materialId: empty.id } },
    { kind: 'transaction', occurredAt, record: { ...record, id: 'test-corrected', correctedQuantity: 0 } },
  ];
  await page.route('**/api/transactions?*', route => route.fulfill({ json: { items, total: items.length, hasMore: false, nextCursor: '' } }));
  await page.route('**/api/inventory-units?*', route => route.fulfill({ json: {
    material: probe, summary: { sharedUsable: 0, reservedUsable: 5, unavailable: 0, total: 5 }, statuses: [], units: [],
  } }));
  await page.locator('[data-view-target=transactions]:visible').first().click();
  await page.locator('[data-record-scope=mine]').click();
  const repeat = page.locator('[data-repeat-material]');
  await expect(repeat).toHaveCount(2);
  const row = page.locator('.record-row').filter({ has: page.locator('[data-repeat-material="' + probe.id + '"]') });
  await expect(row.locator('.record-material-detail')).toHaveText('探针盒 A · 第 3 排第 6 格');
  await expect(page.locator('[data-records-body] [data-open-record-unit]')).toHaveCount(0);
  await expect(page.locator('[data-record-type="inventory_event"] .record-context')).toContainText('未开封 → 已开封');
  if (testInfo.project.name.startsWith('mobile')) {
    await expect(row.locator('[data-correct-inventory-event]')).toBeVisible();
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const { actions, textWidth, cardWidth, time } = await row.evaluate(node => ({
        actions: Array.from(node.querySelectorAll('.record-actions button'), el => el.getBoundingClientRect().toJSON()),
        textWidth: node.querySelector('.record-context').clientWidth, cardWidth: node.clientWidth,
        time: node.querySelector('.record-time').getBoundingClientRect().toJSON(),
      }));
      expect(actions).toHaveLength(2);
      expect(textWidth).toBeGreaterThanOrEqual(cardWidth - 28);
      for (const [i, action] of actions.entries()) {
        expect(Math.min(action.width, action.height)).toBeGreaterThanOrEqual(44);
        expect(action.left).toBeGreaterThanOrEqual(actions[i - 1]?.right ?? time.right);
        expect(action.y).toBeCloseTo(actions[0].y, 0);
      }
      await page.screenshot({ path: testInfo.outputPath('actions-' + width + '.png'), animations: 'disabled' });
    }
  }
  await page.screenshot({ path: testInfo.outputPath('repeat.png'), animations: 'disabled' });
  const glyph = locator => locator.locator('svg').evaluate(node => node.innerHTML);
  const registerIcon = await glyph(page.locator('.mobile-register'));
  const touchStyle = button => button.evaluate(el => getComputedStyle(el).webkitTapHighlightColor);
  for (const control of [repeat.first(), page.locator('[data-open-personal-code]').first(),
    page.locator('[data-open-scanner-from-transaction]'), page.locator('[data-amount-step="1"]')]) {
    expect(await touchStyle(control)).toBe('rgba(0, 0, 0, 0)');
  }
  for (const action of await repeat.all()) {
    await expect(action).toHaveText('登记');
    expect(await glyph(action)).toBe(registerIcon);
    expect((await action.boundingBox()).width).toBeGreaterThanOrEqual(44);
  }
  await page.getByRole('button', { name: '再领用 无菌移液管' }).click();
  await expect(page.locator('#material-person')).toBeFocused();
  await expect(page.locator('#material-name')).toHaveValue(existingMaterial.name);
  await expect(page.locator('#material-quantity')).toHaveValue('1');
  await expect(page.locator('#material-person')).toHaveValue('');
  await expect(page.locator('#material-note')).toHaveValue('');
  await expect(page.locator('#material-date')).not.toHaveValue(/2026-10-06/);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '登记使用 探针' }).click();
  await expect(page.locator('[data-modal=inventory-detail] #inventory-detail-title')).toHaveText('探针');
  await page.keyboard.press('Escape');
  await page.locator('[data-record-scope=all]').click();
  await expect(repeat).toHaveCount(0);
  expect(writes).toHaveLength(0);
});

test('最近领用中的探针打开库存单元明细，不走普通扣库存表单', async ({ page }, testInfo) => {
  const material = { ...existingMaterial, name: '探针', trackingMode: 'tracked', availableQuantity: 0 };
  const writes = await serveWorkspace(page, {
    build: testInfo.project.name === 'desktop' ? local : hosted, materials: [material], recentlyUsedMaterialIds: [material.id],
  });
  await page.route('**/api/inventory-units?*', route => route.fulfill({ json: {
    material, summary: { sharedUsable: 0, reservedUsable: 5, unavailable: 0, total: 5 }, statuses: [], units: [],
  } }));
  await page.locator('[data-recent-item]', { hasText: '探针' }).click();
  await expect(page.locator('[data-modal=inventory-detail] #inventory-detail-title')).toHaveText('探针');
  await expect(page.locator('[data-tracking-total]')).toHaveText('5 盒');
  await expect(page.locator('[data-modal=transaction]')).toBeHidden();
  expect(writes).toHaveLength(0);
});

test('最近领用并排仅显示耗材名，选中后可修改数量再确认', { tag: '@workbench' }, async ({ page }, testInfo) => {
  const names = ['无水乙醇', '乙醇', '口罩'];
  const materials = names.map((name, i) => ({ ...existingMaterial, name, id: existingMaterial.id.slice(0, -1) + i }));
  const writes = await serveWorkspace(page, {
    materials, recentlyUsedMaterialIds: materials.map(item => item.id),
    build: testInfo.project.name === 'desktop' ? local : hosted,
  });
  const choices = page.locator('[data-recent-item]');
  await expect(choices).toHaveText(names);
  for (const width of [page.viewportSize().width, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const boxes = await choices.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
    expect(new Set(boxes.map(box => Math.round(box.top))).size).toBe(1);
    expect(boxes.every(box => box.right <= width && box.height >= 44)).toBe(true);
    await page.locator('[data-daily-recent]').screenshot({ path: testInfo.outputPath('recent-' + width + '.png') });
  }
  await choices.nth(1).click();
  await expect(page.locator('#material-name')).toHaveValue('乙醇');
  await expect(page.locator('#material-person')).toBeFocused();
  const plus = page.getByRole('button', { name: '数量加一' });
  const minus = page.getByRole('button', { name: '数量减一' });
  await expect(minus).toBeDisabled();
  await plus.click({ clickCount: 2 });
  await expect(page.locator('#material-quantity')).toHaveValue('3');
  await page.locator('#material-quantity').fill('5');
  await expect(plus).toBeDisabled();
  await minus.click();
  await expect(page.locator('#material-quantity')).toHaveValue('4');
  await page.locator('#material-quantity').fill('0.1');
  await plus.click();
  await expect(page.locator('#material-quantity')).toHaveValue('1.1');
  await minus.click();
  await expect(page.locator('#material-quantity')).toHaveValue('0.1');
  await expect(minus).toBeDisabled();
  await expect(page.locator('[data-transaction-form] button[type=submit]')).toBeInViewport({ ratio: 0.99 });
  expect(writes).toHaveLength(0);
});

test('配对机使用本人最近领用、默认数量和本机余量，提交一次且不提供中心建档', async ({ page }, testInfo) => {
  const fractional = { ...existingMaterial, id: 'low', name: '微量试剂', availableQuantity: 0.5, quantity: 0.5 };
  const writes = await serveWorkspace(page, {
    build: local, pairedTerminal: true, warehouseSettings: 'terminal', role: 'admin', owner: true,
    materials: [existingMaterial, fractional], recentlyUsedMaterialIds: [existingMaterial.id, fractional.id],
  });
  await expect(page.locator('.sidebar nav [data-open-settings] + [data-open-warehouse]')).toHaveAttribute('href', '/warehouse/?handoff=1');
  await expect(page.locator('[data-inventory-action=import]')).toHaveClass(/is-hidden/);
  await expect(page.locator('[data-recent-item]')).toHaveText([existingMaterial.name, fractional.name]);
  await page.locator('[data-recent-item="low"]').click();
  await expect(page.locator('#material-quantity')).toBeFocused();
  await expect(page.locator('#material-quantity')).toHaveValue('');
  await expect(page.locator('[data-amount-step="1"]')).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.locator('[data-recent-item]').first().click();
  const amount = page.locator('#material-quantity');
  const preview = page.locator('[data-out-balance]');
  await expect(amount).toHaveValue('1');
  await expect(preview).toHaveText('按本机记录，领用后还剩 4 盒');
  await expect(page.locator('#material-person')).toBeFocused();
  await page.getByRole('button', { name: '数量加一' }).click();
  await expect(preview).toContainText('还剩 3 盒');
  const save = page.locator('[data-transaction-form] button[type=submit]');
  await expect(save).toBeInViewport({ ratio: 0.99 });
  await page.screenshot({ path: testInfo.outputPath('paired.png'), animations: 'disabled' });
  await page.locator('[data-modal=transaction] [data-close-modal]').first().click();
  await page.locator('[data-open-modal=out]:visible').first().click();
  await page.locator('#material-name').fill(fractional.name);
  await expect(amount).toHaveValue('');
  await expect(page.locator('[data-amount-step="1"]')).toBeDisabled();
  await amount.fill('0.4');
  await expect(preview).toContainText('还剩 0.1 盒');
  await page.locator('[data-transaction-type=in]').click();
  await expect(preview).toContainText('入库后共 0.9 盒');
  await page.locator('[data-transaction-type=out]').click();
  expect(writes).toHaveLength(0);
  await save.click();
  await expect(page.locator('[data-modal=transaction]')).toBeHidden();
  expect(writes).toHaveLength(1);
  expect(writes[0].body).toMatchObject({ materialId: fractional.id, type: 'out', quantity: 0.4 });
});

test('分仓最近领用等选仓后再预填，切仓按该仓余量复核且保留手填值', async ({ page }) => {
  await page.route('**/api/warehouse-balances?*', route => route.fulfill({ json: [
    { id: 'a', name: '西仓', quantity: 0.5 }, { id: 'b', name: '东仓', quantity: 4.5 },
  ] }));
  const writes = await serveWorkspace(page, {
    build: local, warehouseSelection: true, materials: [existingMaterial], recentlyUsedMaterialIds: [existingMaterial.id],
  });
  await page.locator('[data-recent-item]').click();
  const amount = page.locator('#material-quantity');
  const preview = page.locator('[data-out-balance]');
  const picker = page.getByRole('combobox', { name: /登记仓库/ });
  await expect(picker).toContainText('请选择仓库');
  await expect(picker).toBeFocused();
  await expect(amount).toHaveValue('');
  await expect(preview).toBeHidden();
  const choose = async name => {
    await picker.click();
    await page.getByRole('option', { name }).click();
  };
  await choose(/东仓/);
  await expect(amount).toHaveValue('1');
  await expect(preview).toHaveText('所选仓库领用后还剩 3.5 盒');
  await expect(page.locator('#material-person')).toBeFocused();
  await choose(/西仓/);
  await expect(page.locator('#material-quantity')).toBeFocused();
  await expect(amount).toHaveValue('');
  await expect(page.locator('[data-amount-step="1"]')).toBeDisabled();
  await amount.fill('0.4');
  await expect(preview).toHaveText('所选仓库领用后还剩 0.1 盒');
  await choose(/东仓/);
  await expect(amount).toHaveValue('0.4');
  await expect(preview).toHaveText('所选仓库领用后还剩 4.1 盒');
  expect(writes).toHaveLength(0);
});

test('只有一个仓库时余量返回后进入去向，等待期间手动移开的焦点不被抢回', { tag: '@workbench' }, async ({ page }) => {
  let response;
  await page.route('**/api/warehouse-balances?*', async route => {
    await response.promise;
    await route.fulfill({ json: [{ id: 'a', name: '西仓', quantity: 5 }] });
  });
  const writes = await serveWorkspace(page, {
    build: local, warehouseSelection: true, materials: [existingMaterial], recentlyUsedMaterialIds: [existingMaterial.id],
  });
  for (const move of [false, true]) {
    response = Promise.withResolvers();
    await page.locator('[data-recent-item]').click();
    await expect(page.locator('[data-material-hint]')).toBeFocused();
    const amount = page.locator('#material-quantity');
    if (move) await amount.fill('2');
    response.resolve();
    await expect(page.getByRole('combobox', { name: /登记仓库/ })).toContainText('西仓');
    await expect(move ? amount : page.locator('#material-person')).toBeFocused();
    await expect(amount).toHaveValue(move ? '2' : '1');
    await page.keyboard.press('Escape');
  }
  expect(writes).toHaveLength(0);
});

test('领用单位随耗材锁定，切换、清空和新建不会带入旧单位', { tag: '@workbench' }, async ({ page }, testInfo) => {
  const build = testInfo.project.name === 'desktop' ? local : hosted;
  const writes = await serveWorkspace(page, { build, role: 'inventory', materials: [existingMaterial] });
  await page.locator('.mobile-register:visible, .dashboard-heading [data-open-modal=out]:visible').first().click();
  const form = page.locator('[data-transaction-form]');
  const name = form.locator('#material-name');
  const suffix = form.locator('#registration-unit');
  const unit = form.locator('#material-unit');
  await expect(name).toBeVisible();
  for (const query of ['', '无菌', existingMaterial.name, '']) {
    await name.fill(query);
    await expect(unit).toBeHidden();
    await expect(unit).toBeDisabled();
    await expect(suffix).toHaveText(query === existingMaterial.name ? existingMaterial.unit : '');
  }
  await page.locator('[data-transaction-type=in]').click();
  await name.fill('新建无尘纸');
  await expect(unit).toBeEditable();
  await expect(unit).toHaveValue('');
  await unit.fill('令');
  await form.locator('#material-quantity').fill('2');
  await page.screenshot({ path: testInfo.outputPath('custom.png'), animations: 'disabled' });
  await name.fill(existingMaterial.name);
  await expect(suffix).toHaveText(existingMaterial.unit);
  await expect(unit).toBeHidden();
  await page.locator('[data-transaction-type=out]').click();
  await expect(suffix).toHaveText(existingMaterial.unit);
  await expect(unit).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath('fixed.png'), animations: 'disabled' });
  expect(writes).toHaveLength(0);
});

test('手机领用一屏核对数量和单位，键盘缩小可视区时仍能保存', { tag: '@workbench' }, async ({ page }, testInfo) => {
  const writes = await serveWorkspace(page, { build: testInfo.project.name === 'desktop' ? local : hosted, materials: [existingMaterial] });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.mobile-nav [data-view-target="inventory"]').click();
  await page.locator('[data-inventory-body] button.stock-item').first().click();
  await page.locator('[data-info-register="out"]').click();
  const dialog = page.locator('[data-modal="transaction"]');
  await expect(page.locator('#material-person')).toBeFocused();
  const save = dialog.locator('button[type=submit]');
  const quantity = page.locator('#material-quantity');
  const unit = page.locator('#registration-unit');
  await expect(unit).toHaveText(existingMaterial.unit);
  await expect(page.locator('#material-unit')).toBeHidden();
  for (const [width, height] of [[390,844], [360,640], [320,568]]) {
    await page.setViewportSize({ width, height });
    await expect(save).toBeInViewport({ ratio: 0.99 });
    const group = dialog.locator('.quantity-stepper');
    // The entrance animation temporarily changes the offset parent.
    await dialog.locator('.modal').evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
    const layout = () => group.boundingBox();
    const before = await layout();
    await quantity.focus();
    await expect(group).toHaveCSS('outline-style', 'solid');
    await expect(group).toHaveCSS('outline-width', '2px');
    await expect(quantity).toHaveCSS('outline-style', 'none');
    await expect(quantity).toHaveCSS('box-shadow', 'none');
    expect(await layout()).toEqual(before);
    await page.screenshot({ path: testInfo.outputPath('quick-' + width + '.png'), animations: 'disabled' });
    await quantity.press('Tab');
    const increment = group.locator('[data-amount-step="1"]');
    await expect(increment).toBeFocused();
    await expect(increment).toHaveCSS('outline-offset', '-5px');
    await increment.press('Shift+Tab');
    await expect(quantity).toBeFocused();
    const qty = await quantity.boundingBox();
    const unitBox = await unit.boundingBox();
    expect(qty.y + qty.height / 2).toBeCloseTo(unitBox.y + unitBox.height / 2, 0);
    expect(qty.x + qty.width).toBeLessThanOrEqual(unitBox.x + 1);
    const [minus, plus] = await page.locator('[data-amount-step]').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
    expect(minus.y).toBeCloseTo(plus.y, 0);
    expect(minus.x + minus.width).toBeLessThan(qty.x);
    expect(unitBox.x + unitBox.width).toBeLessThan(plus.x);
    expect(Math.abs((qty.x + unitBox.x + unitBox.width) / 2 - (minus.x + plus.x + plus.width) / 2)).toBeLessThan(6);
    expect(Math.min(plus.width, minus.width, plus.height, minus.height)).toBeGreaterThanOrEqual(44);
    expect(await page.locator('[data-out-balance]').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await dialog.locator('.modal-body').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await quantity.focus();
  await page.setViewportSize({ width: 390, height: 410 });
  await quantity.fill('2');
  await expect(save).toBeInViewport({ ratio: 0.99 });
  await expect(quantity).toBeInViewport({ ratio: 0.99 });
  await page.screenshot({ path: testInfo.outputPath('keyboard.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  await dialog.locator('[data-close-modal]').first().click();
  await page.locator('[data-open-modal="out"]:visible').first().click();
  await page.locator('#material-name').fill(existingMaterial.name);
  await page.locator('.m3-autocomplete-option:visible').first().click();
  await expect(page.locator('#material-person')).toBeFocused();
  await page.setViewportSize({ width: 390, height: 410 });
  await expect(page.locator('#material-person')).toBeInViewport({ ratio: 0.99 });
  await expect(save).toBeInViewport({ ratio: 0.99 });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(quantity).toHaveValue('1');
  await expect(save).toBeInViewport({ ratio: 0.99 });
  await expect(page.locator('#material-note')).toBeHidden();
  await expect(save).toHaveText('确认领用 1 盒');
  const destination = page.locator('#material-person');
  await page.keyboard.type('A');
  for (const step of [1, -1, 1]) {
    const button = page.locator(`[data-amount-step="${step}"]`);
    if (testInfo.project.use.hasTouch) await button.tap();
    else await button.click();
    await expect(destination).toBeFocused();
  }
  await page.keyboard.type('101');
  await expect(destination).toHaveValue('A101');
  await expect(save).toHaveText('确认领用 2 盒');
  await quantity.fill('0.5');
  await expect(save).toHaveText('确认领用 0.5 盒');
  await page.screenshot({ path: testInfo.outputPath('regular.png'), animations: 'disabled' });
  await page.locator('[data-fast-more]').click();
  await expect(page.locator('#material-note')).toBeVisible();
  await expect(save).toBeInViewport({ ratio: 0.99 });
  await page.locator('#material-note').fill('试用');
  await dialog.locator('[data-transaction-type="in"]').click();
  await expect(page.locator('#material-note')).toBeVisible();
  await expect(page.locator('#material-note')).toHaveValue('试用');
  await expect(save).toHaveText('确认入库 0.5 盒');
  expect(writes).toHaveLength(0);
});

test('托管扫码枪支持入库，库存搜索框可识别标签，库存不足时不预填', { tag: '@workbench' }, async ({ page }, testInfo) => {
  const item = { ...existingMaterial, quantity: 0, availableQuantity: 0 };
  const writes = await serveWorkspace(page, { materials: [item] });
  await page.locator('.mobile-nav [data-open-scanner]:visible, .dashboard-heading [data-open-scanner]:visible').click();
  const code = page.locator('#scanner-code');
  const phone = testInfo.project.name.startsWith('mobile');
  if (phone) {
    await expect(code).toBeHidden();
    await expect(page.locator('.scanner-modal .team-qr-instructions')).toBeHidden();
    await expect(page.locator('[data-start-scanner]')).toBeInViewport();
  } else {
    await expect(code).toBeFocused();
  }
  await page.locator('[data-scan-transaction-type="in"]').click();
  await scanTestLabel(page, 'https://other.example.test/?material=17c8971b-caf2-4d27-a0a8-d9843e91477d', phone);
  await expect(page.locator('[data-scanner-status]')).toContainText('不在当前系统');
  await scanTestLabel(page, item.id, phone);
  const dialog = page.locator('[data-modal="transaction"]');
  await expect(dialog.locator('[data-transaction-type="in"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.locator('#material-name')).toHaveValue(item.name);
  await dialog.locator('[data-close-modal]').first().click();
  await page.locator('[data-view-target="inventory"]:visible').first().click();
  await page.locator('[data-inventory-body] button.stock-item', { hasText: item.name }).click();
  await expect(page.locator('[data-info-register="in"]')).toBeVisible();
  await expect(page.locator('[data-info-register="out"]')).toBeHidden();
  await page.locator('[data-modal="material-info"] .modal-footer [data-close-modal]').click();
  await page.locator('#inventory-search').fill(workspaceUrl + '/?material=' + item.id);
  await page.locator('#inventory-search').press('Enter');
  await expect(dialog.locator('#material-name')).toHaveValue(item.name);
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('#material-quantity')).toHaveValue('');
  expect(writes).toEqual([]);
});

test('工作台手机扫码启动时取景区和按钮不跳动，桌面按画幅预览，翻转不改变识别和写入', { tag: '@workbench' }, async ({ page }, testInfo) => {
  const camera = await installTestCamera(page);
  const phone = page.viewportSize().width <= 760;
  const writes = await serveWorkspace(page, { materials: [existingMaterial] });
  const frame = page.locator('[data-scanner-viewport]');
  const start = page.locator('[data-start-scanner]');
  const layout = () => page.locator('.scanner-modal, [data-scanner-viewport], .scanner-source-actions, .scanner-modal .modal-footer')
    .evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
  if (phone) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(() => { window.warehouseTestCamera.defer = true; });
  }
  for (const facing of ['user', 'environment']) {
    const portrait = phone && facing === 'environment';
    const [width, height] = portrait ? [540, 960] : [960, 540];
    await camera.setSize(width, height, facing);
    await page.locator('.mobile-nav [data-open-scanner]:visible, .dashboard-heading [data-open-scanner]:visible').click();
    await expect(start).toBeVisible();
    const idle = await layout();
    await start.click();
    if (phone) {
      await page.waitForFunction(() => Boolean(window.warehouseTestCamera.grant));
      expect(await layout()).toEqual(idle);
      await page.evaluate(() => {
        window.warehouseTestCamera.grant();
        delete window.warehouseTestCamera.grant;
      });
    }
    const mirror = page.locator('[data-scan-mirror]');
    const video = page.locator('[data-scanner-video]');
    await expect(frame).toHaveClass(/camera-active/);
    await expect.poll(() => video.evaluate(v => v.videoWidth)).toBe(width);
    await expect(mirror).toBeVisible({ visible: !phone });
    await expect(video).toHaveCSS('transform', !phone && facing === 'user' ? 'matrix(-1, 0, 0, 1, 0, 0)' : 'none');
    const viewport = await frame.boundingBox();
    const guide = await page.locator('.scanner-guide').boundingBox();
    const scale = Math.min(viewport.width / width, viewport.height / height);
    expect(guide.width).toBeCloseTo(Math.min(width, height) * scale * 0.82, 1);
    if (phone) {
      expect(await layout()).toEqual(idle);
      await expect(page.locator('.scanner-modal .modal-footer button')).toBeInViewport({ ratio: 0.99 });
    } else {
      expect(viewport.width / viewport.height).toBeCloseTo(width / height, 2);
      await mirror.click();
      await expect(mirror).toHaveAttribute('aria-pressed', String(facing !== 'user'));
    }
    if (facing === 'user') await page.locator('.scanner-modal').screenshot({ path: testInfo.outputPath('scanner.png') });
    await camera.show(workspaceUrl + '/?material=' + existingMaterial.id);
    await expect(page.locator('#material-person')).toBeFocused();
    await expect(page.locator('[data-modal=transaction]')).toBeVisible();
    await expect(page.locator('#material-name')).toHaveValue(existingMaterial.name);
    await expect.poll(camera.lastTrack).toBe('ended');
    await page.locator('[data-modal=transaction] [data-close-modal]').first().click();
  }
  expect(writes).toHaveLength(0);
});

test('托管导入携带预览基线，匹配规格并保留已有资料', async ({ page }) => {
  const item = { ...existingMaterial, spec: '20 mL', safetyStock: 3 };
  await serveWorkspace(page, { role: 'admin', owner: true, materials: [item] });
  await page.locator('[data-open-modal="in"]:visible').first().click();
  await page.locator('#material-name').fill('２０ml 管');
  await page.locator('.m3-autocomplete-option:visible').filter({ hasText: item.name }).click();
  await expect(page.locator('#material-quantity')).toBeFocused();
  await page.locator('[data-modal=transaction] [data-close-modal]').first().click();
  await page.locator('[data-view-target="inventory"]:visible').first().click();
  await page.locator('[data-inventory-more]').click();
  await page.locator('[data-inventory-action="import"]').click();
  const dialog = page.locator('[data-modal=import]');
  await dialog.locator('summary').click();
  await dialog.locator('[data-import-paste]').fill('耗材名称（必填）\t当前库存（必填）\t规格/型号（选填）\n无菌移液管\t4\t');
  const received = Promise.withResolvers();
  await page.route('**/api/import', async route => {
    received.resolve(route.request().postDataJSON());
    await route.fulfill({ status: 409, json: { error: '预览后有变化，请重新核对库存' } });
  });
  await dialog.locator('[data-confirm-import]').click();
  const { rows } = await received.promise;
  expect(rows[0]).toMatchObject({ sheetRow: 2, spec: '20 mL', safetyStock: 3, quantity: 4,
    expected: { id: item.id, quantity: 5, updatedAt: item.updatedAt, unit: item.unit } });
  await expect(dialog.locator('[data-confirm-import]')).toBeDisabled();
  await expect(dialog.locator('[data-import-refresh]')).toBeVisible();
});

test('只读成员可扫码查库存，不能进入出入库表单', { tag: '@workbench' }, async ({ page }) => {
  const writes = await serveWorkspace(page, { role: 'viewer', materials: [existingMaterial] });
  await expect(page.locator('body')).toHaveClass(/auth-ready/);
  await expect(page.locator('[data-current-role]').first()).toContainText('只读成员');
  await expect(page.locator('[data-open-modal="in"]:visible, [data-open-modal="out"]:visible')).toHaveCount(0);
  // Existing read-only accounts stay restricted, but are no longer assignable.
  await expect(page.locator('#member-role option[value="viewer"], #member-role option[value="admin"]')).toHaveCount(0);
  await expect(page.locator('[data-add-member], [data-member-action]:visible').first()).toBeHidden();
  await page.goto(workspaceUrl + '/?material=' + existingMaterial.id);
  await expect(page.locator('[data-material-info-title]')).toHaveText(existingMaterial.name);
  await expect(page.locator('[data-info-register]:visible')).toHaveCount(0);
  await expect(page.locator('[data-modal="transaction"]')).toBeHidden();
  expect(writes).toHaveLength(0);
});

test('空白自托管服务器可直接入库或导入，无需连接另一台服务器', async ({ page }) => {
  const writes = await serveWorkspace(page, { build: local, role: 'admin', owner: true, warehouseSettings: 'receiver' });
  const guide = page.locator('[data-first-ledger]');
  await expect(guide.locator('[data-first-inbound]')).toHaveAccessibleName(/登记第一笔入库/);
  await expect(guide.locator('[data-first-inbound]')).toBeVisible();
  await expect(guide.locator('[data-first-import]')).toBeVisible();
  await expect(guide.locator('[data-first-pair]')).toBeHidden();
  expect(writes).toHaveLength(0);
});

test('空白团队负责人可导入或只填三项入库，不显示本地恢复和配对', async ({ page }) => {
  const writes = await serveWorkspace(page, { role: 'admin', owner: true });
  const guide = page.locator('[data-first-ledger]');
  await expect(guide).toBeVisible();
  await expect(guide.locator('[data-first-pair], [data-first-restore]').filter({ visible: true })).toHaveCount(0);
  await guide.locator('[data-first-import]').click();
  const importDialog = page.locator('[data-modal=import]');
  await expect(importDialog).toBeVisible();
  await importDialog.locator('[data-close-modal]').first().click();
  await guide.getByRole('button', { name: /登记第一笔入库/ }).click();
  await expect(page.locator('[data-first-tools]')).toBeVisible();
  await expect(page.locator('#material-date')).toBeHidden();
  await expect(page.locator('#material-person')).toBeHidden();
  await expect(page.locator('[data-first-more]')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('dialog', { name: '登记入库' })).toBeVisible();
  await page.getByRole('button', { name: '取消', exact: true }).filter({ visible: true }).first().click();
  await guide.locator('[data-first-skip]').click();
  await expect(page.locator('.dashboard-heading')).toBeVisible();
  expect(writes).toHaveLength(0);
});

async function openSharedRegistration(page, options) {
  const writes = await serveWorkspace(page, options);
  await expect(page.locator('body')).toHaveClass(/auth-ready/);
  await expect(page.locator('html')).toHaveAttribute('data-team-workspace', '');
  await page.locator('[data-view="dashboard"] [data-open-modal="in"]').click();
  const dialog = page.getByRole('dialog', { name: '登记入库' });
  await expect(dialog).toBeVisible();
  return { dialog, writes };
}

test('共享库存为空时库存管理员可建档入库并提交表单发生时间', async ({ page }) => {
  const { dialog, writes } = await openSharedRegistration(page, { role: 'inventory' });
  const materialName = '首次入库移液吸头';
  await dialog.locator('#material-name').fill(materialName);
  await expect(dialog.locator('[data-new-material-fields]')).toBeVisible();
  await dialog.locator('#material-category').fill('常规耗材');
  await dialog.locator('#material-quantity').fill('2');
  await dialog.locator('#material-unit').fill('包');
  await expect(dialog.locator('#material-date')).toBeHidden();
  await dialog.locator('[data-fast-more]').click();
  await dialog.locator('#material-date').fill('2026-11-30T09:45');
  await dialog.getByRole('button', { name: '保存记录' }).click();

  await expect(page.locator('[data-toast-message]')).toHaveText('入库记录已保存');
  await expect(dialog).toBeHidden();
  expect(writes).toHaveLength(1);
  expect(writes[0].body).toMatchObject({
    type: 'in', materialName, quantity: 2, unit: '包', category: '常规耗材',
    occurredAt: '2026-11-30T01:45:00.000Z',
  });
  expect(writes[0].body).not.toHaveProperty('materialId');
  expect(writes[0].requestId).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i);
});

test('共享库存的普通成员只能选择已有耗材登记入库', { tag: '@workbench' }, async ({ page }) => {
  const { dialog, writes } = await openSharedRegistration(page, { role: 'member', materials: [existingMaterial] });
  const materialInput = dialog.locator('#material-name');
  const newFields = dialog.locator('[data-new-material-fields]');
  const hint = dialog.locator('[data-material-hint]');
  const save = dialog.locator('button[type=submit]');
  const toast = page.locator('[data-toast-message]');

  await materialInput.fill('无菌');
  await expect(newFields).toBeHidden();
  await expect(hint).toHaveText('匹配到已有耗材，请从候选菜单中选择');

  await materialInput.fill('未建档耗材');
  await expect(newFields).toBeHidden();
  await expect(hint).toHaveText('请选择已有耗材；新耗材请联系库存管理员建档');
  await dialog.locator('#material-quantity').fill('1');
  await save.click();
  await expect(toast).toHaveText('请选择候选项中的已有耗材；新耗材请联系库存管理员建档');
  await expect(dialog).toBeVisible();
  expect(writes).toHaveLength(0);

  await materialInput.fill('无菌');
  await dialog.getByRole('option', { name: new RegExp(existingMaterial.name) }).click();
  const unit = dialog.locator('#material-unit');
  await expect(newFields).toBeHidden();
  await expect(dialog.locator('#registration-unit')).toHaveText(existingMaterial.unit);
  await expect(unit).toBeHidden();
  await expect(unit).not.toBeEditable();
  await expect(save).toHaveText('确认入库 1 盒');
  await save.click();

  await expect(toast).toHaveText('入库记录已保存');
  expect(writes).toHaveLength(1);
  expect(writes[0].body).toMatchObject({
    type: 'in', materialId: existingMaterial.id, quantity: 1, unit: existingMaterial.unit,
  });
});

for (const [label, build] of [['云端', hosted], ['单机', local]]) {
  test(label + '手机登记展示存放位置，只有管理员入库可改资料', { tag: '@workbench' }, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 375, height: 740 });
    const material = { ...existingMaterial, storageLocation: '302 室 · B 柜 · 第 2 层', materialNote: '取用后请封好袋口' };
    await serveWorkspace(page, { build, role: build === hosted ? 'member' : 'inventory', materials: [material] });
    await page.goto(workspaceUrl);
    await page.locator('[data-open-modal=out]:visible').first().click();
    await page.locator('#material-name').fill(material.name);
    await page.locator('.m3-autocomplete-option:visible').first().click();
    await expect(page.locator('[data-entry-place]')).toContainText(material.storageLocation);
    await expect(page.locator('[data-entry-note]')).toHaveText(material.materialNote);
    await expect(page.locator('#entry-storage-location')).toBeHidden();
    await expect(page.locator('[data-transaction-form] button[type=submit]')).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath('out.png'), animations: 'disabled' });
    await page.locator('[data-transaction-type=in]').click();
    if (build === hosted) {
      await expect(page.locator('#entry-storage-location')).toBeHidden();
      await expect(page.locator('[data-entry-place]')).toBeVisible();
    } else {
      await expect(page.locator('#entry-storage-location')).toHaveValue(material.storageLocation);
      await expect(page.locator('#entry-material-note')).toHaveValue(material.materialNote);
      await page.screenshot({ path: testInfo.outputPath('intake.png'), animations: 'disabled' });
    }
  });
}
