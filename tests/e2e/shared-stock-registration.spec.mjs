import { expect, test } from '@playwright/test';
import { fileURLToPath } from 'node:url';

import { createBuildInfo } from '../../src/server/build-info.mjs';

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
async function serveWorkspace(page, { role = 'member', materials = [], build = hosted, signedIn = true, owner = false, warehouseSettings }) {
  const user = {
    id: '6af51843-e527-4dee-9e03-11aa91f54b33',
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
    members: [],
    materials,
    materialStats: [],
    inventorySummaries: [],
    expiryAlerts: [],
    transactions: [],
    transactionTotal: 0,
    recentlyUsedMaterialIds: [],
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
    if (url.origin !== workspaceUrl) return route.abort();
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
      return route.fulfill({ json: { ok: true } });
    }
    const asset = url.pathname === '/' ? '/index.html' : url.pathname;
    if (request.method() === 'GET' && /^\/(?:index\.html|manifest\.webmanifest|(?:_astro|icons)\/[\w.-]+)$/.test(asset)) {
      return route.fulfill({ path: fileURLToPath(new URL(`../../dist${asset}`, import.meta.url)) });
    }
    return route.fulfill({ status: 404 });
  });

  await page.goto(workspaceUrl);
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

test('只读成员可扫码查库存，不能进入出入库表单', async ({ page }) => {
  const writes = await serveWorkspace(page, { role: 'viewer', materials: [existingMaterial] });
  await expect(page.locator('body')).toHaveClass(/auth-ready/);
  await expect(page.locator('[data-current-role]').first()).toContainText('只读成员');
  await expect(page.locator('[data-open-modal="in"]:visible, [data-open-modal="out"]:visible')).toHaveCount(0);
  await expect(page.locator('#member-action-role option[value="viewer"]')).toHaveText('只读成员');
  await page.goto(workspaceUrl + '/?material=' + existingMaterial.id);
  await expect(page.locator('[data-material-info-title]')).toHaveText(existingMaterial.name);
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

test('空白团队仅向负责人显示首次入库，不显示本地恢复、导入和配对', async ({ page }) => {
  const writes = await serveWorkspace(page, { role: 'admin', owner: true });
  const guide = page.locator('[data-first-ledger]');
  await expect(guide).toBeVisible();
  await expect(guide.locator('[data-first-pair], [data-first-import], [data-first-restore]').filter({ visible: true })).toHaveCount(0);
  await guide.getByRole('button', { name: /登记第一笔入库/ }).click();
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

test('共享库存的普通成员只能选择已有耗材登记入库', async ({ page }) => {
  const { dialog, writes } = await openSharedRegistration(page, { role: 'member', materials: [existingMaterial] });
  const materialInput = dialog.locator('#material-name');
  const newFields = dialog.locator('[data-new-material-fields]');
  const hint = dialog.locator('[data-material-hint]');
  const save = dialog.getByRole('button', { name: '保存记录' });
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
  await expect(unit).toHaveValue(existingMaterial.unit);
  await expect(unit).not.toBeEditable();
  await save.click();

  await expect(toast).toHaveText('入库记录已保存');
  expect(writes).toHaveLength(1);
  expect(writes[0].body).toMatchObject({
    type: 'in', materialId: existingMaterial.id, quantity: 1, unit: existingMaterial.unit,
  });
});
