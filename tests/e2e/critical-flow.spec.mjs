import { expect, test } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { freePort } from '../../scripts/test-http-port.mjs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { installTestCamera, scanTestLabel } from './warehouse-test-camera.mjs';

const rootDir = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
let baseUrl;
let demoApp;

async function startApp(environment = {}) {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const tempRoot = await realpath(os.tmpdir());
  const dataDir = await mkdtemp(path.join(tempRoot, 'openlabstock-e2e-'));
  const profileData = environment.OPENLABSTOCK_WORKSPACE === 'local' ? path.join(dataDir, 'data') : dataDir;
  const appProcess = spawn(process.execPath, ['server.mjs'], {
    cwd: rootDir,
    env: { ...process.env, DATA_DIR: profileData, BACKUP_DIR: path.join(dataDir, 'backups'),
      HOST: '127.0.0.1', PORT: String(port), NODE_ENV: 'test', WAREHOUSE_TERMINAL: '1', ...environment },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverOutput = '';
  const collectOutput = (chunk) => {
    serverOutput = `${serverOutput}${chunk}`.slice(-12_000);
  };
  appProcess.stdout.on('data', collectOutput);
  appProcess.stderr.on('data', collectOutput);

  const stop = async () => {
    if (appProcess.exitCode === null && appProcess.signalCode === null) {
      const exited = new Promise((resolve) => appProcess.once('exit', resolve));
      appProcess.kill('SIGTERM');
      await exited;
    }
    const target = await realpath(dataDir);
    if (path.dirname(target) !== tempRoot || !path.basename(target).startsWith('openlabstock-e2e-')) {
      throw new Error(`Unexpected test data directory: ${target}`);
    }
    await rm(target, { recursive: true, force: true });
  };
  try {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      if (appProcess.exitCode !== null || appProcess.signalCode !== null) throw new Error(`OpenLabStock exited during startup:\n${serverOutput}`);
      try {
        const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) });
        await response.body?.cancel();
        if (response.ok) return { url, stop };
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`OpenLabStock did not become healthy:\n${serverOutput}`);
  } catch (error) {
    await stop();
    throw error;
  }
}

async function readBootstrap(page) {
  return page.evaluate(async () => {
    const response = await fetch('/api/bootstrap');
    if (!response.ok) throw new Error(`Bootstrap failed with ${response.status}`);
    return response.json();
  });
}

async function selectWarehouseMember(page, username) {
  await page.getByRole('searchbox', { name: '查找成员' }).fill(username);
  await page.locator('#member-results').getByText(username, { exact: true }).click();
}

test.beforeAll(async () => {
  demoApp = await startApp();
  baseUrl = demoApp.url;
});
test.afterAll(async () => { await demoApp?.stop(); });

test('统一搜索 · 设备精确命中优先于耗材前缀，支持键盘取消、直达与过期响应', { tag: ['@flow-equipment', '@workbench'] }, async ({ page }, testInfo) => {
  const center = await startApp();
  try {
    await page.request.post(center.url + '/api/login', { data: { username: 'student', password: 'demo123' } });
    await page.goto(center.url);
    await page.locator('[data-go-view="equipment"]').click();
    await page.locator('[data-eq-add]').click();
    await page.locator('#eq-name').fill('移液枪');
    await page.locator('#eq-location').fill('302 · B 柜');
    await page.locator('[data-modal=equipment] button[type=submit]').click();
    await expect(page.locator('.eq-detail').first()).toBeVisible();
    await page.goto(center.url);
    const field = page.locator('#global-search');
    const dialog = page.locator('[data-modal=search-results]');
    const choose = async query => { await field.fill(query); await field.press('Enter'); };
    await choose('移液枪');
    const choices = dialog.locator('button[data-result]:visible');
    await expect(choices.first()).toContainText('302 · B 柜');
    await expect(choices.nth(1)).toContainText('移液枪头');
    await expect(dialog.locator('.modal')).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('search-choices.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(field).toHaveValue('移液枪');
    await expect(field).toBeFocused();
    await choose('移液枪');
    await dialog.locator('[data-result=equipment]').click();
    await expect(page.locator('[data-eq-list]')).toContainText('302 · B 柜');
    await expect(page.locator('.view.active h1')).toBeFocused();
    await choose('移液枪');
    await dialog.locator('[data-result=stock]').click();
    await expect(page.locator('#inventory-search')).toHaveValue('移液枪');
    await expect(page.locator('[data-inventory-body]')).toContainText('移液枪头');
    await choose('移液枪');
    await dialog.locator('[data-result=records]').click();
    await expect(page.locator('#record-search')).toHaveValue('移液枪');
    await expect(page.locator('select[data-record-range]')).toHaveValue('all');
    await expect(page.locator('[data-records-body]')).toContainText('移液枪头');
    await choose('302');
    await expect(page.locator('[data-eq-search]')).toHaveValue('302');
    await expect(field).not.toBeFocused();
    let release;
    const paused = new Promise(resolve => { release = resolve; });
    await page.route('**/api/equipment?*', async route => {
      await paused;
      await route.fulfill({ json: { items: [{ name: '移液枪', location: '旧结果' }] } });
    });
    const pending = page.waitForRequest('**/api/equipment?*');
    await choose('移液枪');
    await pending;
    await field.fill('新查询');
    release();
    await expect(field).not.toHaveAttribute('aria-busy', 'true');
    await expect(dialog).toBeHidden();
    await expect(field).toHaveValue('新查询');
  } finally { await center.stop(); }
});

test('找设备 · 成员添加照片与备注，更新位置，管理员停用和报废', { tag: ['@flow-equipment', '@workbench'] }, async ({ page, browser }, testInfo) => {
  const center = await startApp();
  const admin = await browser.newContext({ viewport: page.viewportSize() });
  try {
    const api = center.url + '/api/equipment';
    const card = page.locator('[data-modal="equipment"]');
    const list = page.locator('[data-eq-list]');
    const form = card.locator('button[type=submit]');
    const act = key => card.locator('[data-eq="' + key + '"]').click();
    const snap = async name => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (process.env.EQUIPMENT_SCREENSHOTS) await page.screenshot({ animations:'disabled', path: path.join(process.env.EQUIPMENT_SCREENSHOTS, name + page.viewportSize().width + '.png') });
    };
    expect((await page.request.get(api)).status()).toBe(401);
    await page.request.post(center.url + '/api/login', { data: { username: 'student', password: 'demo123' } });
    await admin.request.post(center.url + '/api/login', { data: { username: 'admin', password: 'admin123' } });
    await page.goto(center.url);
    const before = await readBootstrap(page);
    const shortcut = page.locator('[data-go-view="equipment"]');
    await expect(shortcut).toHaveAccessibleName('找设备');
    await expect(shortcut).toHaveAccessibleDescription(/查位置/);
    await expect(page.locator('.dashboard-heading [data-eq-entry]')).toHaveCount(0);
    const summary = await page.locator('.summary-grid').boundingBox();
    const link = await shortcut.boundingBox();
    expect(link.y).toBeGreaterThanOrEqual(summary.y + summary.height);
    expect(link.width).toBeCloseTo(summary.width, 0);
    await snap('home');
    await shortcut.click();
    await page.locator('[data-eq-add]').click();
    await card.locator('#eq-name').fill('体视显微镜');
    await card.locator('#eq-location').fill('302 · B 柜');
    await card.locator('#eq-note').fill('物镜盒在下层');
    await card.locator('input[type=file]').last().setInputFiles(path.join(rootDir,'public/icons/openlabstock-192-v2.png'));
    await expect(card.locator('.eq-preview img')).toBeVisible();
    await snap('add');
    await form.click();
    await expect(list.locator('img')).toBeVisible();
    const result = await (await page.request.get(api + '?q=302b')).json();
    expect(result.items).toHaveLength(1);
    const { id, version, located } = result.items[0];
    expect(result.items[0].photo).toBeUndefined();
    const item = async () => (await (await page.request.get(api + '?id=' + id)).json()).item;
    const photo = (await item()).photo;
    expect(photo.startsWith('data:image/jpeg;base64,')).toBeTruthy();
    const change = { id, version, action:'state', state:'paused', reason:'送修' };
    expect((await page.request.post(api, {data:change})).status()).toBe(403);
    await list.locator('.eq-detail').click();
    await expect(card.locator('[data-eq="state"]')).toHaveCount(0);
    await act('edit');
    await card.locator('#eq-note').fill('配件另放');
    await form.click();
    await expect(list).toContainText('配件另放');
    expect((await item()).located).toEqual(located);
    expect((await item()).photo).toBe(photo);
    await list.locator('.eq-move').click();
    await card.locator('#eq-location').fill('设备室 2 号桌');
    expect((await admin.request.post(api, {data:{...change,version:2}})).ok()).toBeTruthy();
    await form.click();
    await expect(card.locator('.eq-error')).toContainText('重新打开');
    await act('reload');
    await expect(card).toContainText('送修');
    await act('move');
    await card.locator('#eq-location').fill('设备室 2 号桌');
    await form.click();
    await expect(list).toContainText('设备室');
    await expect(list).toContainText('停用');
    expect((await item()).version).toBe(4);
    await page.reload();
    await page.locator('[data-go-view="equipment"]').click();
    await page.locator('[data-eq-search]').fill('配件另放');
    await expect(list.locator('.eq-detail')).toBeVisible();
    await snap('list');
    await list.locator('.eq-detail').click();
    await act('zoom'); await act('back');
    await act('verify');
    await expect(card).toBeHidden();
    expect((await item()).state).toBe('paused');
    const manager = await admin.newPage();
    await manager.goto(center.url);
    await manager.locator('[data-go-view="equipment"]').click();
    await manager.locator('.eq-detail').click();
    await expect(manager.locator('[data-eq="state"]')).toBeVisible();
    if (process.env.EQUIPMENT_SCREENSHOTS) await manager.screenshot({animations:'disabled', path:path.join(process.env.EQUIPMENT_SCREENSHOTS, 'detail'+page.viewportSize().width+'.png')});
    await manager.locator('[data-eq="state"]').click();
    await manager.locator('[data-eq="retire"]').click();
    await manager.locator('#eq-reason').fill('已回收');
    await manager.locator('[data-eq-footer] button[type=submit]').click();
    await expect(manager.locator('.eq-detail')).toHaveCount(0);
    await page.locator('[data-eq-archive]').click();
    await expect(list).toContainText('已报废');
    await expect(list.locator('.eq-move')).toHaveCount(0);
    await list.locator('.eq-detail').click();
    await expect(card).toContainText('已回收');
    await expect(card.locator('[data-eq="edit"]')).toHaveCount(0);
    const final = await item();
    expect(final.history).toHaveLength(6);
    expect(final.photo).toBe(photo);
    const after = await readBootstrap(page);
    expect(after.materials).toEqual(before.materials);
    expect(after.transactions).toEqual(before.transactions);
  } finally { await admin.close(); await center.stop(); }
});

test('成员工具按权限展示，窄屏中添加成员不换行，键盘可打开并返回', { tag: ['@flow-login', '@workbench'] }, async ({ page }) => {
  for (const username of ['admin', 'student']) {
    const response = await page.request.post(baseUrl + '/api/login', { data: { username, password: username === 'admin' ? 'admin123' : 'demo123' } });
    expect(response.ok()).toBeTruthy();
    await page.goto(baseUrl + '/?view=members');
    const view = page.locator('[data-view="members"]');
    const trigger = view.locator('[data-member-tools] summary');
    const add = view.getByRole('button', { name: '添加成员', exact: true });
    await expect(trigger).toBeVisible();
    await expect(add).toBeVisible({ visible: username === 'admin' });
    await expect(view.locator('[data-open-permissions]')).toBeHidden();
    for (const width of [320, 390, 900, 1366]) {
      await page.setViewportSize({ width, height: 740 });
      const head = await view.locator('h1').boundingBox();
      const more = await trigger.boundingBox();
      expect(more.y).toBeLessThan(head.y + head.height);
      expect(more.y + more.height).toBeGreaterThan(head.y);
      if (username === 'admin') {
        const primary = await add.boundingBox();
        expect(primary.x).toBeGreaterThan(head.x + head.width);
        expect(primary.height).toBeLessThan(55);
      }
      await trigger.focus();
      await page.keyboard.press('Enter');
      await expect(view.locator('[data-open-permissions]')).toBeInViewport();
      await expect(view.locator('[data-manage-warehouse-badges]')).toBeVisible({ visible: username === 'admin' });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.keyboard.press('Escape');
      await expect(trigger).toBeFocused();
      await expect(view.locator('[data-open-permissions]')).toBeHidden();
    }
    await trigger.click();
    await view.locator('[data-open-permissions]').click();
    await expect(page.locator('[data-modal="permissions"]')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(view.locator('[data-open-permissions]')).toBeHidden();
    await trigger.click();
    await view.locator('h1').click();
    await expect(view.locator('[data-open-permissions]')).toBeHidden();
    await page.request.post(baseUrl + '/api/logout');
  }
});

test('工作台常用操作、独立个人码与手机底栏', { tag: ['@flow-login', '@workbench'] }, async ({ page }, testInfo) => {
  await page.request.post(baseUrl + '/api/login', { data: { username: 'admin', password: 'admin123' } });
  await page.goto(baseUrl);
  const bar = page.locator('.mobile-nav');
  await expect(page.locator('[data-open-personal-code]')).toHaveAttribute('href', baseUrl + '/warehouse/?mine=1');
  await expect(page.locator('[data-open-personal-code]')).toBeVisible();
  if (!testInfo.project.name.startsWith('mobile')) {
    await expect(bar).toBeHidden();
    await expect(page.locator('.dashboard-heading [data-open-scanner]')).toBeVisible();
    await page.locator('.dashboard-heading [data-open-modal="out"]').click();
    await expect(page.locator('[data-modal=transaction]')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.locator('.sidebar [data-view-target=transactions]').click();
    await expect(page.locator('[data-record-scope=all]')).toHaveAttribute('aria-pressed', 'true');
    return;
  }
  await expect(bar).toBeVisible();
  for (const width of [320, 390, 412]) {
    await page.setViewportSize({ width, height: 660 });
    expect(await page.locator('.low-stock-panel .stock-table td').evaluateAll(cells =>
      cells.every(cell => cell.scrollWidth <= cell.clientWidth + 1))).toBe(true);
    await bar.getByText('库存', { exact: true }).click();
    await expect(page.locator('[data-view=inventory]')).toBeVisible();
    await expect(page.locator('#inventory-search')).not.toBeFocused();
    const rects = await bar.locator('button:visible').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
    expect(rects).toHaveLength(5);
    expect(Math.abs(rects[2].left + rects[2].width / 2 - width / 2)).toBeLessThan(1);
    for (const [i, box] of rects.entries()) {
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
      expect(box.bottom).toBeLessThanOrEqual(660);
      expect(box.y + box.height / 2).toBeCloseTo(rects[0].y + rects[0].height / 2, 0);
      expect(box.left).toBeGreaterThanOrEqual(rects[i - 1]?.right ?? 0);
    }
    await bar.getByText('我的记录').click();
    await expect(page.locator('[data-record-scope=mine]')).toHaveAttribute('aria-pressed', 'true');
    await page.locator('[data-record-scope=all]').click();
    await expect(bar.getByText('我的记录')).not.toHaveClass(/active/);
    await bar.locator('.mobile-register').click();
    await expect(page.locator('[data-modal=transaction]')).toBeVisible();
    await page.keyboard.press('Escape');
    await bar.getByText('首页').click();
  }
});

test('配对工作台联网登录后可从个人码和我的账号短时查看本人码', { tag: '@flow-sync' }, async ({ page, browser }, testInfo) => {
  const password = 'test-terminal-password';
  const terminal = await startApp({ NODE_ENV: 'production', OPENLABSTOCK_PORTABLE: '1', INITIAL_ADMIN_PASSWORD: password });
  const center = await startApp({ WAREHOUSE_TERMINAL: '0' });
  const remote = await browser.newContext();
  const post = async (client, origin, path, data) => {
    const response = await client.post(origin + '/api/' + path, { data });
    expect(response.ok(), path + ' ' + response.status()).toBeTruthy();
    return response.json();
  };
  try {
    const settings = 'warehouse-sync/settings';
    await post(remote.request, center.url, 'login', { username: 'admin', password: 'admin123' });
    const { code } = await post(remote.request, center.url, settings, { action: 'pairing-code', origin: center.url });
    const local = (path, body) => post(page.request, terminal.url, path, body);
    await local('login', { username: 'warehouse-admin', password });
    const { confirmation } = await local(settings, { action: 'test', code });
    await local(settings, { action: 'pair', code, confirmation });
    await page.goto(terminal.url);
    await expect(page.locator('body')).toHaveClass(/auth-ready/);
    await expect(page.locator('.topbar [data-terminal-code]')).toBeHidden();
    await page.context().clearCookies();
    await local('login', { username: 'student', password: 'demo123' });
    await page.reload();
    const id = '9c10ad1c-b4f1-4aec-955f-0ff04c4e1fe0';
    const fromTerminal = await local('warehouse/member-management', { resource:'equipment', method:'POST',
      payload: { id, action:'create', name:'台秤', location:'靠窗' } });
    expect(fromTerminal.id).toBe(id);
    const synced = await remote.request.get(center.url + '/api/equipment?id=' + id);
    expect((await synced.json()).item.location).toBe('靠窗');
    const canvas = page.locator('[data-terminal-code-dialog] canvas');
    await page.locator('.topbar [data-terminal-code]').click();
    await expect(canvas).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await expect(canvas).toHaveJSProperty('width', 0);
    if (testInfo.project.name.startsWith('mobile')) {
      const settingsPanel = await openSystemSettings(page, testInfo);
      if (!await settingsPanel.locator('[data-terminal-code]').isVisible()) {
        await selectSettingsCategory(settingsPanel, 'account');
      }
    } else await page.locator('[data-open-account-settings]').click();
    await page.locator('[data-my-warehouse-credentials] [data-terminal-code]').click();
    await expect(canvas).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(canvas).toHaveJSProperty('width', 0);
  } finally {
    await remote.close();
    await terminal.stop();
    await center.stop();
  }
});

test('单机断外网手工出入库、盘点、导出并用下载的备份换电脑继续登记', { tag: '@flow-restore' }, async ({ page }, testInfo) => {
  const portable = { NODE_ENV: 'production', OPENLABSTOCK_PORTABLE: '1', OPENLABSTOCK_WORKSPACE: 'local' };
  const oldPassword = 'warehouse-source-fixture-123';
  const newPassword = 'warehouse-target-fixture-456';
  const source = await startApp({ ...portable, INITIAL_ADMIN_PASSWORD: oldPassword });
  let target;
  try {
    await page.route('**/*', (route) => {
      const { hostname } = new URL(route.request().url());
      return hostname === '127.0.0.1' ? route.continue() : route.abort();
    });
    const username = 'warehouse-admin';
    const login = (origin, password) => page.request.post(`${origin}/api/login`, { data: { username, password } });
    const post = (origin, endpoint, data) => page.request.post(`${origin}${endpoint}`, { data, headers: { Origin: origin } });
    await page.goto(source.url);
    await expect(page.locator('#login-username')).toHaveValue(username);
    await expect(page.locator('[data-login-username-hint]')).toContainText(username);
    await page.locator('#login-password').fill('invalid-fixture-password');
    await page.locator('[data-login-form] button[type="submit"]').click();
    await expect(page.locator('[data-login-error]')).toContainText('账号或密码不正确');
    const recovery = page.getByText('忘记密码？', { exact: true });
    const help = page.getByRole('dialog', { name: '忘记密码' });
    const submit = page.locator('[data-login-form] [type="submit"]');
    const entry = page.locator('[data-login-warehouse] a');
    const positions = async () => [await submit.boundingBox(), await entry.boundingBox()];
    const beforeHelp = await positions();
    await recovery.press('Enter');
    await expect(help).toBeVisible();
    expect(await positions()).toEqual(beforeHelp);
    await expect(page.locator('[data-local-password-recovery]')).toContainText('通知区的 OpenLabStock 图标，选择「重置本机管理员密码」');
    await expect(page.locator('[data-local-password-recovery]')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize().width);
    if (process.env.WAREHOUSE_QA_SCREENSHOTS) {
      await page.screenshot({ path: testInfo.outputPath('password-recovery-help.png'), fullPage: true });
    }
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-local-password-recovery]')).toBeHidden();
    await expect(recovery).toBeFocused();
    await expect(page.locator('#login-password')).toHaveValue('invalid-fixture-password');
    if (testInfo.project.name === 'desktop') {
      const original = page.viewportSize();
      await page.setViewportSize({ width: 1024, height: 576 });
      await expect(entry).toBeInViewport({ ratio: 1 });
      await recovery.click();
      await expect(help).toBeInViewport({ ratio: 1 });
      await help.getByRole('button', { name: '关闭' }).click();
      await page.setViewportSize({ width: 900, height: 320 });
      await recovery.click();
      await expect(help).toBeInViewport({ ratio: 1 });
      const lastLine = help.getByText('库存、流水和成员资料会保留，不必重装。');
      await lastLine.scrollIntoViewIfNeeded();
      await expect(lastLine).toBeInViewport();
      const back = help.getByRole('button', { name: '返回登录' });
      await expect(back).toBeInViewport({ ratio: 1 });
      await back.click();
      await expect(help).toBeHidden();
      await page.evaluate(() => document.body.scrollTop = document.body.scrollHeight);
      await expect(entry).toBeInViewport({ ratio: 1 });
      await page.setViewportSize(original);
    }
    await page.locator('#login-password').fill(oldPassword);
    await page.locator('[data-login-form] button[type="submit"]').click();
    await expect(page.locator('body')).toHaveClass(/auth-ready/);
    expect((await login(source.url, oldPassword)).ok()).toBeTruthy();
    const { id: groupId, name: groupName } = (await readBootstrap(page)).groups[0];
    const member = await post(source.url, '/api/users', { name: '单机迁移测试成员', username: 'move_fixture', password: 'warehouse-member-fixture', role: 'member', groupId });
    expect(member.status()).toBe(201);
    const memberId = (await member.json()).user.id;
    const materialName = '迁移测试手套';
    const stock = await post(source.url, '/api/materials', { name: materialName, unit: '盒', category: '迁移验收' });
    expect(stock.status()).toBe(201);
    const materialId = (await stock.json()).material.id;
    expect((await post(source.url, '/api/admin/startup', { page: 'warehouse' })).ok()).toBe(true);
    await page.goto(source.url + '/launch');
    for (const [direction, quantity, label, destination] of [['入库', 16, '来源', '本机供货'], ['出库', 3, '去向', '实验室']]) {
      await page.getByText('使用账号密码', { exact: true }).click();
      await page.getByLabel('账号', { exact: true }).fill('move_fixture');
      await page.getByLabel('密码', { exact: true }).fill('warehouse-member-fixture');
      await page.getByRole('button', { name: '开始登记' }).click();
      await expect(page.locator('#member-name')).toHaveText('单机迁移测试成员');
      await page.getByText(direction, { exact: true }).click();
      await page.getByLabel('扫码或查找物品').fill(materialName);
      await page.getByRole('button', { name: '查找' }).click();
      await page.locator('#search-results button').first().click();
      await page.getByLabel(materialName + '数量').fill(String(quantity));
      await page.getByLabel(label, { exact: true }).fill(destination);
      await page.getByRole('button', { name: '确认' + direction }).click();
      await expect(page.locator('#notice')).toHaveText('1 项' + direction + '登记已保存在这台电脑。');
      await expect(page.locator('#cart li')).toHaveCount(0);
    }
    expect((await login(source.url, oldPassword)).ok()).toBeTruthy();
    const task = await post(source.url, '/api/stocktakes', { title: '迁移前盘点', materialId });
    expect(task.status()).toBe(201);
    const { stocktake } = await task.json();
    expect(stocktake.items[0].expectedQuantity).toBe(13);
    const stocktakePath = '/api/stocktakes/' + stocktake.id;
    const count = await page.request.patch(source.url + stocktakePath + '/items/' + stocktake.items[0].id, {
      headers: { Origin: source.url }, data: { countedQuantity: 12, reason: '盘亏一盒', resolutionNote: '已复核' },
    });
    expect(count.ok()).toBe(true);
    expect((await post(source.url, stocktakePath + '/complete', {})).ok()).toBe(true);
    await page.goto(source.url);
    await expect(page.locator('body')).toHaveClass(/auth-ready/);
    const sourceData = await readBootstrap(page);
    expect(sourceData.transactionTotal).toBe(3);
    expect(sourceData.transactions).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'in', quantity: 16, userId: memberId, sourceType: 'manual', groupId, groupName }),
      expect.objectContaining({ type: 'out', quantity: 3, userId: memberId, sourceType: 'manual', groupId, groupName }),
      expect.objectContaining({ type: 'out', quantity: 1, sourceType: 'inventory_adjustment' }),
    ]));
    const nav = testInfo.project.name.startsWith('mobile') ? '.mobile-nav' : '.sidebar';
    await page.locator(nav + ' [data-view-target="inventory"]').click();
    await page.locator('[data-inventory-more]').click();
    const exporting = page.waitForEvent('download');
    await page.locator('[data-inventory-action="export"]').click();
    const XLSX = await import('xlsx');
    const workbook = XLSX.read(await readFile(await (await exporting).path()));
    const rows = name => XLSX.utils.sheet_to_json(workbook.Sheets[name]);
    expect(rows('可导入库存')).toEqual([expect.objectContaining({ 耗材名称: materialName, 当前库存: 12 })]);
    expect(rows('分组耗材消耗')).toEqual([expect.objectContaining({
      组织分组: groupName, 耗材名称: materialName, 累计出库: 3, 操作成员: '单机迁移测试成员',
    })]);

    await selectSettingsCategory(await openSystemSettings(page, testInfo), 'data');
    await expect(page.getByLabel('OpenLabStock 备份文件')).toBeHidden();
    const photo = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 32;
      canvas.getContext('2d').fillRect(0, 0, 16, 16);
      return canvas.toDataURL('image/jpeg');
    });
    const gear = '59a46c98-9f2c-403e-86e5-73ab535e43c1';
    expect((await post(source.url, '/api/equipment', { action:'create', id:gear, name:'测温仪',
      location:'A 柜', note:'蓝色', photo, thumbnail:photo })).ok()).toBeTruthy();
    expect((await post(source.url, '/api/equipment', { action:'move', id:gear, version:1, location:'B 柜' })).ok()).toBeTruthy();
    const downloaded = page.waitForEvent('download');
    await page.getByRole('button', { name: '下载完整备份' }).click();
    const backup = await downloaded;
    const backupPath = testInfo.outputPath(backup.suggestedFilename());
    await backup.saveAs(backupPath);
    const sourceCookies = await page.context().cookies(source.url);

    await page.context().clearCookies();
    target = await startApp({ ...portable, INITIAL_ADMIN_PASSWORD: newPassword });
    expect((await login(target.url, newPassword)).ok()).toBeTruthy();
    const snapshot = async () => {
      expect((await post(target.url, '/api/admin/backup-copy', { action: 'retry' })).ok()).toBeTruthy();
      const status = await page.request.get(target.url + '/api/admin/maintenance-status?scope=automatic-backup');
      const info = await status.json();
      expect(info.automaticBackup.status).toBe('ok');
      return info.automaticBackup.sha256;
    };
    const previousDigest = await snapshot();
    await page.goto(target.url);
    expect((await readBootstrap(page)).materials.some(({ id }) => id === materialId)).toBe(false);
    const targetCookies = await page.context().cookies(target.url);
    const dialog = await openSystemSettings(page, testInfo);
    await selectSettingsCategory(dialog, 'data');
    const openRestore = () => dialog.getByText('从备份恢复 / 换电脑', { exact: true }).click();
    const file = dialog.getByLabel('OpenLabStock 备份文件');
    const password = dialog.getByLabel('当前系统管理员密码');
    const authorize = dialog.getByRole('button', { name: '验证密码' });
    const restore = dialog.getByRole('button', { name: '替换并恢复', exact: true });
    const status = dialog.locator('[data-database-restore-status]');
    const verifyPassword = async (value) => { await password.fill(value); await password.press('Enter'); };
    const confirmRestore = async expectedStatus => {
      await restore.click();
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === target.url + '/api/admin/database-restore' && r.request().method() === 'POST'),
        page.getByRole('button', { name: '确认替换并恢复' }).click(),
      ]);
      // Chromium may evict the response body of a file-backed upload. The UI
      // checks the JSON receipt; verify committed data after signing in below.
      expect(response.status(), await status.textContent() ?? '数据库恢复请求').toBe(expectedStatus);
    };
    await openRestore();
    await expect(authorize).toBeDisabled();
    await file.setInputFiles(backupPath);
    await verifyPassword(oldPassword);
    await expect(status).toHaveText('当前密码不正确');
    await expect(password).toBeFocused();
    await expect(restore).toBeHidden();
    await verifyPassword(newPassword);
    await expect(restore).toBeFocused();
    await expect(status).toContainText('系统管理员密码已验证');
    await expect(password).toBeHidden();
    await expect(authorize).toBeHidden();
    await expect(password).toHaveValue('');
    await restore.click();
    const confirmation = page.getByRole('alertdialog');
    await expect(confirmation).toContainText(backup.suggestedFilename());
    await expect(confirmation.getByRole('button', { name: '取消' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(confirmation).toBeHidden();
    await expect(restore).toBeFocused();
    expect((await readBootstrap(page)).transactionTotal).toBe(0);
    const longName = 'backup-' + 'a'.repeat(128) + '.sqlite';
    await file.setInputFiles({ name: longName, mimeType: 'application/vnd.sqlite3', buffer: await readFile(backupPath) });
    await expect(restore).toBeHidden();
    await expect(password).toBeEnabled();
    await expect(status).toContainText('已识别 SQLite 格式');
    await verifyPassword(newPassword);
    await restore.click();
    await expect(confirmation).toContainText(longName);
    expect(await confirmation.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await confirmation.getByRole('button', { name: '取消' }).click();
    await selectSettingsCategory(dialog, 'account');
    await selectSettingsCategory(dialog, 'data');
    await expect(file).toBeHidden();
    await openRestore();
    await expect(file).toHaveValue('');
    await expect(restore).toBeHidden();

    await file.setInputFiles({ name: 'invalid-test.sqlite', mimeType: 'application/vnd.sqlite3', buffer: Buffer.from('not a sqlite database') });
    await expect(status).toContainText('文件不是有效的 SQLite 数据库');
    await expect(restore).toBeHidden();
    await expect(password).toBeDisabled();
    await expect(authorize).toBeDisabled();
    await file.setInputFiles({ name: 'truncated.sqlite', mimeType: 'application/vnd.sqlite3', buffer: (await readFile(backupPath)).subarray(0, 128) });
    await verifyPassword(newPassword);
    await confirmRestore(400);
    await expect(status).toContainText('原数据库已保留');
    await expect(restore).toBeHidden();
    expect((await readBootstrap(page)).transactionTotal).toBe(0);

    await file.setInputFiles(backupPath);
    await verifyPassword(newPassword);
    await expect(restore).toBeEnabled();
    if (testInfo.project.name !== 'tablet-900x1200') {
      await restore.scrollIntoViewIfNeeded();
      await dialog.locator('.modal').screenshot({ path: testInfo.outputPath('restore-settings.png') });
    }
    await confirmRestore(200);
    await expect(page.locator('[data-login-notice]')).toHaveText('恢复完成，请使用备份里的账号和密码登录。');
    await expect(page.locator('[data-login-notice]')).toBeVisible();
    await expect(page.locator('[data-login-error]')).toBeEmpty();
    for (const cookies of [sourceCookies, targetCookies]) {
      const cookie = cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
      expect(cookie).not.toBe('');
      expect((await page.request.get(`${target.url}/api/bootstrap`, { headers: { Cookie: cookie } })).status()).toBe(401);
    }
    expect((await login(target.url, newPassword)).ok()).toBe(false);
    await page.locator('#login-username').fill(username);
    await page.locator('#login-password').fill(oldPassword);
    await page.locator('[data-login-form] button[type="submit"]').click();
    await expect(page.locator('body')).toHaveClass(/auth-ready/);
    expect(await snapshot()).not.toBe(previousDigest);
    const restoredGear = await (await page.request.get(target.url + '/api/equipment?id=' + gear)).json();
    expect(restoredGear.item).toMatchObject({ name:'测温仪', location:'B 柜', note:'蓝色', photo, thumbnail:photo });
    expect(restoredGear.item.history.map(h => h.location)).toEqual(['B 柜', 'A 柜']);
    const targetData = await readBootstrap(page);
    expect(targetData.transactionTotal).toBe(sourceData.transactionTotal);
    expect(targetData.startupPage).toBe('workbench');
    const restoredTask = await page.request.get(target.url + stocktakePath);
    expect((await restoredTask.json()).stocktake.items[0]).toMatchObject({ countedQuantity: 12, expectedQuantity: 13 });
    expect(targetData.materials.find(({ id }) => id === materialId)).toMatchObject({ quantity: 12 });
    expect(targetData.transactions).toEqual(sourceData.transactions);
    expect(targetData.members.find(({ id }) => id === memberId)).toMatchObject({ name: '单机迁移测试成员', groupId });
    const use = await post(target.url, '/api/transactions', { type: 'out', materialId, quantity: 2, counterparty: '迁移后登记' });
    expect(use.status()).toBe(201);
    expect((await readBootstrap(page)).materials.find(({ id }) => id === materialId)).toMatchObject({ quantity: 10 });
  } finally {
    await Promise.all([source.stop(), target?.stop()]);
  }
});

test('Excel 导出回读，改表后仅登记实际差额，拒绝误识别的列和日期', { tag: '@flow-first-ledger' }, async ({ page }) => {
  const password = 'inventory-round-trip';
  const app = await startApp({ NODE_ENV: 'production', OPENLABSTOCK_PORTABLE: '1', OPENLABSTOCK_WORKSPACE: 'local', INITIAL_ADMIN_PASSWORD: password });
  try {
    const post = (route, data) => page.request.post(app.url + route, { data, headers: { Origin: app.url } });
    expect((await post('/api/login', { username: 'warehouse-admin', password })).ok()).toBe(true);
    expect((await post('/api/import', { rows: [
      { name: '手套 M', category: '防护', unit: '盒', spec: '100只/盒', quantity: 10, safetyStock: 2 },
      { name: '样品管', unit: '包', spec: '0012', quantity: 0 },
    ] })).ok()).toBe(true);
    await page.goto(app.url);
    await page.locator('[data-view-target=inventory]:visible').first().click();
    const original = await readBootstrap(page);
    await page.locator('[data-inventory-more]').click();
    const downloading = page.waitForEvent('download');
    await page.locator('[data-inventory-action="export"]').click();
    const content = await readFile(await (await downloading).path());
    const xlsx = await import('xlsx');
    const book = xlsx.read(content);
    const sheet = book.Sheets['可导入库存'];
    const rows = xlsx.utils.sheet_to_json(sheet);
    expect(rows).toContainEqual(expect.objectContaining({ 耗材名称: '样品管', 规格: '0012', 当前库存: 0, 单位: '包' }));
    const row = 2 + rows.findIndex(item => item.耗材名称 === '手套 M');
    expect(row).toBeGreaterThan(1);
    await page.locator('[data-inventory-more]').click();
    await page.locator('[data-inventory-action="import"]').click();
    const dialog = page.locator('[data-modal=import]');
    const summary = dialog.locator('[data-import-summary]');
    const confirm = dialog.locator('[data-confirm-import]');
    const upload = (buffer = xlsx.write(book, { type: 'buffer', bookType: 'xlsx' })) =>
      dialog.locator('[data-import-file]').setInputFiles({
        name: '盘点.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer,
      });
    // Chinese Excel CSV without a BOM. A full-width count and an alternate unit header.
    await dialog.locator('[data-import-file]').setInputFiles({
      name: '中文.csv', mimeType: 'text/csv', buffer: Buffer.from('ceefc1cfc3fbb3c62cb5b1c7b0bfe2b4e62cbcc6c1bfb5a5cebb2cb9e6b8f1202f20d0cdbac50acedebefab9dc2ca3b22cbad02cb4f3bac5', 'hex'),
    });
    await expect(dialog.locator('[data-import-review]')).toContainText('无菌管 · 大号');
    await expect(dialog.locator('[data-import-review]')).toContainText('2 盒');
    await upload(content);
    await expect(summary).toContainText('无需导入');
    await expect(confirm).toBeDisabled();
    sheet.E1 = { t: 's', v: '未知单位字段' };
    await upload();
    await expect(summary).toContainText('无法识别列');
    sheet.E1 = { t: 's', v: '库存单位' };
    sheet['C' + row] = { t: 'd', v: new Date(2026, 0, 2), z: 'yyyy-mm-dd' };
    await upload();
    await expect(summary).toContainText('被识别为日期');
    await expect(confirm).toBeDisabled();
    xlsx.utils.sheet_add_aoa(sheet, [['盘点日期'], [new Date(2026, 0, 2)]], { origin: 'G1', cellDates: true });
    sheet['C' + row] = { t: 'n', v: 7.5 };
    delete sheet['E' + row];
    await upload();
    await expect(dialog.locator('[data-import-review]')).toContainText('10 盒 → 7.5 盒');
    await confirm.click();
    await expect(dialog).toBeHidden();
    const updated = await readBootstrap(page);
    expect(updated.transactionTotal).toBe(original.transactionTotal + 1);
    expect(updated.transactions).toContainEqual(expect.objectContaining({ type: 'out', quantity: 2.5, unit: '盒' }));
    expect(updated.materials.find(item => item.name === '手套 M')).toMatchObject({ quantity: 7.5, unit: '盒', category: '防护', spec: '100只/盒', safetyStock: 2 });
  } finally { await app.stop(); }
});

test('日常库存：预览表格、防止旧库存覆盖、快速领用及按实际数量更正', { tag: ['@flow-first-ledger', '@workbench'] }, async ({ page }, testInfo) => {
  const password = 'daily-stock-test';
  const app = await startApp({ NODE_ENV: 'production', OPENLABSTOCK_PORTABLE: '1', OPENLABSTOCK_WORKSPACE: 'local', INITIAL_ADMIN_PASSWORD: password });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const post = (route, data) => page.request.post(app.url + route, { data, headers: { Origin: app.url } });
    expect((await post('/api/login', { username: 'warehouse-admin', password })).ok()).toBe(true);
    await page.goto(app.url);
    await page.locator('[data-first-import]').click();
    const modal = page.locator('[data-modal="import"]');
    const confirm = modal.locator('[data-confirm-import]');
    const preview = modal.locator('[data-import-review]');
    const xlsx = await import('xlsx');
    const downloaded = page.waitForEvent('download');
    await modal.locator('[data-download-template]').click();
    const template = await downloaded;
    expect(template.suggestedFilename()).toMatch(/导入模板\.xlsx$/);
    const blank = xlsx.read(await readFile(await template.path()));
    expect(blank.SheetNames).toEqual(['可导入库存', '填写说明']);
    const source = blank.Sheets['可导入库存'];
    expect(xlsx.utils.sheet_to_json(source, { header: 1 })).toEqual([[
      '耗材名称（必填）', '当前库存（必填）', '单位（新建必填）', '规格/型号（选填）', '分类（选填）', '安全库存（选填）', '存放位置（选填）', '耗材备注（选填）',
    ]]);
    expect(xlsx.utils.sheet_to_csv(blank.Sheets['填写说明'])).toContain('100 只/盒');
    xlsx.utils.sheet_add_aoa(source, [['测试耗材', 0], [], ['盒装手套', 12, '盒', 'M']], { origin: 'A2' });
    await modal.locator('[data-import-file]').setInputFiles({
      name: '已填.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: xlsx.write(blank, { type: 'buffer', bookType: 'xlsx' }),
    });
    await expect(confirm).toBeDisabled();
    await expect(preview).toContainText('新耗材请填写单位');
    xlsx.utils.sheet_add_aoa(source, [['件']], { origin: 'C2' });
    await modal.locator('[data-import-file]').setInputFiles({
      name: '补充单位.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: xlsx.write(blank, { type: 'buffer', bookType: 'xlsx' }),
    });
    await expect(confirm).toHaveText('确认导入 2 行');
    await expect(preview).toContainText('0 件');
    await expect(preview).toContainText('第 4 行');
    expect((await readBootstrap(page)).materials).toHaveLength(0);
    const book = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(book, xlsx.utils.aoa_to_sheet([['忽略此页']]), '汇总');
    xlsx.utils.book_append_sheet(book, xlsx.utils.aoa_to_sheet([
      ['耗材名称', '当前库存', '计量单位', '规格 / 型号', '安全库存', '存放位置', '耗材备注'], ['丁腈手套', 10, '盒', 'M', 3, '302 室 B 柜', '按盒取用'], [], [], ['样品管', 5, '包'],
    ]), '可导入库存');
    await modal.locator('[data-import-file]').setInputFiles({
      name: '库存.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: xlsx.write(book, { type: 'buffer', bookType: 'xlsx' }),
    });
    await expect(confirm).toBeEnabled();
    await expect(preview).toContainText('10 盒');
    await expect(preview).toContainText('第 5 行');
    await expect(preview).toContainText('302 室 B 柜');
    expect((await readBootstrap(page)).materials).toHaveLength(0);
    await modal.screenshot({ path: testInfo.outputPath('daily-import.png') });
    await confirm.click();
    await expect(modal).toBeHidden();
    await expect(page.locator('.dashboard-heading')).toBeVisible();
    const item = (await readBootstrap(page)).materials.find(m => m.name === '丁腈手套');
    await page.locator('.quick-list [data-open-import]').click();
    await modal.locator('[data-import-file]').setInputFiles({
      name: '盘点.csv', mimeType: 'text/csv', buffer: Buffer.from('名称,数量,单位\n' + Array.from({ length: 500 }, (_, i) => '样品' + i + ',0,件').join('\n')),
    });
    await expect(confirm).toHaveText('确认导入 500 行');
    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();
    expect((await readBootstrap(page)).materials).toHaveLength(2);
    await page.locator('[data-view-target=inventory]:visible').first().click();
    await page.locator('[data-inventory-more]').click();
    await page.locator('[data-inventory-action="import"]').click();
    await modal.locator('summary').click();
    const paste = modal.locator('[data-import-paste]');
    await paste.fill('名称\t数量\n丁腈手套\t\n\n丁腈手套\t7');
    await expect(preview).toContainText('第 2 行');
    await expect(preview).toContainText('第 4 行');
    await expect(confirm).toBeDisabled();
    await paste.fill('名称\t数量\n丁腈手套\t8');
    await expect(preview).toContainText('10 盒 → 8 盒');
    expect((await post('/api/transactions', { type: 'out', materialId: item.id, quantity: 1 })).ok()).toBe(true);
    await confirm.click();
    await expect(modal.locator('[data-import-summary]')).toContainText('预览后有变化');
    await expect(confirm).toBeDisabled();
    await modal.locator('[data-import-refresh]').click();
    await expect(preview).toContainText('9 盒 → 8 盒');
    await confirm.click();
    await expect(modal).toBeHidden();
    const balance = async () => (await readBootstrap(page)).materials.find(m => m.id === item.id);
    await expect.poll(balance).toMatchObject({ quantity: 8, safetyStock: 3, spec: 'M', unit: '盒', storageLocation: '302 室 B 柜', materialNote: '按盒取用' });
    await page.locator('[data-view-target=transactions]:visible').first().click();
    const toolbar = page.locator('[data-view=transactions] .view-toolbar');
    await toolbar.screenshot({ path: testInfo.outputPath('activity.png'), animations: 'disabled' });
    const controls = await toolbar.locator('.record-scope, #record-search, .m3-select-trigger:visible').evaluateAll(nodes =>
      nodes.map(node => { const box = node.getBoundingClientRect(); return [box.height, box.top + box.height / 2]; }));
    expect(controls.length).toBeGreaterThanOrEqual(4);
    for (const [height, center] of controls) {
      expect(height).toBeCloseTo(44, 1);
      if (testInfo.project.name === 'desktop') expect(center).toBeCloseTo(controls[0][1], 1);
    }
    await page.locator('[data-view-target=dashboard]:visible').first().click();
    const quick = page.locator('[data-recent-item]').first();
    await expect(quick).toContainText('丁腈手套');
    if (testInfo.project.name.startsWith('mobile')) {
      await page.locator('.mobile-register').click();
      await expect(page.locator('[data-entry-recent]')).toHaveCount(0);
      await page.locator('#material-name').click();
      const first = page.locator('.m3-autocomplete.open .m3-autocomplete-option').first();
      await expect(first).toContainText('丁腈手套');
      await expect(first).toContainText('最近使用');
      await page.keyboard.press('Escape');
      await expect(page.locator('[data-modal=transaction]')).toBeVisible();
      await expect(first).toBeHidden();
      await page.keyboard.press('ArrowDown');
      await first.click();
      await expect(page.locator('#material-quantity')).toHaveValue('1');
      await page.keyboard.press('Escape');
      await expect(page.locator('#material-quantity')).toHaveValue('');
    }
    await quick.click();
    await expect(page.locator('#material-quantity')).toHaveValue('1');
    await expect(page.locator('#material-person')).toBeFocused();
    await expect(page.locator('[data-transaction-form] .m3-autocomplete.open')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-modal=transaction]')).toBeHidden();
    await expect(page.locator('#material-quantity')).toHaveValue('');
    await quick.click();
    await expect(page.locator('#material-note')).toBeHidden();
    await expect(page.locator('[data-transaction-type="out"]')).toBeVisible();
    await expect(page.locator('[data-open-scanner-from-transaction]')).toBeVisible();
    await expect(page.getByRole('button', { name: '数量减一' })).toBeDisabled();
    await page.getByRole('button', { name: '数量加一' }).click({ clickCount: 2 });
    await expect(page.locator('#material-quantity')).toHaveValue('3');
    await expect(page.locator('[data-out-balance]')).toContainText('还剩 5 盒');
    await page.locator('[data-fast-more]').click();
    await expect(page.locator('#material-note')).toBeVisible();
    await page.locator('[data-fast-more]').click();
    await page.locator('#material-quantity').fill('5');
    await expect(page.locator('[data-out-balance]')).toContainText('还剩 3 盒');
    expect((await balance()).quantity).toBe(8);
    await page.locator('[data-modal="transaction"]').screenshot({ path: testInfo.outputPath('daily-out.png') });
    await page.locator('[data-transaction-form] button[type=submit]').click();
    await page.locator('[data-correct-last]').click();
    await page.getByLabel('实际领用数量').fill('3');
    await expect(page.locator('[data-correction-impact]')).toContainText('补回 2 盒');
    await page.locator('[data-reason="数量填错"]').click();
    await page.locator('[data-modal=transaction-correction]').screenshot({ path: testInfo.outputPath('daily-correct.png') });
    const save = page.locator('[data-correction-form] button[type=submit]');
    await save.click();
    await expect.poll(balance).toMatchObject({ quantity: 5 });
    await quick.click();
    await page.locator('[data-transaction-form] button[type=submit]').click();
    await page.locator('[data-correct-last]').click();
    await page.locator('[data-reverse-all]').click();
    await page.locator('[data-reason="重复登记"]').click();
    await save.click();
    await expect(page.locator('[data-modal=transaction-correction]')).toBeHidden();
    const final = await readBootstrap(page);
    expect(final.transactions.filter(t => t.correctionOfId).map(t => t.quantity).sort()).toEqual([1, 2]);
    expect(final.transactions.filter(t => t.sourceType === 'inventory_adjustment')).toHaveLength(3);
    expect((await balance()).quantity).toBe(5);
    await page.locator('[data-view-target=inventory]:visible').first().click();
    await page.locator(`[data-inventory-body] [data-material-info="${item.id}"]:visible`).first().click();
    await page.locator('[data-count-one]').click();
    await expect(page.locator('#stocktake-create-material')).toHaveValue(item.name);
    await page.locator('[data-stocktake-create-form] button[type=submit]').click();
    await page.locator('#stocktake-counted-quantity').fill('7');
    await page.locator('#stocktake-difference-reason').fill('清点发现两盒未入账');
    await page.locator('[data-stocktake-count-form] button[type=submit]').click();
    await page.locator('[data-stocktake-complete]').click();
    await page.locator('[data-confirm-submit]').click();
    await expect.poll(balance).toMatchObject({ quantity: 7 });
    expect(errors).toEqual([]);
  } finally { await app.stop(); }
});

test('空账本首次入库后可添加成员、打印标签，成员扫码确认前库存不变', { tag: '@flow-first-ledger' }, async ({ page, browser }, testInfo) => {
  const password = 'local-first-stock';
  const app = await startApp({ NODE_ENV: 'production', OPENLABSTOCK_PORTABLE: '1', OPENLABSTOCK_WORKSPACE: 'local',
    INITIAL_ADMIN_PASSWORD: password });
  const member = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    const login = async (tab, username) => {
      await tab.locator('#login-username').fill(username);
      await tab.locator('#login-password').fill(password);
      await tab.locator('[data-login-form] button[type=submit]').click();
      await expect(tab.locator('body')).toHaveClass(/auth-ready/);
    };
    await page.goto(app.url);
    await login(page, 'warehouse-admin');
    await page.locator('[data-first-inbound]').click();
    await page.locator('#material-name').fill('样品瓶');
    await expect(page.locator('#material-category')).toBeHidden();
    await page.locator('[data-first-more]').click();
    await page.locator('#material-category').fill('容器');
    await page.locator('#material-unit').fill('盒');
    await page.locator('#material-quantity').fill('12');
    await page.locator('[data-transaction-form] button[type=submit]').click();
    await expect(page.locator('[data-first-summary]')).toContainText('12 盒');
    expect((await readBootstrap(page)).materials[0].category).toBe('容器');
    await page.locator('[data-first-member]').click();
    const memberDialog = page.locator('[data-modal="member"]');
    await expect(memberDialog.locator('button[type=submit]')).toBeInViewport();
    await memberDialog.locator('.modal').screenshot({ path: testInfo.outputPath('member.png'), animations: 'disabled' });
    await page.locator('#member-name').fill('测试成员');
    await page.locator('#member-username').fill('first-member');
    await page.locator('#member-password').fill(password);
    await page.locator('#member-password-confirm').fill(password + 'x');
    await page.locator('[data-member-form] button[type=submit]').click();
    await expect(page.locator('#member-password-confirm-error')).toBeVisible();
    await page.locator('#member-password-confirm').fill(password);
    await page.locator('[data-member-form] button[type=submit]').click();
    await expect(page.locator('[data-modal="member"]')).toBeHidden();
    await expect(page.locator('[data-first-member]')).toBeHidden();
    await page.locator('[data-first-label]').click();
    await expect(page.locator('[data-material-label-preview-image]')).toBeVisible();
    await expect(page.locator('[data-modal="material-qr"]')).toContainText('本机地址');
    const read = async () => (await page.request.get(app.url + '/api/bootstrap')).json();
    const before = await read();
    expect(before.materials).toHaveLength(1);
    await member.goto(app.url + '/?material=' + before.materials[0].id);
    await expect(member.locator('[data-qr-login-note]')).toBeVisible();
    await expect(member.locator('#login-username')).toHaveValue('');
    await login(member, 'first-member');
    await expect(member.locator('#material-name')).toHaveValue('样品瓶');
    await member.locator('#material-quantity').fill('2');
    await member.locator('#material-person').fill('样品室');
    expect((await read()).materials[0].quantity).toBe(12);
    await member.locator('[data-transaction-form] button[type=submit]').click();
    await expect(member.locator('[data-toast-detail]')).toContainText('当前可用 10 盒');
    const after = await read();
    expect(after.transactionTotal).toBe(2);
    expect(after.materials[0].quantity).toBe(10);
    expect(after.transactions[0]).toMatchObject({ type: 'out', quantity: 2, counterparty: '样品室', userName: '测试成员' });
  } finally { await member.close(); await app.stop(); }
});

test('登记已入账但断网，刷新只核对本人回执，最近去向由本人选择', { tag: ['@flow-login', '@workbench'] }, async ({ page, request }, testInfo) => {
  const app = await startApp();
  try {
    const post = (path, data) => request.post(app.url + path, { data });
    await post('/api/login', { username: 'admin', password: 'admin123' });
    const item = await post('/api/transactions', { type: 'in', materialName: '断网测试移液管', quantity: 5, unit: '盒' });
    const materialId = (await item.json()).transaction.materialId;
    await post('/api/transactions', { type: 'out', materialId, quantity: 1, counterparty: '其他成员的房间' });
    await page.goto(app.url + '/?material=' + materialId);
    await page.locator('#login-username').fill('student');
    await page.locator('#login-password').fill('demo123');
    await page.locator('[data-login-form] button[type=submit]').click();
    const destination = page.locator('#material-person');
    const choices = page.locator('[data-destinations]');
    await expect(destination).toBeFocused();
    await expect(choices).toBeHidden();
    await destination.fill('样品室 301');
    let writes = 0;
    await page.route('**/api/transactions', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      writes++;
      const saved = await route.fetch();
      expect(saved.status()).toBe(201);
      await route.abort('connectionreset');
    });
    await page.locator('[data-transaction-form] button[type=submit]').click();
    await expect(page.locator('[data-registration-feedback]')).toContainText('保存结果未确认');
    const markers = () => page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('ols.stock.pending.')));
    const pending = await markers();
    expect(pending).toHaveLength(1);
    expect(JSON.stringify(pending)).not.toMatch(/样品室|移液管|其他成员/);
    await page.reload();
    const recovery = page.locator('[data-stock-recovery]');
    await expect(recovery).toContainText('断网测试移液管 1 盒，已保存');
    await expect.poll(markers).toHaveLength(0);
    await page.screenshot({ path: testInfo.outputPath('recovered.png'), animations: 'disabled' });
    await recovery.locator('[data-view-receipt]').click();
    await expect(page.locator('[data-record-scope=mine]')).toHaveAttribute('aria-pressed', 'true');
    await page.locator('[data-open-modal=out]:visible').first().click();
    await page.locator('#material-name').fill('断网测试移液管');
    await page.locator('.m3-autocomplete-option:visible').first().click();
    await expect(destination).toBeFocused();
    await expect(destination).toHaveValue('');
    await expect(choices.locator('button')).toHaveText(['样品室 301']);
    await choices.locator('button').click();
    await expect(destination).toHaveValue('样品室 301');
    await expect(destination).toBeFocused();
    const current = await readBootstrap(page);
    expect(current.materials.find(row => row.id === materialId).quantity).toBe(3);
    expect(writes).toBe(1);
  } finally { await app.stop(); }
});

test('两人领用冲突时刷新余量，丢回执后重试原单，保存后刷新失败不误报', { tag: '@flow-login' }, async ({ page, request }) => {
  const app = await startApp();
  try {
    const post = (path, data) => request.post(app.url + path, { data });
    expect((await post('/api/login', { username: 'admin', password: 'admin123' })).ok()).toBe(true);
    const create = await post('/api/transactions', { type: 'in', materialName: '样品瓶并发测试', quantity: 3, unit: '盒' });
    const materialId = (await create.json()).transaction.materialId;
    await page.goto(app.url + '/?material=' + materialId);
    await page.locator('#login-username').fill('student');
    await page.locator('#login-password').fill('demo123');
    await page.locator('[data-login-form] button[type=submit]').click();
    const submit = page.locator('[data-transaction-form] button[type=submit]');
    const feedback = page.locator('[data-registration-feedback]');
    const quantity = page.locator('#material-quantity');
    await quantity.fill('3');
    await page.locator('#material-person').fill('样品室');
    expect((await post('/api/transactions', { type: 'out', materialId, quantity: 1 })).ok()).toBe(true);
    await submit.click();
    await expect(feedback).toContainText('库存不足');
    await expect(page.locator('[data-material-hint]')).toContainText('当前库存 2 盒');
    await expect(quantity).toHaveValue('3');
    await expect(page.locator('#material-person')).toHaveValue('样品室');
    const before = (await readBootstrap(page)).transactionTotal;
    const requests = [];
    await page.route('**/api/transactions', async route => {
      requests.push(route.request().headers()['x-request-id']);
      if (requests.length > 1) return route.continue();
      const saved = await route.fetch();
      expect(saved.status()).toBe(201);
      await route.abort('connectionreset');
    });
    await quantity.fill('1');
    await submit.click();
    await expect(feedback).toContainText('重试原单');
    await expect(submit).toBeInViewport({ ratio: 0.95 });
    await quantity.fill('2');
    await submit.click();
    await expect(page.locator('[data-confirm-message]')).toContainText('避免重复记账');
    await page.locator('[data-modal=confirm] .modal-footer [data-confirm-cancel]').click();
    expect(requests).toHaveLength(1);
    await quantity.fill('1');
    await page.route('**/api/bootstrap', route => route.abort('internetdisconnected'), { times: 1 });
    await submit.click();
    await expect(page.locator('[data-toast].show')).toContainText('已保存');
    await expect(page.locator('[data-toast-detail]')).toContainText('勿重复登记');
    expect(requests[0]).toBeTruthy();
    expect(requests).toEqual([requests[0], requests[0]]);
    const after = await readBootstrap(page);
    expect(after.materials.find(item => item.id === materialId).quantity).toBe(1);
    expect(after.transactionTotal).toBe(before + 1);
  } finally { await app.stop(); }
});

test('空账本可从故障通知进入数据管理，重试后回到简洁的备份摘要', { tag: '@flow-restore' }, async ({ page }) => {
  const password = 'local-protection-test';
  const app = await startApp({ NODE_ENV: 'production', OPENLABSTOCK_PORTABLE: '1', OPENLABSTOCK_WORKSPACE: 'local',
    INITIAL_ADMIN_PASSWORD: password });
  try {
    const response = await page.request.post(app.url + '/api/login', {
      data: { username: 'warehouse-admin', password }, headers: { Origin: app.url },
    });
    expect(response.ok()).toBe(true);
    let fault = 'drive';
    await page.route('**/api/admin/maintenance-status?scope=protection', route => fault
      ? route.fulfill({ json: { kind: 'offsite', issue: fault, canRetry: true, location: '测试网络盘' } })
      : route.continue());
    await page.goto(app.url);
    await expect(page.locator('[data-first-ledger]')).toBeVisible();
    await expect(page.locator('[data-protection-alert]')).toBeVisible();
    await page.locator('[data-open-notifications]').click();
    await page.locator('[data-protection-notice]').click();
    await expect(page.locator('[data-modal="notifications"]')).toBeHidden();
    await expect(page.locator('[data-settings-tab=protection]')).toHaveCount(0);
    await expect(page.locator('[data-settings-panel=data]')).toBeVisible();
    await expect(page.locator('[data-protection-advice]')).toContainText('恢复网络连接');
    await expect(page.locator('[data-protection-loss]')).toBeHidden();
    fault = 'verify';
    await page.locator('[data-protection-refresh]').click();
    await expect(page.locator('[data-protection-status]')).toHaveText('还不能确认这份备份能否恢复');
    await expect(page.locator('[data-protection-advice]')).toContainText('没有改动当前账本');
    await expect(page.locator('[data-protection-run]')).toHaveText('立即备份');
    fault = '';
    await page.locator('[data-protection-run]').click();
    await expect(page.locator('[data-protection-status]')).toContainText('数据已自动备份');
    await expect(page.locator('[data-protection-result]')).toHaveText('已通过');
    await expect(page.locator('[data-protection-notice]')).toBeHidden();
    await expect(page.locator('[data-protection-alert]')).toBeHidden();
    await expect(page.locator('[data-protection-loss]')).toBeHidden();
    await page.getByText('查看备份详情').click();
    await expect(page.locator('[data-protection-loss]')).toContainText('本机和备份同时损坏');
  } finally { await app.stop(); }
});

test('单机首次入库只需三项，预览不写入，丢失回执重试只登记一次', { tag: '@flow-first-ledger' }, async ({ page }) => {
  const password = 'first-delivery-test';
  const app = await startApp({ NODE_ENV: 'production', OPENLABSTOCK_PORTABLE: '1', OPENLABSTOCK_WORKSPACE: 'local',
    INITIAL_ADMIN_PASSWORD: password });
  try {
    await page.goto(app.url);
    await page.locator('#login-password').fill(password);
    await page.locator('[data-login-form] button[type=submit]').click();
    await page.getByRole('button', { name: /在本机登记第一笔入库/ }).click();
    const form = page.locator('[data-transaction-form]');
    const save = form.getByRole('button', { name: '保存记录' });
    const unit = form.locator('#material-unit');
    const required = form.locator('input:required:visible, textarea:required:visible');
    const optional = form.locator('input:optional:visible, textarea:optional:visible');
    await expect(required).toHaveCount(3);
    await expect(optional).toHaveCount(2);
    await expect(form.locator('#entry-storage-location')).toBeVisible();
    await expect(form.locator('#entry-material-note')).toBeVisible();
    await expect(unit).toHaveValue('');
    await expect(form.getByRole('group', { name: '常用单位' })).toHaveCount(0);
    await expect(form.locator('[data-first-preview]')).toContainText('单位可自定义');
    await form.getByLabel('耗材名称').fill('丁腈手套');
    await form.getByRole('spinbutton', { name: '数量' }).fill('0');
    await unit.fill('盒');
    await save.click();
    await expect(form.locator('#material-quantity')).toBeFocused();
    await form.getByRole('spinbutton', { name: '数量' }).fill('10');
    await unit.fill('双');
    const preview = form.locator('[data-first-preview]');
    await expect(preview).toContainText('10 双');
    await unit.fill('盒');
    await expect(preview).toContainText('丁腈手套 · 10 盒');
    await expect(required).toHaveCount(3);
    await expect(optional).toHaveCount(2);
    await expect(save).toBeInViewport({ ratio: 0.99 });
    expect((await readBootstrap(page)).transactionTotal).toBe(0);
    const ids = [];
    await page.route('**/api/transactions', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      ids.push(route.request().headers()['x-request-id']);
      if (ids.length > 1) return route.continue();
      expect((await route.fetch()).status()).toBe(201);
      await route.abort('connectionreset');
    });
    await save.click();
    await expect(form.locator('[data-registration-feedback]')).toContainText('重试原单');
    await save.click();
    await expect(page.locator('[data-first-summary]')).toContainText('丁腈手套 已入库 · 10 盒');
    expect(ids[0]).toBeTruthy();
    expect(ids).toEqual([ids[0], ids[0]]);
    await page.locator('[data-first-check]').click();
    await expect(page.getByText('丁腈手套', { exact: true }).filter({ visible: true }).first()).toBeVisible();
    const snapshot = await readBootstrap(page);
    expect(snapshot.transactionTotal).toBe(1);
    expect(snapshot.materials).toMatchObject([{ name: '丁腈手套', quantity: 10, unit: '盒' }]);
    await page.reload();
    await expect(page.locator('body')).toHaveClass(/auth-ready/);
    await expect(page.locator('[data-first-ledger]')).toBeHidden();
    await page.locator('[data-open-modal="in"]:visible').first().click();
    await expect(page.locator('[data-transaction-type="out"]')).toBeVisible();
    await expect(page.locator('[data-first-tools]')).toBeHidden();
    await form.locator('#material-name').fill('丁腈手套');
    await expect(unit).toBeHidden();
    await expect(unit).toBeDisabled();
    await expect(form.locator('.quantity-stepper #registration-unit')).toHaveText('盒');
  } finally { await app.stop(); }
});

test('空账本引导直达入库、配对和恢复，浏览各入口不会写入库存', { tag: '@flow-first-ledger' }, async ({ page }, testInfo) => {
  const password = 'local-first-ledger';
  const app = await startApp({ NODE_ENV: 'production', OPENLABSTOCK_PORTABLE: '1', OPENLABSTOCK_WORKSPACE: 'local',
    INITIAL_ADMIN_PASSWORD: password });
  try {
    const post = (route, data) => page.request.post(app.url + route, { data, headers: { Origin: app.url } });
    expect((await post('/api/login', { username: 'warehouse-admin', password })).ok()).toBe(true);
    await page.goto(app.url);
    const guide = page.locator('[data-first-ledger]');
    await expect(guide).toBeVisible();
    await expect(page.locator('.dashboard-heading')).toBeHidden();
    expect(await guide.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await guide.screenshot({ path: testInfo.outputPath('first-ledger.png') });
    const close = async (name) => {
      const dialog = page.locator('[data-modal="' + name + '"]');
      await dialog.locator('[data-close-modal]').first().click();
      await expect(dialog).toBeHidden();
    };
    await guide.locator('[data-first-inbound]').click();
    await expect(page.getByRole('heading', { name: '登记入库' })).toBeVisible();
    await close('transaction');
    await guide.locator('[data-first-pair]').click();
    await expect(page.locator('#warehouse-pairing-code')).toBeVisible();
    await close('warehouse-sync');
    await guide.locator('[data-first-restore]').click();
    await expect(page.locator('#database-restore-file')).toBeVisible();
    await expect(page.locator('[data-restore-database]')).toBeDisabled();
    await close('settings');
    await guide.locator('[data-first-import]').click();
    await close('import');
    expect((await readBootstrap(page)).transactionTotal).toBe(0);
    await guide.locator('[data-first-skip]').click();
    await expect(page.locator('.dashboard-heading')).toBeVisible();
    expect((await post('/api/materials', { name: '首次登记', category: '验收', unit: '瓶' })).status()).toBe(201);
    await page.reload();
    await expect(page.locator('body')).toHaveClass(/auth-ready/);
    await expect(guide).toBeHidden();
  } finally { await app.stop(); }
});

test('已有本机库存不提供新建或切换入口，保留已有登记', { tag: '@flow-workspace' }, async ({ page }, testInfo) => {
  const password = 'local-workspace-test';
  const app = await startApp({ NODE_ENV: 'production', OPENLABSTOCK_PORTABLE: '1', OPENLABSTOCK_WORKSPACE: 'local',
    INITIAL_ADMIN_PASSWORD: password });
  try {
    const post = (route, data) => page.request.post(app.url + route, { data, headers: { Origin: app.url } });
    expect((await post('/api/login', { username: 'warehouse-admin', password })).ok()).toBe(true);
    const response = await post('/api/materials', { name: '原账本', category: '验收', unit: '盒' });
    expect(response.status()).toBe(201);
    const materialId = (await response.json()).material.id;
    expect((await post('/api/transactions', { type: 'in', materialId, quantity: 7, counterparty: '测试' })).status()).toBe(201);
    await page.goto(app.url);
    const panel = await openWarehouseSync(page, testInfo);
    await expect(panel.locator('[data-workspace-switch]')).toBeHidden();
    await panel.locator('[data-sync-disclosure]').click();
    await expect(panel.getByRole('button', { name: '开启同步' })).toHaveCount(0);
    await expect(panel.getByText(/测试连接不会修改数据/)).toBeVisible();
    const code = panel.getByLabel('配对码');
    await expect(code).toHaveAttribute('type', 'password');
    const name = 'A'.repeat(72);
    await page.route('**/api/warehouse-sync/settings', route => route.fulfill({ json: {
      origin: 'https://inventory.example.org', materials: 1, members: 2, inventoryUnitSync: true,
      plan: { mode: 'review', localMaterials: 1, differences: {
        onlyLocal: 1, onlyRemote: 1, quantities: 0, profiles: 0, directory: true, units: false,
        history: 'unverified', examples: [{ name, local: '0 盒', remote: null }, { name, local: null, remote: '7 盒' }],
      } },
    } }));
    await code.fill('OLS1.review');
    await panel.getByRole('button', { name: '测试连接' }).click();
    await panel.getByText('查看 2 项耗材差异').click();
    const comparison = panel.getByRole('table', { name: '本机和服务器的耗材差异' });
    await expect(comparison.getByText('无此档案')).toHaveCount(2);
    await expect(comparison.getByText('0 盒')).toBeVisible();
    expect(await comparison.evaluate(table => table.scrollWidth <= table.parentElement.clientWidth + 1)).toBe(true);
    await expect(panel.getByRole('button', { name: '开启同步' })).toHaveCount(0);
    await code.fill('OLS1.new');
    await expect(comparison).toHaveCount(0);
    expect((await readBootstrap(page)).materials.find((item) => item.id === materialId).quantity).toBe(7);
    await panel.locator('[data-close-modal]').click();
    const settings = await openSystemSettings(page, testInfo);
    await selectSettingsCategory(settings, 'data');
    await expect(settings.locator('[data-automatic-backup]')).toContainText('保留 14 天');
    await settings.getByText('备份设置', { exact: true }).click();
    const choose = settings.getByRole('button', { name: '选择文件夹' });
    await expect(choose).toBeVisible();
    expect((await post('/api/admin/backup-copy', { action: 'set', path: 'ignored' })).status()).toBe(400);
    let configured = false;
    await page.route('**/api/admin/backup-copy', async route => {
      configured = route.request().postDataJSON().action !== 'disable';
      await route.fulfill({ json: { ok: true } });
    });
    await page.route('**/api/admin/maintenance-status?scope=automatic-backup', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), backupCopy: configured
        ? { directory: 'E:/实验室/备份/OpenLabStock-23456789', failure: 'drive' } : null } });
    });
    await choose.click();
    await expect(settings.locator('[data-copy-status]')).toContainText('接回原磁盘');
    await settings.locator('.modal').screenshot({ path: testInfo.outputPath('backup-copy.png') });
    await settings.getByRole('button', { name: '停止复制' }).click();
    await page.locator('[data-confirm-submit]').click();
    await expect(settings.getByRole('button', { name: '停止复制' })).toBeHidden();
    await expect(choose).toBeVisible();
    await selectSettingsCategory(settings, 'maintenance');
    await expect(settings.locator('[data-maintenance-observed]')).toContainText('首次运行');
    await expect(settings.locator('.maintenance-status-warning')).toHaveCount(0);
    const startup = settings.locator('[data-startup-page]');
    await expect(startup).toContainText('启动页面：工作台');
    await startup.getByRole('button', { name: '改为仓库登记' }).click();
    await expect(startup).toContainText('启动页面：仓库登记');
    await startup.getByRole('button', { name: '改为工作台' }).click();
    await expect(startup).toContainText('启动页面：工作台');
    await startup.getByRole('button', { name: '改为仓库登记' }).click();
    await expect(startup).toContainText('启动页面：仓库登记');
    const check = settings.getByRole('button', { name: '检查更新' });
    const message = settings.locator('[data-update-message]');
    const download = settings.locator('[data-update-link]');
    let attempts = 0;
    await page.route('**/api/admin/maintenance-status?scope=windows-update', route => {
      attempts++;
      if (attempts === 1) return route.fulfill({ status: 503, json: { error: '未联网' } });
      return route.fulfill({ json: { tag: '20301223-r10', available: attempts === 2, preview: true } });
    });
    await check.click();
    await expect(message).toContainText('本机登记不受影响');
    await check.click();
    await expect(message).toContainText('预览版 20301223-r10');
    await expect(download).toBeVisible();
    await expect(download).toHaveAttribute('href', 'https://github.com/okoklabs/openlabstock/releases/tag/20301223-r10');
    await expect(settings.locator('[data-update-setup]')).toHaveAttribute('href',
      'https://github.com/okoklabs/openlabstock/releases/download/20301223-r10/OpenLabStock-Setup-windows-x64-20301223-r10.exe');
    await settings.locator('.modal').screenshot({ path: testInfo.outputPath('windows-update.png') });
    await check.click();
    await expect(message).toContainText('当前没有更新');
    await expect(download).toBeHidden();
    const automatic = settings.getByRole('checkbox', { name: '每天自动检查更新' });
    await expect(automatic).not.toBeChecked();
    expect(attempts).toBe(3);
    await automatic.check();
    await expect.poll(() => attempts).toBe(4);
    await expect(check).toBeEnabled();
    await automatic.uncheck();
    await expect(message).toContainText('已关闭自动检查');
    expect(attempts).toBe(4);
    expect((await readBootstrap(page)).startupPage).toBe('warehouse');
    await page.route('**/api/logout', route => route.fulfill({ status: 503, json: {} }), { times: 1 });
    await page.goto(app.url + '/launch');
    await expect(page.locator('#notice')).toContainText('未能确认工作台已退出');
    await expect(page.locator('#identify')).toBeHidden();
    await page.getByRole('button', { name: '重试退出工作台' }).click();
    await expect(page.locator('#identify')).toBeVisible();
    await expect(page).toHaveURL(app.url + '/warehouse/');
    expect((await page.request.get(app.url + '/api/bootstrap')).status()).toBe(401);
    await page.getByRole('link', { name: '返回工作台' }).click();
    await expect(page.locator('input[name="password"]').first()).toBeVisible();
  } finally { await app.stop(); }
});

test('登记机最近联系、改名和二次确认解绑', async ({ page }, testInfo) => {
  const center = await startApp({ WAREHOUSE_TERMINAL: '0' });
  try {
    let device = { id: 'device-1', name: '仓库登记机', lastSeenAt: new Date().toISOString() };
    await page.route('**/api/warehouse-sync/settings', (route) => {
      if (route.request().method() === 'POST') {
        const data = route.request().postDataJSON();
        expect(data.deviceId).toBe(device.id);
        expect(data.origin).toBe(center.url);
        if (data.action === 'rename') device.name = data.name;
        else { expect(data.action).toBe('unbind'); device = null; }
        return route.fulfill({ json: { updated: true } });
      }
      return route.fulfill({ json: { mode: 'receiver', configured: Boolean(device), device, inventoryUnitSync: false } });
    });
    await page.request.post(center.url + '/api/login', { data: { username: 'admin', password: 'admin123' } });
    await page.goto(center.url);
    const panel = await openWarehouseSync(page, testInfo);
    await expect(panel).toContainText('最近联系');
    await panel.getByLabel('登记机名称').fill('A 仓');
    await panel.getByText('保存名称').click();
    await expect.poll(() => device.name).toBe('A 仓');
    await panel.getByText('解除绑定').click();
    const confirmation = page.locator('[data-modal="confirm"]');
    await expect(confirmation).toContainText('A 仓');
    await expect(confirmation).toContainText('未上传');
    await page.keyboard.press('Escape');
    await expect(confirmation).toBeHidden();
    await expect(panel.getByLabel('登记机名称')).toHaveValue('A 仓');
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBeTruthy();
    await panel.getByText('解除绑定').click();
    await confirmation.getByText('确认解绑').click();
    await expect(panel.getByText('生成配对码', { exact: true })).toBeVisible();
    await expect(panel.getByLabel('登记机名称')).toBeHidden();
  } finally { await center.stop(); }
});

test('两端所有者在仓库同步核对旧标签，批准之后仍需本机确认', { tag: '@flow-merge' }, async ({ page, browser }, testInfo) => {
  const env = { NODE_ENV: 'production', INITIAL_ADMIN_PASSWORD: 'test-only-local', OPENLABSTOCK_MERGE_PILOT: '1' };
  const center = await startApp({ ...env, WAREHOUSE_TERMINAL: '0' });
  const terminal = await startApp({ ...env, OPENLABSTOCK_PORTABLE: '1', WAREHOUSE_TERMINAL: '1' });
  const server = await browser.newPage({ viewport: page.viewportSize() });
  try {
    const setup = async (client, origin, username, quantity) => {
      const post = async (path, data) => {
        const response = await client.post(origin + '/api/' + path, { data });
        expect(response.ok()).toBeTruthy();
        return response.json();
      };
      await post('login', { username, password: env.INITIAL_ADMIN_PASSWORD });
      expect((await client.patch(origin + '/api/profile', { data: { name: '陈同学' } })).ok()).toBeTruthy();
      const { material } = await post('materials', { name: '移液管', category: '测试', unit: '支' });
      await post('transactions', { materialId: material.id, quantity, type: 'in', counterparty: '采购测试' });
      return material.id;
    };
    const oldId = await setup(page.request, terminal.url, 'warehouse-admin', 6);
    const newId = await setup(server.request, center.url, 'admin', 7);
    await server.goto(center.url);
    const receiver = await openWarehouseSync(server, testInfo);
    const click = (panel, name) => panel.getByRole('button', { name, exact: true }).click();
    await click(receiver, '生成配对码');
    await expect(receiver.getByLabel('配对码', { exact: true })).toBeVisible();
    const code = await receiver.getByLabel('配对码', { exact: true }).inputValue();
    await page.goto(terminal.url);
    const panel = await openWarehouseSync(page, testInfo);
    await panel.locator('[data-sync-disclosure]').click();
    await panel.getByLabel('配对码').fill(code);
    await click(panel, '测试连接');
    await click(panel, '核对历史流水');
    await panel.getByText('核对档案和流水，试算库存').click();
    await panel.getByLabel('确认对应成员：陈同学').check();
    await panel.getByLabel('确认对应耗材：移液管').check();
    await click(panel, '计入');
    await click(panel, '试算库存');
    await click(panel, '发送给服务器核对');
    await page.locator('[data-confirm-submit]').click();
    await click(panel, '查询审批结果');
    await expect(panel).toContainText('服务器尚未批准');
    await click(receiver, '查看合并申请');
    await expect(receiver).toContainText('7 → 13');
    const ref = (await panel.locator('[data-sync-intro]').innerText()).match(/申请号 [A-F0-9]{8}/);
    expect(ref).toBeTruthy();
    await expect(receiver).toContainText(ref[0]);
    await receiver.getByText('查看旧标签对应关系').click();
    await receiver.getByText('旧码尾号 ' + oldId.slice(-6)).click();
    await expect(receiver.getByText('旧码：' + oldId)).toBeVisible();
    await expect(receiver.getByText('现码：' + newId)).toBeVisible();
    await receiver.getByText('旧码尾号 ' + oldId.slice(-6)).click();
    await expect(receiver.locator('.modal-body')).toHaveJSProperty('scrollWidth', await receiver.locator('.modal-body').evaluate(el => el.clientWidth));
    await receiver.locator('.warehouse-sync-modal').screenshot({ path: testInfo.outputPath('approval.png') });
    await click(receiver, '批准清单');
    await server.locator('[data-confirm-submit]').click();
    await expect(receiver).toContainText('已批准');
    if (testInfo.project.name === 'desktop') {
      await page.reload();
      await openWarehouseSync(page, testInfo);
      await expect(panel).toContainText(ref[0]);
      await expect(panel.getByLabel('配对码')).toHaveValue('');
      await panel.getByLabel('配对码').fill(code);
    }
    await click(panel, '查询审批结果');
    await click(panel, '合并并开启同步');
    await page.locator('.modal-footer [data-confirm-cancel]').click();
    expect((await readBootstrap(server)).transactionTotal).toBe(1);
    await click(panel, '合并并开启同步');
    await page.locator('[data-confirm-submit]').click();
    await expect(panel).toContainText('库存服务器同步');
    expect((await readBootstrap(page)).materials[0]).toMatchObject({ id: newId, quantity: 13, previousLabels: [oldId] });
    expect((await readBootstrap(server)).transactionTotal).toBe(2);
  } finally {
    await server.close();
    await Promise.all([terminal.stop(), center.stop()]);
  }
});

test('完整核对清单支持跨页搜索，服务器离线后仍能核对', { tag: '@flow-review-pages' }, async ({ page, request }, testInfo) => {
  const env = { NODE_ENV: 'production', INITIAL_ADMIN_PASSWORD: 'test-review-pages' };
  const center = await startApp({ ...env, WAREHOUSE_TERMINAL: '0' });
  const terminal = await startApp({ ...env, OPENLABSTOCK_PORTABLE: '1', WAREHOUSE_TERMINAL: '1' });
  let stopped = false;
  try {
    const post = async (client, origin, path, data) => {
      const response = await client.post(origin + '/api/' + path, { data });
      expect(response.ok()).toBeTruthy();
      return response.json();
    };
    await post(request, center.url, 'login', { username: 'admin', password: env.INITIAL_ADMIN_PASSWORD });
    await post(page.request, terminal.url, 'login', { username: 'warehouse-admin', password: env.INITIAL_ADMIN_PASSWORD });
    for (let i = 1; i <= 6; i++) {
      const { material } = await post(page.request, terminal.url, 'materials', { name: '本机耗材' + i, category: '测试', unit: '盒' });
      await post(page.request, terminal.url, 'transactions', { materialId: material.id, type: 'in', quantity: i, counterparty: '本机测试' });
      if (i === 6) await post(page.request, terminal.url, 'transactions', {
        materialId: material.id, type: 'in', quantity: 7, counterparty: '旧采购单',
      });
    }
    for (const [client, url] of [[request, center.url], [page.request, terminal.url]]) {
      expect((await client.patch(url + '/api/profile', { data: { name: '陈同学' } })).ok()).toBeTruthy();
    }
    await post(request, center.url, 'materials', { name: '吸头 ABC', category: '测试', unit: '盒' });
    const { material } = await post(request, center.url, 'materials', { name: '本机耗材6', category: '测试', unit: '盒' });
    await post(request, center.url, 'transactions', { materialId: material.id, type: 'in', quantity: 7, counterparty: '服务端私有备注' });
    const { code } = await post(request, center.url, 'warehouse-sync/settings', { action: 'pairing-code', origin: center.url });
    await page.goto(terminal.url);
    const panel = await openWarehouseSync(page, testInfo);
    await panel.locator('[data-sync-disclosure]').click();
    await panel.getByLabel('配对码').fill(code);
    await panel.getByRole('button', { name: '测试连接' }).click();
    await panel.getByRole('button', { name: '核对历史流水' }).click();
    await expect(panel).toContainText('本机 7 笔，服务器 1 笔');
    await expect(panel).not.toContainText('服务端私有备注');
    await expect(panel.getByRole('button', { name: '开启同步' })).toHaveCount(0);
    const snapshot = async (client, url) => {
      const { materials, transactionTotal } = await (await client.get(url + '/api/bootstrap')).json();
      return [transactionTotal, materials.find(item => item.name === '本机耗材6').quantity];
    };
    const mapping = panel.getByText('核对档案和流水，试算库存');
    await mapping.click();
    const person = panel.getByRole('checkbox', { name: '确认对应成员：陈同学' });
    await person.press('Space');
    await expect(person).toBeChecked();
    const navigation = panel.getByRole('navigation', { name: '档案对应分页' });
    await navigation.getByRole('button', { name: '下一页' }).click();
    await expect(navigation).toContainText('第 2 / 2 页');
    const find = panel.getByRole('searchbox', { name: '搜索成员或耗材' });
    await find.fill('耗材6');
    await expect(navigation).toContainText('共 1 项');
    const match = panel.getByRole('checkbox', { name: '确认对应耗材：本机耗材6' });
    await match.check();
    const run = panel.getByRole('button', { name: '试算库存' });
    const historySearch = panel.getByRole('searchbox', { name: '搜索耗材、登记人或来源去向' });
    const localRows = panel.getByRole('table', { name: '本机差异记录' }).locator('tbody tr');
    await historySearch.fill('耗材6');
    await expect(localRows).toHaveCount(2);
    const include = localRows.filter({ hasText: '入库 6 盒' }).getByRole('button', { name: '计入' });
    const duplicate = localRows.filter({ hasText: '旧采购单' }).getByRole('button', { name: '已登记' });
    await expect(include).toHaveAttribute('aria-pressed', 'false');
    await include.press('Space');
    await run.click();
    await expect(panel).toContainText('还有 1 笔待核对');
    await duplicate.click();
    await expect(panel.getByRole('table', { name: '试算结果' })).toHaveCount(0);
    await expect(duplicate).toHaveAttribute('aria-pressed', 'true');
    await duplicate.scrollIntoViewIfNeeded();
    await panel.locator('.warehouse-sync-modal').screenshot({ path: testInfo.outputPath('line-review.png') });
    await run.click();
    const result = panel.getByRole('table', { name: '试算结果' });
    await expect(panel).toContainText('已试算 1 笔，未计入 5 笔');
    await panel.getByRole('searchbox', { name: '搜索试算耗材' }).fill('耗材6');
    await expect(result.locator('tbody td')).toHaveText(['本机耗材6本机 2 笔，已登记 1 笔', '7 盒', '13 盒']);
    await result.scrollIntoViewIfNeeded();
    await panel.locator('.warehouse-sync-modal').screenshot({ path: testInfo.outputPath('estimate.png') });
    expect(await snapshot(request, center.url)).toEqual([1, 7]);
    expect(await snapshot(page.request, terminal.url)).toEqual([7, 13]);
    await center.stop();
    stopped = true;
    await historySearch.clear();
    await expect(localRows).toHaveCount(5);
    const pager = panel.getByRole('navigation', { name: '本机差异记录分页' });
    await pager.getByRole('button', { name: '下一页' }).click();
    await expect(localRows).toHaveCount(2);
    await historySearch.fill('耗材6');
    await expect(duplicate).toHaveAttribute('aria-pressed', 'true');
    await expect(include).toHaveAttribute('aria-pressed', 'true');
    await historySearch.fill('旧采购单');
    await expect(localRows).toHaveCount(1);
    await expect(localRows.first()).toContainText('来源：旧采购单');
    await expect(localRows.first()).toContainText('登记时：系统管理员');
    await duplicate.click();
    await expect(result).toHaveCount(0);
    await expect(duplicate).toHaveAttribute('aria-pressed', 'false');
    await duplicate.click();
    await find.clear();
    await expect(person).toBeChecked();
    await person.uncheck();
    await expect(result).toHaveCount(0);
    await run.click();
    await expect(panel).toContainText('已试算 0 笔，未计入 6 笔');
    expect(await snapshot(page.request, terminal.url)).toEqual([7, 13]);
    await historySearch.fill('耗材2');
    await expect(localRows.first()).toContainText('入库 2 盒');
    await expect(panel.locator('.warehouse-sync-modal')).toBeVisible();
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBeTruthy();
    await panel.locator('.warehouse-sync-modal').screenshot({ path: testInfo.outputPath('ledger-review.png') });
    await mapping.click();
    await panel.getByText('查看 8 项耗材差异').click();
    const rows = panel.locator('[data-sync-review] details[open] tbody tr');
    await expect(rows).toHaveCount(5);
    await panel.getByRole('button', { name: '下一页' }).click();
    await expect(rows).toHaveCount(3);
    await expect(rows.filter({ hasText: '吸头 ABC' })).toHaveCount(1);
    await panel.locator('.warehouse-sync-modal').screenshot({ path: testInfo.outputPath('review.png') });
    const search = panel.getByRole('searchbox', { name: '搜索差异耗材' });
    await search.fill('abc');
    await expect(rows).toHaveCount(1);
    await search.fill('无此耗材');
    await expect(panel.getByText('没有匹配的耗材')).toBeVisible();
    await expect(rows).toHaveCount(0);
    await search.clear();
    await expect(rows).toHaveCount(5);
  } finally {
    if (!stopped) await center.stop();
    await terminal.stop();
  }
});

test('已有库存原地迁入空服务器，确认前不写入', { tag: '@flow-migrate' }, async ({ page, request }, testInfo) => {
  const password = 'test-migrate-987';
  const env = { NODE_ENV: 'production', INITIAL_ADMIN_PASSWORD: password };
  const center = await startApp({ ...env, WAREHOUSE_TERMINAL: '0' });
  const terminal = await startApp({ ...env, OPENLABSTOCK_PORTABLE: '1', WAREHOUSE_TERMINAL: '1' });
  try {
    const login = async (client, origin, username) => {
      expect((await client.post(origin + '/api/login', { data: { username, password } })).ok()).toBeTruthy();
    };
    await login(request, center.url, 'admin');
    await login(page.request, center.url, 'admin');
    await page.goto(center.url);
    const panel = await openWarehouseSync(page, testInfo);
    await panel.getByRole('button', { name: '生成配对码' }).click();
    const ordinary = panel.getByLabel('配对码', { exact: true });
    await expect(ordinary).toHaveValue(/^OLS1\./);
    const ordinaryCode = await ordinary.inputValue();
    await panel.getByRole('button', { name: '生成迁入码' }).click();
    await page.locator('[data-confirm-submit]').click();
    const field = panel.getByLabel('迁入码');
    await expect(panel.getByRole('button', { name: '复制迁入码' })).toBeVisible();
    await expect(panel.getByRole('button', { name: '复制配对码' })).toHaveCount(0);
    await expect(field).toHaveValue(/^OLS1\./);
    const code = await field.inputValue();
    await login(page.request, terminal.url, 'warehouse-admin');
    const created = await page.request.post(terminal.url + '/api/materials', { data: { name: '试管', category: '常用', unit: '支' } });
    const { material } = await created.json();
    expect((await page.request.post(terminal.url + '/api/transactions', {
      data: { materialId: material.id, type: 'in', quantity: 7, counterparty: '测试' },
    })).ok()).toBeTruthy();
    await page.goto(terminal.url);
    await openWarehouseSync(page, testInfo);
    await panel.locator('[data-sync-disclosure]').click();
    await field.fill(ordinaryCode);
    await panel.getByRole('button', { name: '测试连接' }).click();
    await expect(panel.getByRole('status')).toContainText('普通配对码不能上传本机库存');
    await expect(panel.getByRole('button', { name: '迁入并开启同步' })).toHaveCount(0);
    await field.fill(code);
    await panel.getByRole('button', { name: '测试连接' }).click();
    await expect(panel.getByRole('status')).toContainText('1 笔流水');
    await panel.locator('.warehouse-sync-modal').screenshot({ path: testInfo.outputPath('migrate.png') });
    await panel.getByRole('button', { name: '迁入并开启同步' }).click();
    const stock = async () => (await request.get(center.url + '/api/bootstrap')).json();
    expect((await stock()).materials).toHaveLength(0);
    await page.locator('[data-confirm-submit]').click();
    await expect(panel.getByRole('heading', { name: '库存服务器同步' })).toBeVisible();
    expect((await stock()).materials[0].quantity).toBe(7);
  } finally {
    await Promise.all([terminal.stop(), center.stop()]);
  }
});

test('空白单机可选配对，自建服务器仍能发码和接收初始化', { tag: '@flow-pair' }, async ({ page }, testInfo) => {
  const center = await startApp({ WAREHOUSE_TERMINAL: '0' });
  let terminal;
  try {
    const initialPassword = 'warehouse-demo-123';
    terminal = await startApp({ NODE_ENV: 'production', OPENLABSTOCK_PORTABLE: '1', INITIAL_ADMIN_PASSWORD: initialPassword });
    async function openSync(url, username, password, isTerminal) {
      const login = await page.request.post(`${url}/api/login`, { data: { username, password } });
      expect(login.ok()).toBeTruthy();
      await page.goto(url);
      const panel = await openWarehouseSync(page, testInfo);
      await expect(page.locator('[data-open-warehouse]')).toHaveJSProperty('hidden', !isTerminal);
      return panel;
    }
    let panel = await openSync(center.url, 'admin', 'admin123', false);
    await panel.getByRole('button', { name: '生成配对码' }).click();
    const codeField = panel.getByLabel('配对码');
    await expect(codeField).toHaveValue(/^OLS1\./);
    const pairingCode = await codeField.inputValue();
    await panel.locator('[data-close-modal]').click();
    await expect(panel).toBeHidden();
    await expect(codeField).toHaveValue('');

    panel = await openSync(terminal.url, 'warehouse-admin', initialPassword, true);
    await expect(panel.getByRole('heading', { name: '单机工作台' })).toBeVisible();
    await expect(page.locator('[data-open-warehouse]')).toHaveAttribute('href', '/warehouse/?handoff=1');
    await expect(page.locator('[data-open-warehouse]')).toHaveAttribute('title', /仓库共用电脑/);
    await expect(panel.getByRole('link', { name: '查看同步详情' })).toHaveCount(0);
    await expect(panel.getByLabel('配对码')).toBeHidden();
    if (process.env.WAREHOUSE_QA_SCREENSHOTS) {
      if (testInfo.project.name === 'desktop') await page.setViewportSize({ width: 1024, height: 600 });
      const image = testInfo.outputPath('warehouse-empty-settings.png');
      await page.screenshot({ path: image });
      await testInfo.attach('warehouse-empty-settings', { path: image, contentType: 'image/png' });
    }
    await panel.getByText('连接库存服务器（可选）', { exact: true }).click();
    await panel.getByLabel('配对码').fill(pairingCode);
    await panel.getByRole('button', { name: '测试连接' }).click();
    await expect(panel.getByRole('status')).toContainText(center.url);
    const start = panel.getByRole('button', { name: '开启同步' });
    await expect(start).toBeVisible();
    await panel.getByLabel('配对码').fill('other');
    await expect(start).toHaveCount(0);
    await panel.getByLabel('配对码').fill(pairingCode);
    await panel.getByRole('button', { name: '测试连接' }).click();
    await start.click();
    await expect(panel.getByRole('heading', { name: '库存服务器同步' })).toBeVisible();
    await expect(panel.getByRole('status')).toHaveText('登记已同步');
    await panel.getByText('哪些数据会同步？').click();
    await expect(panel.getByText(/成员资料由服务器更新/)).toBeVisible();
    await expect(panel.getByText(`服务器地址：${center.url}`, { exact: false })).toBeVisible();
    await expect(panel.locator('a[href="/warehouse/"]')).toHaveCount(0);
    await expect(panel.getByLabel('配对码')).toBeHidden();
    expect((await readBootstrap(page)).materials.length).toBeGreaterThan(0);
    await panel.getByRole('link', { name: '查看同步详情' }).click();
    await expect(page.getByRole('heading', { name: '登记同步' })).toBeVisible();
    await expect(page.getByRole('link', { name: '返回工作台' })).toHaveAttribute('href', '/');
    await expect(page.getByRole('link', { name: '退出并返回登记终端' })).toHaveAttribute('href', '/warehouse/?handoff=1');
  } finally {
    await Promise.all([terminal?.stop(), center.stop()]);
  }
});

test('补货预警按安全库存比例排序并区分临界值', async ({ page }, testInfo) => {
  const app = await startApp();
  try {
    const post = (path, data) => page.request.post(app.url + path, { data });
    expect((await post('/api/login', { username: 'admin', password: 'admin123' })).ok()).toBe(true);
    await page.goto(app.url);
    const before = await readBootstrap(page);
    for (const [materialName, quantity, safetyStock] of [['试剂甲', 0.009, 0.01], ['试剂乙', 0.2, 1], ['试剂丙', 0.001, 0.001]]) {
      expect((await post('/api/transactions', { type: 'in', materialName, quantity, safetyStock, category: '试剂', unit: '升' })).status()).toBe(201);
    }
    expect((await post('/api/materials', { name: '试剂丁', category: '试剂', unit: '升', safetyStock: 0 })).status()).toBe(201);
    await page.reload();
    expect((await readBootstrap(page)).stats.lowStock).toBe(before.stats.lowStock + 4);
    const labels = ['无可用库存', '低于安全线', '低于安全线', '已到安全线'];
    for (const selector of ['[data-low-stock-body] tr', '[data-notification-list] .notification-item']) {
      const rows = page.locator(selector).filter({ hasText: /试剂[甲乙丙丁]/ });
      await expect(rows.locator('strong')).toHaveText(['试剂丁', '试剂乙', '试剂甲', '试剂丙']);
      await expect(rows).toContainText(labels);
    }
    await page.locator('.low-stock-panel').screenshot({ path: testInfo.outputPath('stock-panel.png'), animations: 'disabled' });
    await page.locator('[data-open-notifications]').click();
    await expect(page.locator('[data-notification-list]')).toBeVisible();
    await page.locator('.stock-alerts-modal').screenshot({ path: testInfo.outputPath('notification.png'), animations: 'disabled' });
    await page.locator('[data-notification-list]').screenshot({ path: testInfo.outputPath('stock-alerts.png'), animations: 'disabled' });
    const status = page.locator('[data-stock-unread]');
    await expect(status).toContainText('条未读');
    await page.locator('[data-stock-read]').click();
    await expect(status).toContainText('全部已读');
    await page.reload();
    await page.locator('[data-open-notifications]').click();
    await expect(status).toContainText('全部已读');
    const item = (await readBootstrap(page)).materials.find(m => m.name === '试剂乙');
    expect((await post('/api/transactions', { type: 'out', materialId: item.id, quantity: 0.1, counterparty: '测试' })).status()).toBe(201);
    await page.reload();
    await page.locator('[data-open-notifications]').click();
    await expect(status).toContainText('1 条未读');
    await page.locator('[data-alert-restock="' + item.id + '"]').click();
    await expect(page.locator('#material-name')).toHaveValue(item.name);
    await expect(page.locator('[data-transaction-type="in"]')).toHaveAttribute('aria-pressed', 'true');
    expect((await readBootstrap(page)).materials.find(m => m.id === item.id).availableQuantity).toBe(0.1);
  } finally {
    await app.stop();
  }
});

test('小数出入库保留微量库存并拒绝零数量', async ({ page }, testInfo) => {
  const app = await startApp();
  try {
    const login = await page.request.post(`${app.url}/api/login`, { data: { username: 'admin', password: 'admin123' } });
    expect(login.ok()).toBe(true);
    await page.goto(app.url);
    const before = await readBootstrap(page);
    await page.locator('[data-view="dashboard"] [data-open-modal="in"]').click();
    await page.locator('#material-name').fill('定量试剂');
    await page.locator('#material-category').fill('试剂');
    await page.locator('#material-safety-stock').fill('0.0001');
    await page.locator('#material-unit').fill('升');
    const quantity = page.locator('#material-quantity');
    const submit = page.locator('[data-transaction-form] button[type="submit"]');
    await quantity.fill('0');
    await submit.click();
    expect((await readBootstrap(page)).transactionTotal).toBe(before.transactionTotal);
    await quantity.fill('0.0003');
    await submit.click();
    await expect(quantity).toBeHidden();
    const material = (await readBootstrap(page)).materials.find((item) => item.name === '定量试剂');
    expect(material.quantity).toBe(0.0003);
    await page.goto(`${app.url}/?material=${material.id}`);
    await expect(page.locator('[data-material-hint]')).toHaveText('当前库存 0.0003 升 · 安全库存 0.0001 升');
    await quantity.fill('0.0002');
    await page.locator('#material-person').fill('实验室');
    await expect(quantity).toHaveAttribute('inputmode', 'decimal');
    await expect(page.locator('[data-toast]')).not.toHaveClass(/show/);
    await expect(submit).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath('decimal.png') });
    await submit.click();
    await expect(quantity).toBeHidden();
    const after = await readBootstrap(page);
    expect(after.transactionTotal).toBe(before.transactionTotal + 2);
    expect(after.materials.find((item) => item.id === material.id).quantity).toBe(0.0001);
  } finally {
    await app.stop();
  }
});

test('耗材标签预览、下载和单张打印一致，批量打印按所选耗材生成 A4', { tag: '@flow-print' }, async ({ page }, testInfo) => {
  const checkPaper = async (width, height) => {
    await expect(page.locator('body')).toHaveClass(/printing-material-label/);
    const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
    const boxes = [...pdf.toString('latin1').matchAll(/\/MediaBox\s*\[0 0 ([\d.]+) ([\d.]+)\]/g)];
    expect(boxes).toHaveLength(1);
    // Chromium rounds the CSS paper size to fractional PDF points.
    expect(Math.abs(Number(boxes[0][1]) * 25.4 / 72 - width)).toBeLessThan(0.5);
    expect(Math.abs(Number(boxes[0][2]) * 25.4 / 72 - height)).toBeLessThan(0.5);
    await expect(page.locator('body')).not.toHaveClass(/printing-material-label/);
    await expect(page.locator('[data-material-print-page-style]')).toHaveCount(0);
  };
  await page.request.post(baseUrl + '/api/login', { data: { username: 'admin', password: 'admin123' } });
  await page.goto(baseUrl);
  await page.evaluate(() => {
    window.print = () => {
      const root = document.querySelector('[data-material-label-print-root]');
      root.dataset.printed = root.dataset.printLayout;
    };
  });
  const nav = testInfo.project.name.startsWith('mobile') ? '.mobile-nav' : '.sidebar';
  await page.locator(nav + ' [data-view-target="inventory"]').click();
  const first = page.locator('[data-inventory-body] [data-material-info]:visible').first();
  const id = await first.getAttribute('data-material-info');
  await first.click();
  await page.locator('[data-material-info-qr]').click();
  const modal = page.locator('[data-modal="material-qr"]');
  const image = modal.locator('[data-material-label-preview-image]');
  await expect(image).toBeVisible();
  const select = modal.locator('[data-template-select]');
  const full = await image.getAttribute('src');
  const template = modal.locator('[data-label-template]');
  await template.locator('.m3-select-trigger').click();
  await template.getByRole('option', { name: '精简' }).click();
  await expect(select).toHaveValue('compact');
  await expect.poll(async () => await image.getAttribute('src') !== full).toBe(true);
  await template.locator('.m3-select-trigger').click();
  await template.getByRole('option', { name: '自定义内容' }).click();
  await expect.poll(async () => await image.getAttribute('src') === full).toBe(true);
  await modal.locator('[data-label-field="identifier"]').uncheck();
  await expect.poll(async () => await image.getAttribute('src') !== full).toBe(true);
  await expect(modal.locator('[data-print-material-qr]')).toBeInViewport();
  await modal.locator('.modal').screenshot({ path: testInfo.outputPath('template.png'), animations: 'disabled' });
  const preview = await image.getAttribute('src');
  expect(preview).toMatch(/^data:image\/png;base64,/);
  const download = page.waitForEvent('download');
  await modal.locator('[data-download-material-label]').click();
  const file = await download;
  expect(await readFile(await file.path(), 'base64')).toBe(preview.split(',')[1]);
  await modal.locator('[data-print-material-qr]').click();
  const root = page.locator('[data-material-label-print-root]');
  await expect(root).toHaveAttribute('data-printed', 'single');
  expect(await root.locator('img').getAttribute('src')).toBe(preview);
  await checkPaper(86, 54);
  await modal.locator('[data-close-modal]').first().click();

  await page.locator('[data-inventory-more]').click();
  await page.locator('[data-inventory-action="batch"]').click();
  const batch = page.locator('[data-label-template="batch"]');
  await expect(batch.locator('[data-template-select]')).toHaveValue('custom');
  await expect(batch.locator('[data-label-field="identifier"]')).not.toBeChecked();
  await page.locator('[data-batch-label-size]').selectOption('86x54', { force: true });
  await page.locator('[data-batch-label-material="' + id + '"]').check();
  await page.locator('[data-batch-label-material]:not(:checked)').first().check();
  await page.locator('[data-batch-label-copies]').fill('2');
  await page.locator('[data-print-batch-labels]').click();
  await expect(root).toHaveAttribute('data-printed', 'a4');
  const labels = await root.locator('img').evaluateAll(images => images.map(image => image.src));
  expect(labels).toHaveLength(4);
  expect(labels[0] === preview).toBe(true);
  expect(labels[0]).toBe(labels[1]);
  expect(labels[2]).toBe(labels[3]);
  expect(labels[0]).not.toBe(labels[2]);
  await checkPaper(210, 297);
});

test('库存分页先匹配全库，搜索与切换状态回到第一页', { tag: '@flow-login' }, async ({ page }, testInfo) => {
  await page.request.post(baseUrl + '/api/login', { data: { username: 'admin', password: 'admin123' } });
  await page.route('**/api/bootstrap', async route => {
    const response = await route.fetch();
    const data = await response.json();
    const sample = data.materials.find(item => item.active && item.trackingMode === 'quantity');
    data.materials = Array.from({ length: 122 }, (_, i) => ({
      ...sample, id: crypto.randomUUID(), name: '样品瓶 ' + (i + 1), active: i < 121,
    }));
    await route.fulfill({ response, json: data });
  });
  await page.goto(baseUrl);
  const nav = testInfo.project.name.startsWith('mobile') ? '.mobile-nav' : '.sidebar';
  await page.locator(nav + ' [data-view-target="inventory"]').click();
  const rows = page.locator('[data-inventory-body] tr');
  await expect(rows).toHaveCount(50);
  await expect(page.locator('[data-inventory-range]')).toHaveText('第 1–50 种，共 121 种');
  await expect(page.locator('[data-inventory-previous]')).toBeDisabled();
  const next = page.locator('[data-inventory-next]');
  await next.click();
  await next.click();
  await expect(next).toBeDisabled();
  await expect(rows).toHaveCount(21);
  await page.locator('[data-inventory-previous]').click();
  const search = page.locator('#inventory-search');
  await search.fill('样品瓶 121');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('样品瓶 121');
  await expect(page.locator('[data-inventory-pagination]')).toBeHidden();
  await search.clear();
  await expect(page.locator('[data-inventory-page]')).toHaveText('第 1 / 3 页');
  await next.click();
  await page.locator('[data-filter-select="stock"]').selectOption('archived', { force: true });
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('样品瓶 122');
  await search.fill('无匹配');
  await expect(page.locator('[data-inventory-empty]')).toBeVisible();
});

test('登录、二维码定位与确认登记只产生一次库存写入', { tag: '@flow-login' }, async ({ page }, testInfo) => {
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.goto(baseUrl);
  await expect(page.locator('[data-login-form]')).toBeVisible();
  const recovery = page.getByText('忘记密码？', { exact: true });
  await recovery.click();
  await expect(page.getByText('忘记成员密码，请联系实验室管理员重置。')).toBeVisible();
  await expect(page.locator('[data-local-password-recovery]')).toBeHidden();
  await page.getByRole('button', { name: '返回登录' }).click();
  await expect(recovery).toBeFocused();
  await page.locator('#login-username').fill('student');
  await page.locator('#login-password').fill('demo123');
  await page.locator('[data-login-form] button[type="submit"]').click();
  await expect(page.locator('body')).toHaveClass(/auth-ready/);
  await expect(page.getByRole('heading', { name: '库存总览' })).toBeVisible();
  await expect(page.locator('[data-open-warehouse]')).toHaveJSProperty('hidden', false);
  await expect(page.locator('.sidebar nav [data-open-settings] + [data-open-warehouse]')).toHaveCount(1);
  await expect(page.locator('[data-open-warehouse-sync]')).toHaveJSProperty('hidden', true);
  const dashboard = page.locator('[data-view="dashboard"]');
  const normalRegistration = page.locator('[data-modal="transaction"]');
  await dashboard.locator('[data-open-modal="in"]').click();
  await expect(normalRegistration.getByRole('heading', { name: '登记入库' })).toBeVisible();
  await normalRegistration.getByRole('button', { name: '取消' }).click();
  await page.locator('.mobile-register:visible, .dashboard-heading [data-open-modal="out"]:visible').first().click();
  await expect(normalRegistration).toHaveClass(/open/);
  await normalRegistration.getByRole('button', { name: '取消' }).click();

  const before = await readBootstrap(page);
  const material = before.materials.find((item) => item.active && item.trackingMode === 'quantity' && item.quantity > 0);
  expect(material, '演示库存应包含可领用的普通数量耗材').toBeTruthy();

  await page.goto(`${baseUrl}/?material=${encodeURIComponent(material.id)}`);
  const transactionModal = page.locator('[data-modal="transaction"]');
  await expect(transactionModal).toHaveClass(/open/);
  await expect(page.locator('#material-name')).toHaveValue(material.name);
  expect(new URL(page.url()).searchParams.has('material')).toBe(false);

  const afterQrOpen = await readBootstrap(page);
  expect(afterQrOpen.transactionTotal).toBe(before.transactionTotal);
  expect(afterQrOpen.materials.find((item) => item.id === material.id).quantity).toBe(material.quantity);

  const hasHorizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(hasHorizontalOverflow, `${testInfo.project.name} 不应出现页面级横向滚动`).toBe(false);

  await page.locator('#material-quantity').fill('1');
  await page.locator('#material-person').fill(`浏览器回归-${testInfo.project.name}`);
  await page.locator('[data-transaction-form] button[type="submit"]').click();
  await expect(transactionModal).not.toHaveClass(/open/);
  await expect(page.locator('[data-toast-message]')).toHaveText('领用 / 使用记录已保存');

  await expect.poll(async () => {
    const current = await readBootstrap(page);
    const currentMaterial = current.materials.find((item) => item.id === material.id);
    return { quantity: currentMaterial?.quantity, total: current.transactionTotal };
  }).toEqual({ quantity: material.quantity - 1, total: before.transactionTotal + 1 });

  const transactionNavigation = testInfo.project.name.startsWith('mobile')
    ? page.locator('.mobile-nav [data-view-target="transactions"]')
    : page.locator('.sidebar [data-view-target="transactions"]');
  await transactionNavigation.click();
  await expect(page.locator('[data-view="transactions"]')).toHaveClass(/active/);
  const correctionButton = page.locator('[data-records-body] [data-correct-transaction]').first();
  await expect(correctionButton).toBeVisible();
  const actionCell = correctionButton.locator('xpath=ancestor::td[1]');
  await expect(actionCell).toHaveClass(/record-actions/);
  if (testInfo.project.name.startsWith('mobile')) {
    const row = correctionButton.locator('xpath=ancestor::tr[1]');
    const [actionBox, timeBox, repeatBox] = await Promise.all([
      correctionButton.boundingBox(),
      row.locator('.record-time').boundingBox(),
      row.locator('[data-repeat-material]').boundingBox(),
    ]);
    expect(actionBox && timeBox && repeatBox).toBeTruthy();
    expect(actionBox.x).toBeGreaterThanOrEqual(timeBox.x + timeBox.width);
    expect(actionBox.x + actionBox.width).toBeLessThanOrEqual(repeatBox.x);
    expect(actionBox.y).toBeCloseTo(repeatBox.y, 0);
    expect(actionBox.y + actionBox.height / 2).toBeCloseTo(timeBox.y + timeBox.height / 2, 0);
  }

  expect(pageErrors, `页面运行错误：${pageErrors.join('; ')}`).toEqual([]);
});

test('图片扫码换采样比例识别后仍检查耗材归属，不自动写入', { tag: ['@flow-login', '@workbench'] }, async ({ page }) => {
  await page.request.post(baseUrl + '/api/login', { data: { username: 'student', password: 'demo123' } });
  await page.goto(baseUrl);
  const before = await readBootstrap(page);
  await page.locator('.mobile-nav [data-open-scanner]:visible, .dashboard-heading [data-open-scanner]:visible').click();
  const scanner = page.getByRole('dialog', { name: '扫描耗材二维码' });
  // Both are synthetic. The second pattern also misses at 75% until rotated.
  const upload = page.locator('[data-scanner-image]');
  for (const [url, width] of [
    ['https://stock.example.test/?material=00000000-0000-4000-8000-000000000008', 258],
    ['http://127.0.0.1:60522/?material=adb6f81e-e35b-4489-b099-dbb7f06f297e', 400],
  ]) {
    const buffer = await QRCode.toBuffer(url, { width, margin: 4, errorCorrectionLevel: 'M' });
    await upload.setInputFiles({ name: 'label.png', mimeType: 'image/png', buffer });
    await expect(upload).toHaveValue('');
    await expect(scanner.getByRole('status')).toContainText('不在当前系统中');
  }
  const target = before.materials.find(item => item.active && item.trackingMode === 'quantity');
  const label = await QRCode.toBuffer(baseUrl + '/?material=' + target.id, { width: 400 });
  await upload.setInputFiles({ name: 'own.png', mimeType: 'image/png', buffer: label });
  await expect(page.locator('#material-name')).toHaveValue(target.name);
  await expect(page.locator('[data-modal="transaction"]')).toHaveClass(/open/);
  expect((await readBootstrap(page)).transactionTotal).toBe(before.transactionTotal);
});

test('扫码重试与旧域名标签只定位，不提交库存', { tag: ['@flow-hid', '@workbench'] }, async ({ page }, testInfo) => {
  await page.goto(baseUrl);
  await page.locator('#login-username').fill('student');
  await page.locator('#login-password').fill('demo123');
  await page.locator('[data-login-form] button[type="submit"]').click();
  await expect(page.locator('body')).toHaveClass(/auth-ready/);
  const before = await readBootstrap(page);
  const material = before.materials.find((item) => item.active && item.trackingMode === 'quantity' && item.quantity >= 1);
  expect(material).toBeTruthy();

  await page.locator('.mobile-nav [data-open-scanner]:visible, .dashboard-heading [data-open-scanner]:visible').click();
  const scanner = page.getByRole('dialog', { name: '扫描耗材二维码' });
  const code = scanner.getByLabel('耗材码或库存单元码');
  const phone = testInfo.project.name.startsWith('mobile');
  if (phone) {
    await expect(code).toBeHidden();
    await expect(scanner.getByRole('button', { name: '查找' })).toHaveCount(0);
    await expect(scanner.locator('[data-start-scanner]')).toBeVisible();
    await expect(scanner.locator('[for="scanner-image-file"]')).toBeVisible();
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(code).toBeHidden();
    await page.setViewportSize({ width: 390, height: 844 });
  } else {
    await expect(code).toBeFocused();
    await expect(scanner.getByRole('button', { name: '打开摄像头' })).toBeEnabled();
    await scanTestLabel(page, '无效标签', phone);
    await expect(scanner.getByRole('status')).toContainText('请重新扫标签');
    await expect(code).toBeFocused();
    await expect.poll(() => code.evaluate(input => input.selectionEnd - input.selectionStart)).toBe('无效标签'.length);
  }
  await scanTestLabel(page, 'https://former-inventory.example.test/?material=' + material.id, phone);
  await expect(scanner).not.toBeVisible();
  await expect(page.locator('#material-name')).toHaveValue(material.name);
  expect((await readBootstrap(page)).transactionTotal).toBe(before.transactionTotal);
});

test('已核对的旧编号可扫码和直达，不改变库存', { tag: ['@flow-hid', '@workbench'] }, async ({ page }, testInfo) => {
  const oldId = '10189823-1b0f-4712-bb78-b1707215f552';
  const login = await page.request.post(`${baseUrl}/api/login`, { data: { username: 'student', password: 'demo123' } });
  expect(login.ok()).toBeTruthy();
  const before = await (await page.request.get(`${baseUrl}/api/bootstrap`)).json();
  const material = before.materials.find(row => row.trackingMode === 'quantity' && row.quantity > 0);
  material.previousLabels = [oldId];
  await page.route('**/api/bootstrap', route => route.fulfill({ json: before }));
  await page.goto(`${baseUrl}/?material=${oldId}`);
  const modal = page.locator('[data-modal="transaction"]');
  await expect(modal).toHaveClass(/open/);
  await expect(page.locator('#material-name')).toHaveValue(material.name);
  await modal.getByRole('button', { name: '取消' }).click();
  await page.locator('.mobile-nav [data-open-scanner]:visible, .dashboard-heading [data-open-scanner]:visible').click();
  await scanTestLabel(page, 'https://former-inventory.example.test/?material=' + oldId.toUpperCase(), testInfo.project.name.startsWith('mobile'));
  await expect(modal).toHaveClass(/open/);
  await expect(page.locator('#material-name')).toHaveValue(material.name);
  const after = await (await page.request.get(`${baseUrl}/api/bootstrap`)).json();
  expect(after.transactionTotal).toBe(before.transactionTotal);
  expect(after.materials.find(row => row.id === material.id).quantity).toBe(material.quantity);
});

test('首次读取登记机状态失败会自动恢复，不重复换人或提交登记', { tag: '@flow-sync' }, async ({ page }) => {
  let reads = 0;
  const writes = [];
  await page.clock.install();
  page.on('request', request => {
    if (request.method() === 'POST') writes.push(new URL(request.url()).pathname);
  });
  await page.route('**/api/warehouse/status', route => {
    if (++reads === 1) return route.abort();
    if (reads === 2) return route.fulfill({ status: 503, json: {} });
    return route.fulfill({ json: { sync: { enabled: true, connection: 'online', pending: 2, conflict: 0 } } });
  });
  await page.goto(baseUrl + '/warehouse/');
  await expect(page.locator('#notice')).toContainText('暂时连不上本机登记服务');
  await expect(page.locator('#identify')).toBeHidden();
  await page.clock.fastForward(1600);
  await expect.poll(() => reads).toBe(2);
  await page.clock.fastForward(3100);
  await expect(page.locator('#identify')).toBeVisible();
  await expect(page.locator('#notice')).toBeEmpty();
  await expect(page.locator('#sync-indicator')).toHaveText('2 笔待上传');
  await page.getByText('用个人账号登记').click();
  await expect(page.locator('#login-form')).toBeVisible();
  expect(writes).toEqual([]);
});

test('分仓库存：本仓缺货、全仓总数与搜索筛选独立', { tag: '@flow-sync' }, async ({ page }, testInfo) => {
  await page.request.post(baseUrl + '/api/login', { data: { username: 'admin', password: 'admin123' } });
  const before = await (await page.request.get(baseUrl + '/api/bootstrap')).json();
  const [a, b] = before.materials.filter(m => m.active && m.trackingMode === 'quantity');
  await page.route('**/api/bootstrap', route => route.fulfill({ json: { ...before, warehouseSelection: true,
    warehouseNames: { a: '试剂仓', b: '备用仓' } } }));
  await page.route('**/api/warehouse-balances?warehouseId=*', route => route.fulfill({ json: [
    { materialId: a.id, quantity: 0, total: 11 }, { materialId: b.id, quantity: 2, total: 3 },
  ] }));
  await page.goto(baseUrl);
  const nav = testInfo.project.name.startsWith('mobile') ? '.mobile-nav' : '.sidebar';
  await page.locator(nav + ' [data-view-target="inventory"]').click();
  const panel = page.locator('[data-view="inventory"]');
  const picker = panel.getByRole('combobox', { name: /库存仓库/ });
  const rows = panel.locator('[data-inventory-body] tr:visible');
  const original = await rows.count();
  await picker.click();
  await page.getByRole('option', { name: '试剂仓' }).click();
  await expect(rows).toHaveCount(2);
  const row = rows.filter({ hasText: a.name }).first();
  await expect(row.locator('[data-inventory-quantity]')).toHaveText('0');
  await expect(row.locator('[data-inventory-safety]')).toHaveText('11');
  await expect(row.locator('[data-inventory-status]')).toHaveText('缺货');
  await expect(panel.locator('[data-stock-summary]')).toContainText('2 / 2');
  expect(await panel.locator('.inventory-panel .table-scroll').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await expect(panel.locator('[data-material-action]:visible')).toHaveCount(0);
  await panel.screenshot({ path: testInfo.outputPath('stock-scope.png') });
  await panel.getByRole('combobox', { name: /本仓全部/ }).click();
  await page.getByRole('option', { name: '本仓缺货' }).click();
  await expect(rows).toHaveCount(1);
  await panel.locator('#inventory-search').fill('no-such-stock');
  await expect(rows).toHaveCount(0);
  await panel.locator('#inventory-search').clear();
  await picker.click();
  await page.getByRole('option', { name: '全部仓库' }).click();
  await expect(rows).toHaveCount(original);
  await expect(panel.getByRole('columnheader', { name: /安全/ })).toBeVisible();
  await expect(panel.locator('[data-stock-summary]')).toBeHidden();
});

test('仓库调拨：核对两仓余量、重试原单与成员只读', { tag: '@flow-sync' }, async ({ page }, testInfo) => {
  await page.request.post(baseUrl + '/api/login', { data: { username: 'admin', password: 'admin123' } });
  const before = await (await page.request.get(baseUrl + '/api/bootstrap')).json();
  const material = before.materials.find(m => m.active && m.trackingMode === 'quantity');
  const submitted = [];
  let member = false;
  await page.route('**/api/bootstrap', route => route.fulfill({ json: { ...before, warehouseSelection: true,
    user: member ? { ...before.user, role: 'member', isOwner: false } : before.user } }));
  await page.route('**/api/warehouse-balances?*', route => route.fulfill({ json: [
    { id: 'a', name: '试剂仓', quantity: 2.3 }, { id: 'b', name: '备用仓', quantity: 1 },
  ] }));
  await page.route('**/api/warehouse-transfers*', route => {
    if (route.request().method() === 'POST') {
      submitted.push({ id: route.request().headers()['x-request-id'], body: route.request().postDataJSON() });
      if (submitted.length === 1) return route.abort();
      return route.fulfill({ json: {} });
    }
    const filtered = new URL(route.request().url()).searchParams.get('warehouseId') === 'c';
    return route.fulfill({ json: { next: null, warehouseNames: { a: '试剂仓', b: '备用仓', c: '三楼仓' }, items: filtered ? [] : [{ materialName: material.name, fromName: '试剂仓', toName: '备用仓',
      unit: material.unit, quantity: 0.3, userName: '管理员', occurredAt: new Date().toISOString() }] } });
  });
  const open = async () => {
    await page.goto(baseUrl);
    const nav = testInfo.project.name.startsWith('mobile') ? '.mobile-nav' : '.sidebar';
    await page.locator(nav + ' [data-view-target="inventory"]').click();
    await page.locator('[data-inventory-more]').click();
    await page.locator('[data-inventory-action="transfer"]').click();
  };
  await open();
  const modal = page.locator('[data-modal="transfers"]');
  await modal.locator('#transfer-item').fill(material.name);
  await modal.getByRole('combobox', { name: /调出仓/ }).click();
  await page.getByRole('option', { name: /试剂仓/ }).click();
  const submit = modal.getByRole('button', { name: '核对调拨' });
  await modal.locator('#transfer-quantity').fill('3');
  await expect(submit).toBeDisabled();
  await modal.locator('#transfer-quantity').fill('0.3');
  await expect(modal.locator('[data-transfer-hint]')).toContainText('备用仓 余 1.3');
  await modal.locator('.modal').screenshot({ path: testInfo.outputPath('transfer.png') });
  await submit.click();
  await page.locator('[data-confirm-cancel]').last().click();
  expect(submitted).toHaveLength(0);
  for (let attempt = 0; attempt < 2; attempt++) {
    await submit.click();
    await page.locator('[data-confirm-submit]').click();
    if (!attempt) await expect(modal).toContainText('重试原单');
  }
  await expect(modal.locator('[data-transfer-rows]')).toContainText('试剂仓 调至 备用仓');
  expect(submitted).toHaveLength(2);
  expect(submitted[0].id).toBeTruthy();
  expect(submitted[0].body).toEqual({ materialId: material.id, fromId: 'a', toId: 'b', quantity: 0.3 });
  expect(submitted[1]).toEqual(submitted[0]);
  member = true;
  await open();
  await expect(modal.locator('[data-transfer-form]')).toBeHidden();
  await expect(modal.locator('[data-transfer-rows]')).toContainText('试剂仓 调至 备用仓');
  await modal.getByRole('combobox', { name: /涉及仓库/ }).click();
  await page.getByRole('option', { name: '三楼仓' }).click();
  await expect(modal.locator('[data-transfer-status]')).toHaveText('暂无调拨记录');
  await expect(modal.locator('[data-transfer-rows]')).toBeEmpty();
});

test('分仓领用：扫码后选择实际仓库再确认', { tag: ['@flow-sync', '@workbench'] }, async ({ page }, testInfo) => {
  await page.request.post(baseUrl + '/api/login', { data: { username: 'admin', password: 'admin123' } });
  const before = await (await page.request.get(baseUrl + '/api/bootstrap')).json();
  const material = before.materials.find(m => m.active && m.trackingMode === 'quantity' && m.quantity > 0);
  await page.route('**/api/bootstrap', route => route.fulfill({ json: { ...before, warehouseSelection: true } }));
  await page.route('**/api/warehouse-balances?*', route => route.fulfill({ json: [
    { id: 'a', name: '试剂仓', quantity: 0.1 }, { id: 'b', name: '备用仓', quantity: 2.2 },
  ] }));
  let submitted;
  await page.route('**/api/transactions', route => {
    submitted = route.request().postDataJSON();
    return route.fulfill({ json: {} });
  });
  await page.goto(baseUrl + '/?material=' + material.id);
  const dialog = page.locator('[data-modal="transaction"]');
  const picker = dialog.getByRole('combobox', { name: /登记仓库/ });
  await expect(picker).toContainText('请选择仓库');
  await expect(dialog.locator('[data-material-hint]')).toContainText('各仓合计 2.3 ');
  await picker.click();
  await page.getByRole('option', { name: /备用仓/ }).click();
  await expect(picker).toContainText('备用仓');
  expect(submitted).toBeUndefined();
  expect(await dialog.locator('.modal').evaluate(el => el.scrollWidth <= el.clientWidth)).toBeTruthy();
  await dialog.locator('.modal').screenshot({ path: testInfo.outputPath('scope.png') });
  await page.locator('#material-quantity').fill('1');
  await page.locator('#material-person').fill('101');
  await dialog.locator('button[type="submit"]').click();
  await expect.poll(() => submitted).toMatchObject({ materialId: material.id, warehouseId: 'b', type: 'out' });
});

test('首次分仓核对小数余量，确认后按名称选择登记机仓库', { tag: '@flow-sync' }, async ({ page }, testInfo) => {
  const session = await page.request.post(baseUrl + '/api/login', { data: { username: 'admin', password: 'admin123' } });
  expect(session.ok()).toBeTruthy();
  let allocated = false;
  await page.route('**/api/warehouse-sync/settings', route => {
    const config = { mode: 'receiver', scoped: true };
    if (route.request().method() === 'GET') return route.fulfill({ json: allocated
      ? { ...config, warehouses: ['store-1','store-2'], warehouseNames: { 'store-1': '试剂仓', 'store-2': '备用仓' }, devices: [] }
      : { ...config, allocationRequired: true, materials: [{ id: 'm', name: '缓冲液', unit: '升', quantity: 0.3 }] } });
    const input = route.request().postDataJSON();
    expect(input.warehouses.map(w => w.items[0].quantity)).toEqual([0.1,0.2]);
    if (input.action === 'preview-allocation') return route.fulfill({ json: { digest: 'preview', materialCount: 1 } });
    expect(input.confirmation).toBe('preview');
    allocated = true;
    return route.fulfill({ json: { allocated } });
  });
  await page.goto(baseUrl);
  const panel = await openWarehouseSync(page, testInfo);
  await panel.getByLabel('仓库 1 名称').fill('试剂仓');
  await panel.getByLabel('仓库 2 名称').fill('备用仓');
  await panel.getByLabel('缓冲液 · 试剂仓').fill('0.1');
  await expect(panel).toContainText('还差 0.2');
  await panel.getByLabel('缓冲液 · 备用仓').fill('0.2');
  await expect(panel).toContainText('已分完');
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBeTruthy();
  await panel.screenshot({ path: testInfo.outputPath('allocation.png') });
  await panel.getByRole('button', { name: '核对分配' }).click();
  await page.getByRole('button', { name: '备份并分仓' }).click();
  await expect(panel.getByRole('combobox')).toContainText('试剂仓 · 未绑定');
});

test('分仓登记机按仓生成配对码，返回后隐藏并确认停用', { tag: '@flow-sync' }, async ({ page }, testInfo) => {
  const session = await page.request.post(baseUrl + '/api/login', { data: { username: 'admin', password: 'admin123' } });
  expect(session.ok()).toBeTruthy();
  let devices = [];
  await page.route('**/api/warehouse-sync/settings', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      mode: 'receiver', scoped: true, warehouses: ['a', 'b'], devices,
    } });
    const input = route.request().postDataJSON();
    if (input.action === 'pair-device') {
      expect(input).toEqual({ action: 'pair-device', warehouseId: 'b', name: '耗材仓电脑' });
      devices = [{ deviceId: 'desk', name: input.name, warehouseId: 'b', disabledAt: null }];
      return route.fulfill({ json: { code: 'OLS1.test-only' } });
    }
    expect(input).toEqual({ action: 'disable-device', deviceId: 'desk', confirmation: 'desk' });
    devices = [];
    return route.fulfill({ json: { devices } });
  });
  await page.goto(baseUrl);
  const panel = await openWarehouseSync(page, testInfo);
  await panel.getByRole('combobox').click();
  await page.getByRole('option', { name: 'b · 未绑定' }).click();
  await expect(panel.getByLabel('登记机名称')).toBeVisible();
  await panel.getByLabel('登记机名称').fill('耗材仓电脑');
  await panel.getByRole('button', { name: '生成配对码' }).click();
  await expect(panel.locator('#warehouse-pairing-code')).toHaveValue('OLS1.test-only');
  await panel.getByRole('button', { name: '复制配对码' }).click();
  await expect(panel.locator('[data-sync-status]')).toContainText(/已复制|已选中/);
  await panel.getByRole('button', { name: '返回设备列表' }).click();
  await expect(panel.getByRole('combobox')).toContainText('b · 已绑定');
  await expect(panel.locator('#warehouse-pairing-code')).toHaveValue('');
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBeTruthy();
  await panel.screenshot({ path: testInfo.outputPath('scoped-device.png') });
  await panel.getByRole('button', { name: '停用登记机' }).click();
  await page.getByRole('button', { name: '确认停用' }).click();
  await expect(panel.getByRole('combobox')).toContainText('b · 未绑定');
});

test('仓库同步区分断网、服务器连通和待管理员核对的登记', { tag: '@flow-sync' }, async ({ page }, testInfo) => {
  if (testInfo.project.name === 'desktop') await page.setViewportSize({ width: 1024, height: 600 });
  const owner = await page.request.post(`${baseUrl}/api/login`, { data: { username: 'admin', password: 'admin123' } });
  expect(owner.ok()).toBeTruthy();
  const status = { enabled: true, connection: 'unreachable', pending: 2, conflict: 0, applied: 0, voided: 0, inventoryUnitSync: false };
  const materialName = '超长耗材名称'.repeat(16);
  const reason = '成员的课题组已变更，请核对原登记。';
  const operationId = '17c8971b-caf2-4d27-a0a8-d9843e91477d';
  await page.route('**/api/warehouse/status', (route) => route.fulfill({ json: { sync: status } }));
  await page.route('**/api/warehouse/sync-status', (route) => route.fulfill({ json: {
    ...status, connection: 'serverBusy', retryInSeconds: 90, warehouseId: 'warehouse-a', deviceId: 'terminal-a', lastSyncAt: '2026-12-09T10:00:00.000Z',
    blocked: { reason, operationId, occurredAt: '2026-12-09T09:00:00.000Z', direction: 'out', itemCount: 1,
      canReduce: true, canVoid: true, decimalReview: true, lines: [{ name: materialName, quantity: 0.0003, unit: '升', balance: 0.0002 }] },
  } }));

  await page.goto(`${baseUrl}/warehouse/`);
  const indicator = page.locator('#sync-indicator');
  await expect(indicator).toHaveText('服务器未连接 · 2 笔待上传');
  await expect(page.locator('#inventory-sync-scope')).toContainText('按批次、单件或格位管理的物品，请在库存服务器上登记');
  Object.assign(status, { connection: 'online', pending: 1, conflict: 1, applied: 1 });
  await page.reload();
  await expect(indicator).toHaveText('1 笔需管理员核对 · 1 笔待上传');
  await expect(page.locator('body')).not.toContainText(materialName);
  await expect(page.locator('body')).not.toContainText(reason);

  let connection = 'unauthorized';
  let localFailure = true;
  await page.route('**/api/warehouse-sync/settings', (route) => {
    if (localFailure) return route.abort();
    if (route.request().method() === 'POST') {
      expect(route.request().postDataJSON()).toEqual({ action: 'test' });
      connection = 'serverBusy';
      return route.fulfill({ json: { origin: 'https://inventory.example.org' } });
    }
    return route.fulfill({ json: { ...status, connection, retryInSeconds: connection === 'serverBusy' ? 18 : null,
      mode: 'terminal', configured: true, canInitialize: false, origin: 'https://inventory.example.org' } });
  });
  await page.clock.install();
  await page.goto(baseUrl);
  const panel = await openWarehouseSync(page, testInfo);
  await expect(panel).toContainText('暂时无法读取本机同步设置');
  localFailure = false;
  await panel.getByRole('button', { name: '重新读取设置' }).click();
  await expect(panel).toContainText('同步已暂停');
  localFailure = true;
  await page.clock.fastForward(5100);
  await expect(panel).toContainText('无法读取本机同步状态');
  localFailure = false;
  await page.clock.fastForward(5100);
  await expect(panel).toContainText('同步已暂停');
  await expect(panel).toContainText('核对登记机配对信息');
  await expect(panel).not.toContainText('其他耗材可继续同步');
  await expect(panel.getByRole('button', { name: '测试连接' })).toHaveClass(/primary/);
  await expect(panel).toContainText('只同步按总数量登记的耗材');
  await panel.screenshot({ path: testInfo.outputPath('sync-paused.png') });
  await panel.getByRole('button', { name: '测试连接' }).click();
  await page.clock.fastForward(2100);
  await expect(panel).toContainText('约 18 秒后自动重试连接');
  await expect(panel).toContainText('服务器暂时不可用 · 1 笔需管理员核对 · 1 笔待上传');
  expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBeTruthy();
  await panel.getByRole('link', { name: '核对未同步的登记' }).click();
  await expect(page.locator('#sync-review-summary span')).toHaveText(['服务器暂时不可用', '1 笔需管理员核对', '1 笔待上传', '已同步到服务器 1 笔']);
  await expect(page.locator('#sync-review-advice')).toContainText('约 90 秒后自动重试连接');
  const details = page.locator('#sync-conflict');
  await expect(details).toContainText('这笔登记未同步，没有改动服务器库存。');
  await expect(details).toContainText(`服务器未接收的原因：${reason}`);
  await expect(details).toContainText(operationId);
  await expect(details.locator('dl')).toContainText('原登记：0.0003 升 · 同步失败时服务器库存：0.0002 升');
  await expect(details).toContainText('请在这里处理，不要重复登记。');
  const action = page.getByLabel('处理方式');
  await action.selectOption('reduce');
  await expect(page.getByLabel('实际出入库数量')).toBeVisible();
  await expect(details).toContainText('按差额更正本机库存');
  const quantity = page.getByLabel('实际出入库数量');
  await quantity.fill('0');
  await action.selectOption('void');
  await expect(quantity).toBeHidden();
  await expect(quantity).toBeDisabled({ timeout: 1500 });
  await expect(details).toContainText('仅在实物没有出入库时作废');
  const submitted = [];
  await page.route('**/api/warehouse/sync-retry', route => {
    submitted.push(route.request().postDataJSON());
    return route.fulfill({ json: { ...status, conflict: 0, awaitingReview: true } });
  });
  await page.getByLabel('核对说明').fill('实物领用 0.0002 升');
  await page.getByRole('button', { name: '提交作废' }).click();
  const confirmation = page.getByRole('dialog');
  await expect(confirmation).toContainText('本机库存加回 0.0003 升');
  await confirmation.getByRole('button', { name: '取消' }).click();
  expect(submitted).toHaveLength(0);
  await action.selectOption('reduce');
  await quantity.fill('0.0003');
  expect(await quantity.evaluate(el => el.checkValidity())).toBe(false);
  await quantity.fill('0.0002');
  await expect(page.locator('#sync-effect')).toContainText('本机库存加回 0.0001 升');
  await details.screenshot({ path: testInfo.outputPath('review-effect.png') });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  if (testInfo.project.name === 'desktop') {
    const image = testInfo.outputPath('warehouse-sync-review.png');
    await page.screenshot({ path: image, fullPage: true });
    await testInfo.attach('warehouse-sync-review', { path: image, contentType: 'image/png' });
  }
  await page.getByRole('button', { name: '提交调减' }).click();
  await expect(confirmation).toContainText('改为 0.0002 升');
  await confirmation.getByRole('button', { name: '确认调减' }).click();
  await expect(page.locator('#sync-last-success')).toContainText('等待服务器确认');
  await expect(page.locator('#sync-review-advice')).toBeHidden();
  expect(submitted).toEqual([{ action: 'reduce', quantity: 0.0002, note: '实物领用 0.0002 升', operationId, attempt: 0 }]);
});

test('同步详情在本机中断后恢复同一笔草稿，管理员退出后清空明细', { tag: '@flow-sync' }, async ({ page }, testInfo) => {
  await page.clock.install();
  let mode = 'online';
  let reads = 0;
  let writes = 0;
  let overview = 0;
  const blocked = { operationId: 'operation-1', attempt: 0, occurredAt: '2026-12-09T09:00:00Z',
    direction: 'out', itemCount: 1, reason: '库存不足', canReduce: true, canVoid: true,
    lines: [{ name: '一次性移液管', quantity: 4, unit: '支', balance: 2 }] };
  await page.route('**/api/warehouse/status', route => { overview++; return route.abort(); });
  await page.route('**/api/warehouse/sync-retry', route => { writes++; return route.abort(); });
  await page.route('**/api/warehouse/sync-status', async route => {
    reads++;
    if (mode === 'down') return route.abort();
    if (mode === 'expired') return route.fulfill({ status: 403, json: { error: '请重新登录' } });
    return route.fulfill({ json: { enabled: true, connection: mode, warehouseId: 'warehouse-a', deviceId: 'terminal-a',
      pending: 2, conflict: 1, applied: 6, blocked } });
  });
  await page.goto(`${baseUrl}/warehouse/?sync=1`);
  const summary = page.locator('#sync-review-summary');
  const note = page.getByLabel('核对说明');
  await expect(summary).toContainText('服务器已连接');
  await expect(page.locator('#sync-indicator')).toBeHidden();
  expect(overview).toBe(0);
  await note.fill('现场核对中');
  mode = 'down';
  await page.clock.fastForward(5100);
  await expect(summary).toContainText('无法读取本机同步状态');
  await expect(page.locator('#sync-conflict')).toBeHidden();
  await expect(page.locator('#sync-device-details')).toBeHidden();
  await expect(page.locator('body')).not.toContainText('服务器已连接');
  mode = 'unauthorized';
  await page.clock.fastForward(5100);
  await expect(summary).toContainText('同步已暂停');
  await expect(page.locator('#sync-review-advice')).toContainText('返回工作台');
  await expect(note).toHaveValue('现场核对中');
  await expect(note).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await page.screenshot({ path: testInfo.outputPath('review-recovered.png'), fullPage: true });
  blocked.attempt++;
  await page.clock.fastForward(5100);
  await expect(note).toHaveValue('');
  await note.fill('新尝试');
  mode = 'expired';
  await page.clock.fastForward(5100);
  await expect(summary).toContainText('管理员账号登录');
  await expect(page.locator('#sync-retry-note')).toHaveValue('');
  await expect(page.locator('#sync-conflict-details')).toBeEmpty();
  await expect(page.locator('#sync-device-identifiers')).toBeEmpty();
  const atLogout = reads;
  await page.clock.fastForward(15000);
  expect(reads).toBe(atLogout);
  expect(writes).toBe(0);
});

test('同步详情忽略提交前的慢响应，丢失确认时只查状态不重发', { tag: '@flow-sync' }, async ({ page }) => {
  await page.clock.install();
  const blocked = { operationId: 'slow-review', direction: 'out', occurredAt: '2026-12-09T09:00:00Z',
    reason: '库存不足', itemCount: 1, lines: [{ name: '移液管', quantity: 4, unit: '支' }] };
  let reads = 0;
  let writes = 0;
  let delayed;
  await page.route('**/api/warehouse/sync-status', route => {
    reads++;
    if (reads === 2) { delayed = route; return; }
    return route.fulfill({ json: { enabled: true, connection: 'online',
      ...(writes ? { applied: 1 } : { conflict: 1, blocked }) } });
  });
  await page.route('**/api/warehouse/sync-retry', route => {
    writes++;
    return route.abort();
  });
  await page.goto(`${baseUrl}/warehouse/?sync=1`);
  await page.getByLabel('核对说明').fill('已按实物核对');
  await page.clock.fastForward(5100);
  await expect.poll(() => Boolean(delayed)).toBe(true);
  await page.clock.fastForward(5100);
  expect(reads).toBe(2);
  await page.getByRole('button', { name: '重试原单' }).click();
  await expect(page.locator('#notice')).toContainText('不要重复提交');
  await expect(page.locator('#sync-conflict')).toBeHidden();
  const response = page.waitForResponse('**/api/warehouse/sync-status');
  await delayed.fulfill({ json: { enabled: true, connection: 'online', conflict: 1, blocked } });
  await (await response).finished();
  await expect(page.locator('#sync-review-summary')).toContainText('无法读取本机同步状态');
  await page.clock.fastForward(5100);
  await expect(page.locator('#sync-review-summary')).toContainText('已同步到服务器 1 笔');
  await expect(page.locator('#sync-conflict')).toBeHidden();
  expect(writes).toBe(1);
});

test('未确认接收端支持时提示分单，仍可登记统一去向', { tag: '@flow-manual' }, async ({ page }) => {
  await page.request.post(baseUrl + '/api/login', { data: { username: 'admin', password: 'admin123' } });
  const { materials } = await (await page.request.get(baseUrl + '/api/bootstrap')).json();
  const items = materials.filter(item => item.trackingMode === 'quantity' && item.quantity > 2).slice(0, 2);
  await page.route('**/api/warehouse/status', route => route.fulfill({ json: {
    sync: { enabled: true, connection: 'online', pending: 0, conflict: 0 },
  } }));
  await page.goto(baseUrl + '/warehouse/');
  await page.getByText('用个人账号登记', { exact: true }).click();
  await page.getByLabel('个人账号', { exact: true }).fill('student');
  await page.getByLabel('密码', { exact: true }).fill('demo123');
  await page.getByRole('button', { name: '开始登记' }).click();
  const field = page.getByLabel('扫码或查找物品');
  for (const item of items) {
    await field.fill(baseUrl + '/?material=' + item.id);
    await field.press('Enter');
    await expect(page.locator('[data-item-id="' + item.id + '"]')).toBeVisible();
  }
  await expect(page.locator('#party-sync-hint')).toContainText('按去向分单');
  await expect(page.getByRole('button', { name: /修改去向/ })).toHaveCount(0);
  await page.locator('#counterparty').fill('A302');
  await expect(page.getByRole('button', { name: '确认出库' })).toBeEnabled();
});

test('多去向登记丢失响应后刷新只查本人回执，不重发清单', { tag: '@flow-manual' }, async ({ page }) => {
  const login = async (username, password) => {
    await page.getByText('使用账号密码', { exact: true }).click();
    await page.getByLabel('账号', { exact: true }).fill(username);
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '开始登记' }).click();
    await expect(page.locator('#register')).toBeVisible();
  };
  const bootstrap = async () => (await page.request.get(baseUrl + '/api/bootstrap')).json();
  await page.request.post(baseUrl + '/api/login', { data: { username: 'admin', password: 'admin123' } });
  const before = await bootstrap();
  const materials = before.materials.filter(item => item.trackingMode === 'quantity' && item.quantity > 2).slice(0, 2);
  expect(materials).toHaveLength(2);
  await page.goto(baseUrl + '/warehouse/');
  await login('student', 'demo123');
  const scan = async item => {
    const field = page.getByLabel('扫码或查找物品');
    await field.fill(`${baseUrl}/?material=${item.id}`);
    await field.press('Enter');
    await expect(page.locator(`[data-item-id="${item.id}"]`)).toBeVisible();
  };
  for (const item of materials) await scan(item);
  await page.locator('#counterparty').fill('A302');
  const second = page.locator(`[data-item-id="${materials[1].id}"]`);
  await second.locator('.change-party').click();
  await second.locator('.line-party input').fill('B305');
  await page.locator('#confirm').click();
  const markers = () => page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('ols.receipt.')));
  await expect(page.locator('#party-dialog')).toBeVisible();
  expect(await markers()).toHaveLength(0);
  await page.route('**/api/warehouse/register', async route => {
    expect((await route.fetch()).status()).toBe(201);
    await route.abort();
  }, { times: 1 });
  await page.locator('#party-submit').click();
  await expect(page.locator('#notice')).toContainText('还未收到');
  const pendingKeys = await markers();
  expect(pendingKeys).toHaveLength(1);
  await page.locator('#return-workbench').click();
  await expect(page.getByRole('dialog', { name: '还没收到提交结果' })).toBeVisible();
  await page.locator('#credential-dialog').getByRole('button', { name: '取消' }).click();
  expect(await markers()).toEqual(pendingKeys);
  let reads = 0, writes = 0;
  page.on('request', request => {
    if (request.url().includes('/api/warehouse/receipt?')) reads++;
    if (request.url().endsWith('/api/warehouse/register')) writes++;
  });
  page.once('dialog', dialog => dialog.accept());
  await page.reload();
  await login('admin', 'admin123');
  const recovered = page.locator('#recovered-receipts');
  await expect(recovered).toBeEmpty();
  expect(reads).toBe(0);
  await page.locator('#end-session').click();
  await login('student', 'demo123');
  await expect(recovered).toContainText('2 项出库，仅保存在本机');
  await expect(recovered).toBeInViewport({ ratio: 0.99 });
  if (page.viewportSize().width >= 960) {
    await expect(page.locator('#scan-text')).toBeInViewport({ ratio: 0.99 });
    await expect(page.locator('#confirm')).toBeInViewport({ ratio: 0.99 });
  }
  await expect(page.locator('#cart li')).toHaveCount(0);
  expect(await markers()).toHaveLength(0);
  expect([reads, writes]).toEqual([1, 0]);
  const after = await bootstrap();
  expect(after.transactionTotal).toBe(before.transactionTotal + 2);
  for (const [index, item] of materials.entries()) {
    expect(after.materials.find(row => row.id === item.id).quantity).toBe(item.quantity - 1);
    expect(after.transactions.slice(0, 2).find(row => row.materialId === item.id)?.counterparty).toBe(['A302', 'B305'][index]);
  }
  await page.locator('#end-session').click();
  await expect(recovered).toBeEmpty();
  await page.evaluate(key => {
    const scope = key.slice(0, key.lastIndexOf('.') + 1);
    sessionStorage.setItem(scope + crypto.randomUUID(), String(Date.now() - 86_500_000));
    sessionStorage.setItem(scope + crypto.randomUUID(), String(Date.now()));
  }, pendingKeys[0]);
  await login('student', 'demo123');
  await expect(recovered).toContainText('暂未查到');
  expect([reads, writes]).toEqual([2, 0]);
  expect(await markers()).toHaveLength(1);
  await recovered.getByRole('button', { name: '已核对流水，清除此提示' }).click();
  expect(await markers()).toHaveLength(0);
  await page.locator('#end-session').click();
  await page.evaluate(() => Object.defineProperty(window, 'sessionStorage', { get() { throw new Error('disabled'); } }));
  await login('student', 'demo123');
  await page.getByText('入库', { exact: true }).click();
  await scan(materials[0]);
  await page.getByLabel('来源', { exact: true }).fill('回执核对夹具');
  await page.locator('#confirm').click();
  await expect(page.locator('#receipt-title')).toHaveText('入库登记成功');
  expect((await bootstrap()).transactionTotal).toBe(after.transactionTotal + 1);
});

test('仓库终端断外网时支持个人码、旧标签、重试和手工入库', { tag: '@flow-manual' }, async ({ page }, testInfo) => {
  await page.context().route('**/*', (route) => new URL(route.request().url()).origin === baseUrl ? route.continue() : route.abort());
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      value: () => Promise.reject(new DOMException('camera permission denied in test', 'NotAllowedError')),
    });
  });
  const owner = await page.request.post(`${baseUrl}/api/login`, { data: { username: 'admin', password: 'admin123' } });
  expect(owner.ok()).toBeTruthy();
  await page.goto(baseUrl);
  const warehouseSettings = await openWarehouseSync(page, testInfo);
  await expect(warehouseSettings.getByRole('heading', { name: '单机工作台' })).toBeVisible();
  await expect(warehouseSettings.getByLabel('配对码')).toBeHidden();
  await expect(warehouseSettings.getByText('这台电脑已有本机数据', { exact: false })).toBeHidden();
  const disclosure = warehouseSettings.getByText('连接库存服务器（可选）', { exact: true });
  await disclosure.focus();
  await disclosure.press('Enter');
  await expect(warehouseSettings.getByText('这台电脑已有本机数据', { exact: false })).toBeVisible();
  await expect(warehouseSettings.getByLabel('配对码')).toBeVisible();
  const testConnection = warehouseSettings.getByRole('button', { name: '测试连接' });
  await expect(testConnection).toBeVisible();
  await expect(warehouseSettings.getByRole('button', { name: '开启同步' })).toHaveCount(0);
  let inventoryUnitSync;
  await page.route('**/api/warehouse-sync/settings', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    expect(route.request().postDataJSON().action).toBe('test');
    await route.fulfill({ json: { origin: 'https://inventory.example.org', materials: 4, members: 6, inventoryUnitSync } });
  });
  await warehouseSettings.getByLabel('配对码').fill('OLS1.test-pairing-code');
  await testConnection.click();
  await expect(warehouseSettings.getByRole('status')).toContainText('服务器 4 项耗材 · 6 位成员');
  await expect(warehouseSettings.locator('[data-sync-scope]')).toContainText('服务器未说明是否同步库存单元');
  inventoryUnitSync = false;
  await warehouseSettings.getByLabel('配对码').fill('OLS1.other-test-pairing-code');
  await expect(warehouseSettings.locator('[data-sync-scope]')).toBeHidden();
  await testConnection.click();
  await expect(warehouseSettings.locator('[data-sync-scope]')).toContainText('只同步按总数量登记的耗材');
  if (process.env.WAREHOUSE_QA_SCREENSHOTS) {
    const image = testInfo.outputPath('warehouse-standalone-settings.png');
    await page.screenshot({ path: image });
    await testInfo.attach('warehouse-standalone-settings', { path: image, contentType: 'image/png' });
  }
  await warehouseSettings.locator('[data-close-modal]').click();
  await expect(warehouseSettings).toBeHidden();
  await openSidebar(page, testInfo);
  await page.locator('[data-open-warehouse]').click();
  await expect(page).toHaveURL(`${baseUrl}/warehouse/`);
  await expect(page.getByLabel('个人码或卡号', { exact: true })).toBeVisible();
  const purpose = page.locator('.warehouse-purpose');
  await expect(purpose).toBeVisible();
  await expect(purpose).toContainText('仓库共用电脑上轮流登记出入库');
  await expect(purpose).toContainText('手机或个人电脑');
  await expect(purpose.getByRole('link', { name: '工作台' })).toHaveAttribute('href', '/');
  if (process.env.WAREHOUSE_QA_SCREENSHOTS) {
    await page.screenshot({ path: testInfo.outputPath('warehouse-standby.png') });
  }
  expect((await page.request.get(baseUrl + '/api/bootstrap')).status()).toBe(401);
  expect((await page.request.post(baseUrl + '/api/login', { data: { username: 'admin', password: 'admin123' } })).ok()).toBeTruthy();
  const before = await (await page.request.get(`${baseUrl}/api/bootstrap`)).json();
  const directory = await (await page.request.get(`${baseUrl}/api/warehouse/members`)).json();
  const member = directory.members.find((entry) => entry.username === 'student');
  const material = before.materials.find((entry) => entry.trackingMode === 'quantity' && entry.quantity > 2);
  await page.goto(`${baseUrl}/warehouse/?setup=1`);
  await selectWarehouseMember(page, member.username);
  await expect(purpose).toBeHidden();
  const badgeResponse = page.waitForResponse('**/api/warehouse/badge');
  await page.getByRole('button', { name: '查看个人码' }).click();
  const { code } = await (await badgeResponse).json();
  expect(code).toMatch(/^OLS1[A-F0-9]{32}$/);
  await expect(page.getByRole('img', { name: '成员个人二维码' })).toBeVisible();
  await page.goto(`${baseUrl}/warehouse/`);
  const badge = page.getByLabel('个人码或卡号', { exact: true });
  await page.getByRole('button', { name: '用摄像头扫个人码' }).click();
  await expect(page.locator('#camera-status')).toContainText('输入账号密码');
  await badge.fill(`https://previous.example.test/?material=${material.id}`);
  await badge.press('Enter');
  await expect(page.locator('#notice')).toContainText('这是物品标签');
  await expect(badge).toHaveValue('');
  await badge.fill(code);
  await badge.press('Enter');
  await expect(page.locator('#member-name')).toHaveText(member.name);
  await expect(purpose).toBeHidden();
  const scanner = page.getByLabel('扫码或查找物品');
  await expect(page.locator('#cart-next')).toContainText('填写去向');
  await scanner.fill(code);
  await scanner.press('Enter');
  await expect(page.locator('#notice')).toContainText('这是个人码');
  await expect(scanner).toHaveValue('');
  await expect(page.getByRole('button', { name: '用摄像头扫码' })).toBeVisible();
  await page.getByRole('button', { name: '用摄像头扫码' }).click();
  await expect(page.locator('#camera-tools-panel')).toBeVisible();
  await expect(page.locator('#camera-status')).toContainText('没有摄像头权限');
  await scanner.fill('https://previous.example.test/?material=17c8971b-caf2-4d27-a0a8-d9843e91477d');
  await scanner.press('Enter');
  const registrationNotice = page.locator('#notice');
  await expect(registrationNotice).toHaveRole('status');
  await expect(page.locator('#sync-indicator')).toHaveRole('status');
  await expect(registrationNotice).toContainText('本机找不到此标签');
  await expect(page.locator('#cart li')).toHaveCount(0);
  await scanner.fill(`https://previous.example.test/?material=${material.id}`);
  await scanner.press('Enter');
  await expect(page.locator('#cart li')).toHaveCount(1);
  await scanner.fill(`https://previous.example.test/?material=${material.id}`);
  await scanner.press('Enter');
  await expect(registrationNotice).toContainText('已在清单里');
  await expect(page.locator('#cart [data-highlighted]')).toHaveCount(1);
  await expect(page.getByLabel(`${material.name}数量`)).toHaveValue('1');
  const plus = page.getByRole('button', { name: `增加一份：${material.name}` });
  const minus = page.getByRole('button', { name: `减少一份：${material.name}` });
  await plus.click();
  await expect(page.getByLabel(`${material.name}数量`)).toHaveValue('2');
  await minus.click();
  await expect(minus).toBeDisabled();
  const amount = page.getByLabel(`${material.name}数量`, { exact: true });
  await amount.fill('0.1');
  await plus.click();
  await minus.click();
  await expect(amount).toHaveValue('0.1');
  await amount.fill(String(material.quantity + 1));
  await expect(page.locator('#cart')).toContainText('库存不足');
  expect(await amount.evaluate((field) => field.validity.customError)).toBe(true);
  await page.locator('.use-available').click();
  await expect(amount).toHaveValue(String(material.quantity));
  await expect(page.locator('.use-available')).toBeHidden();
  await amount.fill('1');
  await expect(page.locator('#cart')).not.toContainText('库存不足');
  await page.getByLabel('去向', { exact: true }).fill('仓库试点工位');
  await page.locator('#end-session').click();
  await expect(page.getByRole('dialog', { name: '放弃本次登记？' })).toBeVisible();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.getByLabel('去向', { exact: true })).toHaveValue('仓库试点工位');

  await page.route('**/api/warehouse/register', async (route) => {
    await route.fetch();
    await route.abort();
  }, { times: 1 });
  await page.getByRole('button', { name: '确认出库' }).click();
  await expect(registrationNotice).toContainText('还未收到本次提交结果');
  await expect(plus).toBeDisabled();
  await page.locator('#end-session').click();
  await expect(page.getByRole('dialog', { name: '还没收到提交结果' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '重试提交' }).click();
  await expect(page.locator('#receipt-title')).toHaveText('出库登记成功');
  await expect(page.locator('#member-name')).toBeEmpty();
  if (process.env.WAREHOUSE_QA_SCREENSHOTS) await page.screenshot({ path: testInfo.outputPath('warehouse-success.png') });
  await expect(page.locator('#notice')).toHaveText('1 项出库登记已保存在这台电脑。');
  await expect(page.locator('#sync-indicator')).toHaveText('仅保存在这台电脑');
  await expect(badge).toBeVisible();
  await expect(purpose).toBeVisible();
  const afterOut = await (await page.request.get(`${baseUrl}/api/bootstrap`)).json();
  expect(afterOut.transactionTotal).toBe(before.transactionTotal + 1);

  await page.getByText('使用账号密码', { exact: true }).click();
  await page.getByLabel('账号', { exact: true }).fill('student');
  await page.getByLabel('密码', { exact: true }).fill('incorrect-test-password');
  await page.getByRole('button', { name: '开始登记' }).click();
  await expect(page.locator('#notice')).toContainText('忘记密码');
  await expect(page.getByLabel('密码', { exact: true })).toHaveValue('');
  await page.getByLabel('账号', { exact: true }).fill('student');
  await page.getByLabel('密码', { exact: true }).fill('demo123');
  await page.getByRole('button', { name: '开始登记' }).click();
  await page.getByText('入库', { exact: true }).click();
  await expect(page.locator('#cart-next')).toContainText('填写来源');
  await scanner.fill('不存在的测试物品-unknown');
  await expect(page.locator('#search-summary')).toContainText('未找到物品');
  await page.getByRole('button', { name: '全部分类', exact: true }).click();
  await expect(scanner).toHaveValue('');
  await expect(page.getByRole('button', { name: '按分类找' })).toBeVisible();
  await page.locator('#search-results').getByRole('button', { name: material.category, exact: true }).click();
  await expect(page.locator('#search-summary')).toContainText(material.category);
  await expect(page.locator('#search-results')).toContainText('现有');
  if (process.env.WAREHOUSE_QA_SCREENSHOTS) await page.screenshot({ path: testInfo.outputPath('warehouse-category.png'), fullPage: true });
  await page.getByRole('button', { name: '收起', exact: true }).click();
  await scanner.fill(material.name);
  await expect(page.locator('#search-results')).toContainText(material.name);
  await expect(scanner).toBeFocused();
  await expect(page.locator('#cart li')).toHaveCount(0);
  await page.locator('#search-results button').first().click();
  await page.getByLabel('来源', { exact: true }).fill('退库');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(await page.evaluate(() => innerWidth));
  if (process.env.WAREHOUSE_QA_SCREENSHOTS) {
    const image = testInfo.outputPath('warehouse-register.png');
    await page.screenshot({ path: image, fullPage: true });
    await testInfo.attach('warehouse-register', { path: image, contentType: 'image/png' });
  }
  await page.getByRole('button', { name: '确认入库' }).click();
  await expect(page.locator('#notice')).toHaveText('1 项入库登记已保存在这台电脑。');
  const afterIn = await (await page.request.get(`${baseUrl}/api/bootstrap`)).json();
  expect(afterIn.materials.find((entry) => entry.id === material.id).quantity).toBe(material.quantity);

  await page.clock.install();
  await badge.fill(code);
  await badge.press('Enter');
  await scanner.fill(material.name);
  await page.getByRole('button', { name: '查找' }).click();
  await page.locator('#search-results button').first().click();
  await expect(page.locator('#cart li')).toHaveCount(1);
  await page.clock.fastForward(102_000);
  await expect(page.locator('#idle-warning')).toBeVisible();
  if (process.env.WAREHOUSE_QA_SCREENSHOTS) await page.screenshot({ path: testInfo.outputPath('warehouse-idle.png'), fullPage: true });
  await page.route('**/api/warehouse/touch', (route) => route.abort(), { times: 1 });
  await page.getByRole('button', { name: '继续登记', exact: true }).click();
  await expect(page.locator('#idle-warning')).toContainText('未能延长');
  await page.getByRole('button', { name: '继续登记', exact: true }).click();
  await expect(page.locator('#idle-warning')).toBeHidden();
  await page.clock.fastForward(21_000);
  await expect(page.locator('#cart li')).toHaveCount(1);
  await page.locator('#end-session').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.clock.fastForward(125_000);
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(badge).toBeVisible();
  await expect(page.locator('#cart li')).toHaveCount(0);
  const afterIdle = await (await page.request.get(`${baseUrl}/api/bootstrap`)).json();
  expect(afterIdle.transactionTotal).toBe(afterIn.transactionTotal);

  await badge.fill(code);
  await badge.press('Enter');
  const second = before.materials.find(entry => entry.trackingMode === 'quantity' && entry.id !== material.id && entry.quantity >= 1);
  for (const item of [material, second]) {
    await scanner.fill(`https://previous.example.test/?material=${item.id}`);
    await scanner.press('Enter');
    await expect(page.locator(`[data-item-id="${item.id}"]`)).toBeVisible();
  }
  await page.locator('#counterparty').fill('A302');
  await page.locator('.change-party').first().click();
  await page.locator('.line-party input').first().fill('B305');
  await amount.fill('2');
  await page.locator('.remove-line').first().click();
  await expect(page.locator('#cart li')).toHaveCount(1);
  if (testInfo.project.name === 'desktop') await page.locator('#undo-remove').click();
  else await page.locator('#undo-remove').tap();
  await expect(amount).toHaveValue('2');
  await expect(page.locator('.line-party input').first()).toHaveValue('B305');
  await page.locator('#confirm').click();
  const dialog = page.locator('#party-dialog');
  await expect(dialog).toBeVisible();
  await page.clock.fastForward(102_000);
  await dialog.getByRole('button', { name: '继续登记' }).click();
  await expect(dialog.locator('#idle-warning')).toBeHidden();
  await page.clock.fastForward(21_000);
  await expect(dialog).toContainText('B305');
  await page.locator('#party-back').click();
  await expect(amount).toHaveValue('2');
  expect((await (await page.request.get(`${baseUrl}/api/bootstrap`)).json()).transactionTotal).toBe(afterIdle.transactionTotal);
});

test('断外网刷卡后用摄像头连续扫旧标签，确认前不写库存', { tag: '@flow-camera' }, async ({ page }, testInfo) => {
  if (testInfo.project.name === 'desktop') await page.setViewportSize({ width: 1366, height: 768 });
  const { width, height } = page.viewportSize();
  const owner = await page.request.post(`${baseUrl}/api/login`, { data: { username: 'admin', password: 'admin123' } });
  expect(owner.ok()).toBeTruthy();
  const trackedResult = await page.request.post(`${baseUrl}/api/materials`, {
    data: { name: '摄像头测试耗材', category: '验收', unit: '盒', trackingMode: 'tracked' },
  });
  expect(trackedResult.ok()).toBeTruthy();
  const { material: tracked } = await trackedResult.json();
  const { statuses } = await (await page.request.get(`${baseUrl}/api/inventory-units?materialId=${tracked.id}`)).json();
  const unitResult = await page.request.post(`${baseUrl}/api/inventory-units`, {
    data: { materialId: tracked.id, unitType: 'lot', label: '摄像头测试批次', capacity: 3, counterparty: '验收用合成入库',
      balances: [{ statusId: statuses.find((status) => status.usable).id, accessScope: 'shared', quantity: 3 }] },
  });
  expect(unitResult.ok()).toBeTruthy();
  const { unit } = await unitResult.json();
  const before = await (await page.request.get(`${baseUrl}/api/bootstrap`)).json();
  const cameraMember = await page.request.post(`${baseUrl}/api/users`, {
    data: { name: '摄像头验收成员', username: 'camera-fixture', password: 'test-camera-fixture', role: 'member', groupId: before.groups[0].id },
  });
  expect(cameraMember.ok()).toBeTruthy();
  const { user: member } = await cameraMember.json();
  const memberCard = '00007136';
  const material = before.materials.find((item) => item.trackingMode === 'quantity' && item.quantity >= 2);
  expect(material).toBeTruthy();
  await page.context().route('**/*', (route) => new URL(route.request().url()).origin === baseUrl ? route.continue() : route.abort());
  const { show, lastTrack, setSize } = await installTestCamera(page);
  await page.goto(`${baseUrl}/warehouse/?setup=1`);
  await selectWarehouseMember(page, member.username);
  const deviceWrites = [];
  const trackWrite = request => {
    if (request.method() === 'POST') deviceWrites.push(new URL(request.url()).pathname);
  };
  page.on('request', trackWrite);
  await page.locator('#test-devices').click();
  await page.keyboard.type(memberCard);
  await page.keyboard.press('Enter');
  await expect(page.locator('#device-status')).toContainText('8 个字符和回车');
  await expect(page.locator('#device-dialog')).not.toContainText(memberCard);
  await page.locator('#test-camera').click();
  await expect(page.locator('#camera-preview')).toBeVisible();
  const mirror = page.locator('#camera-mirror');
  if (page.viewportSize().width <= 760) {
    await expect(mirror).toBeHidden();
  } else {
    await expect(mirror).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#camera-video')).toHaveCSS('transform', 'matrix(-1, 0, 0, 1, 0, 0)');
    await mirror.click();
    await expect(mirror).toHaveAttribute('aria-pressed', 'false');
  }
  await expect(page.locator('#camera-video')).toHaveCSS('transform', 'none');
  await show(`https://old.example.test/?material=${material.id}`);
  await expect(page.locator('#camera-status')).toContainText('已成功读取二维码');
  await page.locator('#device-done').click();
  await expect.poll(lastTrack).toBe('ended');
  await expect(page.locator('#card')).toHaveValue('');
  expect(deviceWrites).toEqual([]);
  page.off('request', trackWrite);
  await page.getByLabel('读取卡号').fill(memberCard);
  await page.getByRole('button', { name: '保存绑定' }).click();
  await expect(page.locator('#card-status')).toContainText('已绑定一张卡');
  await page.goto(`${baseUrl}/warehouse/`);
  const start = page.getByRole('button', { name: '用摄像头扫码' });
  const stop = page.getByRole('button', { name: '关闭摄像头' });
  const review = page.getByRole('button', { name: '核对清单' });
  const cameraStatus = page.locator('#camera-status');
  const badge = page.getByLabel('个人码或卡号');
  const rows = page.locator('#cart li');
  const preview = page.locator('#camera-preview');
  const checkFraming = async (ratio, minSide) => {
    await expect(preview).toBeInViewport({ ratio: 0.99 });
    const box = await preview.boundingBox();
    const guide = await preview.locator('.camera-frame').boundingBox();
    expect(box.width / box.height).toBeCloseTo(ratio, 2);
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(minSide);
    expect(guide.width).toBeCloseTo(guide.height, 0);
    expect(guide.width).toBeGreaterThan(minSide * 0.7);
    expect(guide.width).toBeLessThan(Math.min(box.width, box.height));
    expect(guide.x + guide.width / 2).toBeCloseTo(box.x + box.width / 2, 0);
    expect(guide.y + guide.height / 2).toBeCloseTo(box.y + box.height / 2, 0);
  };
  const authenticate = async () => {
    await badge.fill(memberCard);
    await badge.press('Enter');
    await expect(page.locator('#member-name')).toHaveText(member.name);
    await expect(page.locator('#member-group')).not.toBeEmpty();
  };

  await expect(start).toBeHidden();
  await expect.poll(lastTrack).toBeUndefined();
  const badgeResult = await page.request.post(`${baseUrl}/api/warehouse/badge`, { data: { userId: member.id, action: 'view' } });
  const { code } = await badgeResult.json();
  expect(code).toMatch(/^OLS1[A-F0-9]{32}$/);
  const landscape = testInfo.project.name === 'desktop';
  await setSize(landscape ? 960 : 480, landscape ? 540 : 640);
  await page.getByRole('button', { name: '用摄像头扫个人码' }).click();
  await expect(preview).toBeVisible();
  await checkFraming(landscape ? 16 / 9 : 3 / 4, 240);
  if (process.env.WAREHOUSE_QA_SCREENSHOTS) {
    await page.screenshot({ path: testInfo.outputPath(`warehouse-badge-camera-${width}x${height}.png`) });
  }
  await show(`https://former.example.test/?material=${material.id}`);
  await expect(cameraStatus).toContainText('请先扫个人码');
  await show(code);
  await expect(page.locator('#member-name')).toHaveText(member.name);
  await expect.poll(lastTrack).toBe('ended');
  await page.getByRole('button', { name: '结束 / 换人' }).click();
  await setSize(480, 480);
  await authenticate();
  await start.click();
  await expect(preview).toBeVisible();
  await expect(review).toBeHidden();
  // This exact old label was missed by the default ZXing finder at its upright
  // orientation. It must still decode and reach the local catalog's 404 path.
  const difficultLabel = 'https://former.example.test/?material=031984fc-1eb6-408f-8dc6-2df01becc72d';
  await show(difficultLabel);
  await expect(cameraStatus).toContainText('本机找不到此标签');
  await expect(rows).toHaveCount(0);
  const scaleSensitiveLabel = 'https://another.example.test/?material=f8f3dfb4-40ff-48ee-b86d-d3bc473f6ac4';
  const resolvedScaledLabel = page.waitForResponse((response) => new URL(response.url()).searchParams.get('code') === scaleSensitiveLabel);
  await show(scaleSensitiveLabel);
  expect((await resolvedScaledLabel).status()).toBe(404);
  // All four axis-aligned orientations miss this unit at full and half size.
  const obliqueLabel = 'https://former.example.test/?unit=baf4209f-dc6d-4a62-9b5c-aa7a990baefb';
  const resolvedUnit = page.waitForResponse((response) => new URL(response.url()).searchParams.get('code') === obliqueLabel,
    { timeout: 10000 });
  await show(obliqueLabel);
  expect((await resolvedUnit).status()).toBe(404);
  await expect(rows).toHaveCount(0);
  await show(`https://former.example.test/?material=${material.id}`);
  await expect(rows).toHaveCount(1);
  await expect(cameraStatus).toContainText(`已添加 ${material.name}`);
  await expect(review).toBeVisible();
  await show(`https://former.example.test/?unit=${unit.id}`);
  await expect(rows).toHaveCount(2);
  await expect(rows.last()).toContainText('摄像头测试批次');
  await show(`https://another.example.test/?material=${material.id}`);
  await expect(cameraStatus).toContainText('已在清单里');
  await expect(page.getByLabel(`${material.name}数量`)).toHaveValue('1');
  await expect(stop).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  await checkFraming(1, 240);
  await expect(review).toBeInViewport({ ratio: 0.99 });
  if (width >= 900) {
    await expect(page.getByRole('button', { name: '确认出库' })).toBeInViewport({ ratio: 0.99 });
  }
  if (process.env.WAREHOUSE_QA_SCREENSHOTS) {
    const shot = testInfo.outputPath(`warehouse-camera-${width}x${height}.png`);
    await page.screenshot({ path: shot, fullPage: true });
    await testInfo.attach('warehouse-camera', { path: shot, contentType: 'image/png' });
  }
  const afterScan = await (await page.request.get(`${baseUrl}/api/bootstrap`)).json();
  expect(afterScan.transactionTotal).toBe(before.transactionTotal);
  await review.press('Enter');
  await expect(preview).toBeHidden();
  await expect.poll(lastTrack).toBe('ended');
  const cartTitle = page.getByRole('heading', { name: '登记清单' });
  await expect(cartTitle).toBeFocused();
  await expect(cartTitle).toBeInViewport();
  await expect(rows).toHaveCount(2);
  const afterReview = await (await page.request.get(`${baseUrl}/api/bootstrap`)).json();
  expect(afterReview.transactionTotal).toBe(before.transactionTotal);
  await rows.last().locator('input[type=number]').fill('4');
  await expect(rows.last()).toContainText('库存不足，可用 3 盒');
  await rows.last().locator('input[type=number]').fill('1');
  const defaultParty = page.getByLabel('默认去向', { exact: true });
  await defaultParty.fill('A301');
  const unitRow = rows.last();
  await unitRow.getByRole('button', { name: /修改去向/ }).click();
  const override = unitRow.locator('.line-party input');
  await override.fill('B305');
  await unitRow.getByRole('button', { name: /恢复默认/ }).click();
  await expect(override).toBeHidden();
  await unitRow.getByRole('button', { name: /修改去向/ }).click();
  await override.fill('B305');
  await defaultParty.fill('A302');
  await expect(override).toHaveValue('B305');
  await page.locator('#confirm').click();
  const reviewParties = page.getByRole('dialog', { name: '核对 2 个去向' });
  await expect(reviewParties).toContainText('A302');
  await expect(reviewParties).toContainText('B305');
  await reviewParties.getByRole('button', { name: '返回修改' }).click();
  expect((await (await page.request.get(`${baseUrl}/api/bootstrap`)).json()).transactionTotal).toBe(before.transactionTotal);
  await page.getByRole('button', { name: '确认出库' }).click();
  await reviewParties.getByRole('button', { name: '确认出库' }).click();
  await expect(page.locator('#notice')).toHaveText('2 项出库登记已保存在这台电脑。');
  const after = await (await page.request.get(`${baseUrl}/api/bootstrap`)).json();
  expect(after.transactionTotal).toBe(before.transactionTotal + 2);
  expect(after.materials.find((item) => item.id === material.id).quantity).toBe(material.quantity - 1);
  const afterUnit = await (await page.request.get(`${baseUrl}/api/inventory-units?unitId=${unit.id}`)).json();
  expect(afterUnit.units[0].quantity).toBe(2);
  expect(after.transactions.slice(0, 2).map((record) => record.userId)).toEqual([member.id, member.id]);
  expect(after.transactions.slice(0, 2).map(record => record.counterparty).sort()).toEqual(['A302', 'B305']);

  await authenticate();
  await setSize(960, 540);
  await start.click();
  await expect(preview).toBeVisible();
  await checkFraming(16 / 9, width >= 900 ? 240 : 180);
  await page.getByRole('button', { name: '结束 / 换人' }).click();
  await expect(badge).toBeVisible();
  await expect.poll(lastTrack).toBe('ended');
  await expect(rows).toHaveCount(0);

  await authenticate();
  await page.evaluate(() => { window.warehouseTestCamera.defer = true; });
  await start.click();
  await expect.poll(lastTrack).toBe('live');
  await page.getByRole('button', { name: '取消打开摄像头' }).click();
  await page.evaluate(() => window.warehouseTestCamera.grant());
  await expect.poll(lastTrack).toBe('ended');
  await expect(preview).toBeHidden();
  await expect(start).toBeVisible();

  await page.evaluate(() => { window.warehouseTestCamera.defer = false; });
  await start.click();
  await expect(preview).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Reflect.deleteProperty(document, 'hidden');
  });
  await expect(preview).toBeHidden();
  await expect.poll(lastTrack).toBe('ended');

  await page.clock.install();
  await page.getByRole('button', { name: '结束 / 换人' }).click();
  await authenticate();
  await start.click();
  await expect(preview).toBeVisible();
  await page.clock.fastForward(125_000);
  await expect(badge).toBeVisible();
  await expect.poll(lastTrack).toBe('ended');
  await expect(rows).toHaveCount(0);
});

test('服务器新增成员断网刷卡扫码，恢复后丢回执仍只入账一次', { tag: '@flow-receipt' }, async ({ page, request }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', '仓库登记机的服务器联验只运行桌面视口');
  test.setTimeout(60_000);
  const center = await startApp({ WAREHOUSE_TERMINAL: '0' });
  let terminal;
  let offline = false;
  const receipts = [];
  const relay = createServer(async (incoming, outgoing) => {
    if (offline) return outgoing.destroy();
    const target = new URL(center.url + incoming.url);
    const upload = incoming.method === 'POST' && target.pathname === '/api/warehouse-sync/receive';
    const login = incoming.method === 'POST' && target.pathname === '/api/warehouse-sync/member-login';
    if (!upload && !login && !(incoming.method === 'GET' && target.pathname === '/api/warehouse-sync/baseline')) {
      return outgoing.writeHead(404).end();
    }
    try {
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const response = await fetch(target, { method: incoming.method, body: upload || login ? Buffer.concat(chunks) : undefined,
        headers: { Authorization: incoming.headers.authorization, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(5_000) });
      const body = await response.text();
      if (upload && response.ok) {
        receipts.push(JSON.parse(body));
        if (receipts.length === 1) return outgoing.destroy(); // Commit succeeded; the reply never arrived.
      }
      outgoing.writeHead(response.status, { 'Content-Type': 'application/json' }).end(body);
    } catch {
      outgoing.destroy();
    }
  });
  try {
    relay.listen(0, '127.0.0.1');
    await once(relay, 'listening');
    const relayOrigin = `http://127.0.0.1:${relay.address().port}`;
    expect((await request.post(`${center.url}/api/login`, {
      data: { username: 'admin', password: 'admin123' },
    })).ok()).toBeTruthy();
    const settings = '/api/warehouse-sync/settings';
    const codeResult = await request.post(center.url + settings, { data: { action: 'pairing-code', origin: relayOrigin } });
    expect(codeResult.ok()).toBeTruthy();
    const { code } = await codeResult.json();
    const initialPassword = 'warehouse-demo-123';
    terminal = await startApp({ NODE_ENV: 'production', OPENLABSTOCK_PORTABLE: '1', INITIAL_ADMIN_PASSWORD: initialPassword });
    expect((await page.request.post(`${terminal.url}/api/login`, {
      data: { username: 'warehouse-admin', password: initialPassword },
    })).ok()).toBeTruthy();
    const { confirmation } = await (await page.request.post(terminal.url + settings, { data: { action: 'test', code } })).json();
    const paired = await page.request.post(terminal.url + settings, { data: { action: 'pair', code, confirmation } });
    expect(paired.ok()).toBeTruthy();
    const centerStock = async () => (await request.get(`${center.url}/api/bootstrap`)).json();
    const localStock = async () => (await page.request.get(`${terminal.url}/api/bootstrap`)).json();
    const before = await centerStock();
    const group = before.groups[0];
    const material = before.materials.find((item) => item.trackingMode === 'quantity' && item.quantity >= 2);
    expect(material).toBeTruthy();
    const added = await request.post(`${center.url}/api/users`, {
      data: { name: '联网后新增成员', username: 'camera-sync-member', password: 'camera-sync-fixture', role: 'inventory', groupId: group.id,
        note: '管理试剂耗材', tagIds: [before.tags[0].id] },
    });
    expect(added.ok()).toBeTruthy();
    const { user } = await added.json();
    const status = async () => (await page.request.get(`${terminal.url}/api/warehouse/sync-status`)).json();
    await expect.poll(async () => {
      const response = await page.request.get(`${terminal.url}/api/warehouse/members`);
      return (await response.json()).members.some(({ id }) => id === user.id);
    }, { timeout: 15_000 }).toBe(true);

    await page.context().route('**/*', (route) => new URL(route.request().url()).origin === terminal.url ? route.continue() : route.abort());
    const { show } = await installTestCamera(page);
    await page.goto(`${terminal.url}/?view=members`);
    await expect(page.locator('[data-members-page-title]')).toHaveText('成员目录');
    await expect(page.locator('[data-add-member]')).toBeHidden();
    await expect(page.locator('[data-member-action]')).toHaveCount(0);
    const synced = page.locator('[data-directory-row]').filter({ hasText: user.name });
    await expect(synced).toContainText('库存管理员');
    await expect(synced).toContainText('管理试剂耗材');
    await expect(synced).toContainText(before.tags[0].name);
    await expect(synced).toContainText(group.name);
    await expect(synced.getByRole('link', { name: `管理${user.name}的卡片` })).toHaveAttribute('href', `/warehouse/?setup=1&member=${user.id}`);
    await expect(page.locator('[data-directory-description]')).toContainText('上次同步的实验室资料');
    await expect(page.locator('#member-search')).toHaveAttribute('placeholder', '搜索姓名、职责或分组');
    await expect(page.locator('.toolbar-select').filter({ has: page.locator('[data-member-tag-filter]') })).toBeVisible();
    const manager = await page.context().browser().newPage();
    try {
      const loginAs = async (username, password) => {
        const result = await manager.request.post(terminal.url + '/api/login', { data: { username, password } });
        expect(result.ok(), await result.text()).toBeTruthy();
        await manager.goto(terminal.url + '/?view=members');
      };
      await loginAs('admin', 'admin123');
      await expect(manager.locator('[data-add-member]')).toBeVisible();
      const count = await manager.locator('[data-directory-row]').count();
      await expect(manager.locator('[data-member-filter-count]')).toHaveText(`${count} / ${count} 位`);
      await manager.screenshot({ path: testInfo.outputPath('paired-management.png') });
      await manager.locator('[data-add-member]').click();
      await manager.locator('#member-name').fill('新同事');
      await manager.locator('#member-username').fill('paired-colleague');
      await manager.locator('#member-password').fill('colleague-123');
      await manager.locator('#member-password-confirm').fill('colleague-123');
      await manager.locator('#member-note').fill('仪器管理');
      await manager.locator('[data-member-form] button[type="submit"]').click();
      await expect(manager.locator('[data-directory-row]').filter({ hasText: '新同事' })).toContainText('仪器管理');
      expect((await centerStock()).members.some(row => row.username === 'paired-colleague')).toBe(true);
      await manager.request.post(terminal.url + '/api/logout', { data: {} });
      await loginAs(user.username, 'camera-sync-fixture');
      await expect(manager.locator('[data-add-member]')).toBeVisible();
      await expect(manager.getByRole('button', { name: '管理成员 新同事' })).toBeVisible();
      const allowed = await manager.request.post(terminal.url + '/api/warehouse/member-management',
        { data: { method: 'GET', path: '/api/users' } });
      expect(allowed.status()).toBe(200);
      expect((await allowed.json()).members.find(row => row.isOwner)).not.toHaveProperty('username');
      offline = true;
      await manager.reload();
      await expect(manager.locator('[data-directory-body]')).toBeVisible();
      await expect(manager.locator('[data-member-action]')).toHaveCount(0);
      await expect(manager.locator('[data-directory-body]')).toContainText('管理试剂耗材');
      await expect(manager.locator('[data-directory-body]')).toContainText('系统管理员');
    } finally {
      offline = false;
      await manager.close();
    }
    await page.screenshot({ path: testInfo.outputPath('paired-directory.png') });
    await page.goto(`${terminal.url}/warehouse/?mine=1`);
    await expect(page.locator('#lab-code-help')).toBeVisible();
    await expect(page.locator('#handoff-area')).toBeHidden();
    await expect(page.locator('#view-badge')).toBeHidden();
    await page.goto(`${terminal.url}/warehouse/`);
    await expect(page.getByRole('button', { name: '退出管理员账号' })).toBeVisible();
    await expect(page.getByRole('link', { name: '管理卡片' })).toBeVisible();
    await expect(page.locator('#sync-review-link')).toBeVisible();
    await expect(page.locator('#identify-title')).toHaveText('请扫个人码或刷卡');
    await expect(page.locator('#identify')).not.toContainText('实验室网页');
    if (process.env.WAREHOUSE_QA_SCREENSHOTS) {
      await page.screenshot({ path: testInfo.outputPath('paired-sign-out.png') });
    }
    await page.locator('#badge').fill('OLS1' + 'A'.repeat(32));
    await page.locator('#badge').press('Enter');
    await expect(page.locator('#notice')).toContainText('这张旧码已停用');
    await page.locator('#manual-login summary').click();
    await page.locator('#login-form [name=username]').fill(user.username);
    await page.locator('#login-form [name=password]').fill('camera-sync-fixture');
    await page.getByRole('button', { name: '开始登记' }).click();
    await expect(page.locator('#member-name')).toHaveText(user.name);
    await page.locator('#end-session').click();
    await expect(page.locator('#manual-login')).toBeVisible();
    await page.goto(`${terminal.url}/warehouse/?setup=1`);
    await selectWarehouseMember(page, user.username);
    await expect(page.locator('#setup-title')).toHaveText('管理卡片');
    await expect(page.locator('#card-help')).toContainText('读卡器需能输入卡号');
    await expect(page.locator('.credentials-heading').getByRole('link', { name: '返回工作台' })).toBeVisible();
    await expect(page.locator('#handoff-area')).toContainText('共用电脑交接');
    if (process.env.WAREHOUSE_QA_SCREENSHOTS) {
      await page.screenshot({ path: testInfo.outputPath('card-settings.png'), fullPage: true });
    }
    await expect(page.locator('#code-section')).toBeHidden();
    const card = '00007326';
    await page.getByLabel('读取卡号').fill(card);
    await page.getByRole('button', { name: '保存绑定' }).click();
    await expect(page.locator('#card-status')).toContainText('已绑定一张卡');
    offline = true;
    await expect.poll(status, { timeout: 15_000 }).toMatchObject({ connection: 'unreachable', pending: 0 });

    await page.goto(`${terminal.url}/warehouse/`);
    const manual = page.getByText('用个人账号登记', { exact: true });
    await manual.click();
    await expect(page.getByLabel('个人账号', { exact: true })).toBeVisible();
    await expect(page.getByLabel('密码', { exact: true })).toBeVisible();
    await expect(page.locator('#local-login-help')).toContainText('当前离线');
    await expect(page.locator('#manual-login')).not.toContainText('登记机密码');
    await manual.click();
    const badge = page.getByLabel('个人码或卡号');
    await badge.fill(card);
    await badge.press('Enter');
    await expect(page.locator('#member-name')).toHaveText(user.name);
    await expect(page.locator('#member-group')).toHaveText(group.name);
    await page.getByRole('button', { name: '用摄像头扫码' }).click();
    await expect(page.locator('#camera-preview')).toBeVisible();
    await show(`https://former.example.test/?material=${material.id}`);
    await expect(page.locator('#cart li')).toHaveCount(1);
    expect((await localStock()).transactionTotal).toBe(0);
    await page.getByRole('button', { name: '核对清单' }).click();
    await page.getByLabel('去向', { exact: true }).fill('仓库扫码同步测试');
    await page.getByRole('button', { name: '确认出库' }).click();
    await expect(page.locator('#notice')).toContainText('已在本机保存。上传进度见同步状态，请勿重复登记');
    await expect.poll(status).toMatchObject({ pending: 1, applied: 0 });
    expect((await centerStock()).transactionTotal).toBe(before.transactionTotal);

    offline = false;
    await expect.poll(status, { timeout: 20_000 }).toMatchObject({ pending: 0, applied: 1, conflict: 0 });
    expect(receipts).toHaveLength(2);
    expect(receipts[0]).toMatchObject({ state: 'applied' });
    expect(receipts[1]).toEqual(receipts[0]);
    const after = await centerStock();
    expect(after.transactionTotal).toBe(before.transactionTotal + 1);
    expect(after.materials.find(({ id }) => id === material.id).quantity).toBe(material.quantity - 1);
    expect(after.transactions[0]).toMatchObject({ userId: user.id, groupId: group.id, groupName: group.name });
    expect((await localStock()).transactionTotal).toBe(1);
  } finally {
    const relayClosed = relay.listening ? new Promise((resolve) => relay.close(resolve)) : undefined;
    relay.closeAllConnections();
    await Promise.all([relayClosed, terminal?.stop(), center.stop()]);
  }
});

test('已有卡绑定和出入库可用键盘完成，设备 Enter 不会提交库存', { tag: '@flow-keyboard' }, async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', '大字键盘模式仅验收桌面登记机');
  await page.setViewportSize({ width: 1366, height: 768 });
  const owner = await page.request.post(`${baseUrl}/api/login`, { data: { username: 'admin', password: 'admin123' } });
  expect(owner.ok()).toBeTruthy();
  const before = await (await page.request.get(`${baseUrl}/api/bootstrap`)).json();
  const directory = await (await page.request.get(`${baseUrl}/api/warehouse/members`)).json();
  const member = directory.members.find((entry) => entry.username === 'student');
  const memberCard = '00007125';
  const material = before.materials.find((entry) => entry.trackingMode === 'quantity' && entry.quantity > 2);
  await page.context().route('**/*', (route) => new URL(route.request().url()).origin === baseUrl ? route.continue() : route.abort());
  await page.goto(`${baseUrl}/warehouse/?setup=1`);
  await selectWarehouseMember(page, member.username);
  const cardField = page.getByLabel('读取卡号');
  const cardWrites = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/warehouse/card') cardWrites.push(request.method());
  });
  await expect(page.locator('#member-selection')).toBeFocused();
  await page.keyboard.type('0000AB:12');
  await page.keyboard.press('Enter');
  await expect(cardField).toHaveValue('0000AB:12');
  await page.locator('#card-section h3').click();
  await expect(cardField).not.toBeFocused();
  await page.keyboard.type(memberCard);
  await page.keyboard.press('Enter');
  await expect(cardField).toHaveValue(memberCard);
  await expect(page.locator('#card-preview')).toContainText(member.username);
  expect(cardWrites).toEqual([]);
  await expect(page.locator('#card-status')).toHaveText('尚未绑定卡片。');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '保存绑定' })).toBeFocused();
  await page.keyboard.press('Space');
  await expect(page.locator('#card-status')).toContainText('已绑定一张卡');
  expect(cardWrites).toEqual(['POST']);
  await expect(page.locator('#card-preview')).toBeHidden();
  await expect(cardField).toHaveValue('');
  await cardField.fill('00008236');
  await page.locator('#bind-card').click();
  await page.locator('#confirm-credential').focus();
  await page.keyboard.type('00001234');
  await page.keyboard.press('Enter');
  await expect(page.locator('#credential-dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  expect(cardWrites).toEqual(['POST']);
  await page.goto(`${baseUrl}/warehouse/`);
  const badge = page.getByLabel('个人码或卡号', { exact: true });
  const scanner = page.getByLabel('扫码或查找物品');
  await expect(badge).toBeFocused();
  await page.locator('#identify-title').click();
  await expect(badge).not.toBeFocused();
  await page.keyboard.type(memberCard);
  await expect(badge).toHaveValue(memberCard);
  await page.keyboard.press('Enter');
  await expect(page.locator('#member-name')).toHaveText(member.name);
  await expect(page.locator('#member-group')).not.toHaveText('');
  await scanner.press('F2');
  await expect(page.getByRole('radio', { name: '出库' })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('radio', { name: '入库' })).toBeChecked();
  await page.keyboard.press('Tab');
  await expect(scanner).toBeFocused();
  const query = '仓库键盘回归';
  const extraMaterials = [];
  for (const name of [query, ...Array.from({ length: 30 }, (_, index) => `${query}${index + 1}`)]) {
    const created = await page.request.post(`${baseUrl}/api/materials`, { data: { name, category: '验收', unit: '盒' } });
    expect(created.ok()).toBeTruthy();
    extraMaterials.push((await created.json()).material);
  }
  await page.keyboard.insertText(query);
  await page.keyboard.press('Enter');
  const results = page.locator('#search-results button');
  await expect(results.first()).toBeFocused();
  await expect(results).toHaveCount(30);
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(results).toHaveCount(1);
  await expect(results.first()).toContainText(query + '30');
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  await expect(results).toHaveCount(30);
  await expect(results.first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(results.nth(1)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(results).toHaveCount(0);
  await expect(scanner).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(results.first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowUp');
  await expect(results.first()).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#cart li')).toHaveCount(1);
  await expect(scanner).toBeFocused();
  await page.keyboard.press('F2');
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByRole('dialog', { name: '切换登记类型？' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('radio', { name: '入库' })).toBeChecked();
  await expect(page.getByRole('radio', { name: '入库' })).toBeFocused();
  await expect(page.locator('#cart li')).toHaveCount(1);
  await page.keyboard.press('Tab');
  const quantity = page.locator('#cart input[type=number]');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '用摄像头扫码' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(quantity).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(quantity).toHaveValue('2');
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('来源', { exact: true })).toBeFocused();
  await page.keyboard.insertText('手工退库');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: '确认入库' })).toBeFocused();
  await expect(page.getByRole('button', { name: '确认入库' })).toBeInViewport();
  await page.keyboard.type(memberCard);
  await page.keyboard.press('Enter');
  expect((await (await page.request.get(`${baseUrl}/api/bootstrap`)).json()).transactionTotal).toBe(before.transactionTotal);
  if (process.env.WAREHOUSE_QA_SCREENSHOTS) {
    const image = testInfo.outputPath('warehouse-keyboard.png');
    await page.screenshot({ path: image, fullPage: true });
    await testInfo.attach('warehouse-keyboard', { path: image, contentType: 'image/png' });
  }
  await page.keyboard.press('Space');
  await expect(page.locator('#notice')).toHaveText('1 项入库登记已保存在这台电脑。');

  await badge.focus();
  await page.keyboard.type(memberCard);
  await page.keyboard.press('Enter');
  await expect(page.locator('#member-name')).toHaveText(member.name);
  await page.locator('#cart-title').click();
  await page.keyboard.type(`https://former.example.test/?material=${material.id}`);
  await page.keyboard.press('Enter');
  await expect(page.getByLabel(`${material.name}数量`)).toHaveValue('1');
  const destination = page.getByLabel('去向', { exact: true });
  for (const field of [quantity, destination, page.locator('#note')]) {
    const original = field === quantity ? '1' : 'A302';
    await field.fill(original);
    await field.press('End');
    await page.keyboard.type(memberCard);
    await page.keyboard.press('Enter');
    await expect(field).toHaveValue(original);
    await expect(field).toBeFocused();
  }
  await destination.fill('');
  await destination.focus();
  await page.keyboard.insertText('仓库试点');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: '确认出库' })).toBeFocused();
  await page.keyboard.press('Space');
  await expect(page.locator('#notice')).toHaveText('1 项出库登记已保存在这台电脑。');
  const after = await (await page.request.get(`${baseUrl}/api/bootstrap`)).json();
  expect(after.transactionTotal).toBe(before.transactionTotal + 2);

  await badge.focus();
  await page.keyboard.type(memberCard);
  await page.keyboard.press('Enter');
  await expect(page.locator('#member-name')).toHaveText(member.name);
  await scanner.press('F2');
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('radio', { name: '入库' })).toBeChecked();
  await page.keyboard.press('Tab');
  const longCart = extraMaterials.slice(0, 10);
  let release;
  const paused = new Promise(resolve => { release = resolve; });
  await page.route('**/api/warehouse/items?*', async route => {
    await paused;
    await route.continue();
  }, { times: 1 });
  for (const id of [longCart[0].id, '17c8971b-caf2-4d27-a0a8-d9843e91477d', longCart[1].id]) {
    await page.keyboard.type(`https://former.example.test/?material=${id}`);
    await page.keyboard.press('Enter');
  }
  await expect(page.locator('#confirm')).toBeDisabled();
  release();
  await expect(page.locator('#cart li')).toHaveCount(2);
  await expect(page.locator('#notice')).toContainText('1 个标签未添加');
  await expect(scanner).toHaveValue('');
  expect(await page.locator('#cart li').evaluateAll(rows => rows.map(row => row.dataset.itemId))).toEqual(longCart.slice(0, 2).map(item => item.id));
  for (const [index, item] of longCart.entries()) {
    if (index < 2) continue;
    await scanner.fill(`https://former.example.test/?material=${item.id}`);
    await scanner.press('Enter');
    await expect(page.locator('#cart li')).toHaveCount(index + 1);
  }
  const scroll = await page.locator('.cart-scroll').evaluate((cart) => ({ total: cart.scrollHeight, visible: cart.clientHeight }));
  expect(scroll.total).toBeGreaterThan(scroll.visible);
  await expect(page.getByRole('button', { name: '确认入库' })).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(768);
  await scanner.press('F2');
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('button', { name: '结束 / 换人' })).toBeFocused();
  await page.keyboard.press('Space');
  await expect(page.getByRole('dialog', { name: '放弃本次登记？' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#cart li')).toHaveCount(longCart.length);
  await page.keyboard.press('Space');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '放弃并换人' })).toBeFocused();
  await page.keyboard.press('Space');
  await expect(badge).toBeVisible();
  await expect(badge).toBeFocused();
  await expect(page.locator('#cart li')).toHaveCount(0);

  // Test password sign-in and manual checkout without a card or scanner.
  const help = page.locator('#warehouse-recovery summary');
  await help.click();
  await expect(page.locator('#warehouse-recovery p').last()).toContainText('通知区的 OpenLabStock 图标，选择「重置本机管理员密码」');
  await help.click();
  await badge.focus();
  await expect(page.getByRole('button', { name: '识别成员' })).toBeHidden();
  await badge.fill('1234');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '识别成员' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '用摄像头扫个人码' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('#manual-login summary')).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('账号', { exact: true })).toBeFocused();
  await page.keyboard.type('student');
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('密码', { exact: true })).toBeFocused();
  await page.keyboard.type('demo123');
  await page.keyboard.press('Enter');
  await expect(page.locator('#member-name')).toHaveText(member.name);
  await expect(scanner).toBeFocused();
  await page.keyboard.insertText(query);
  await page.keyboard.press('Enter');
  await expect(results.first()).toBeFocused();
  await page.keyboard.press('Enter');
  const manualQuantity = page.getByLabel(`${query}数量`);
  await expect(manualQuantity).toHaveValue('1');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '用摄像头扫码' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(manualQuantity).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(destination).toBeFocused();
  await page.keyboard.insertText('纯键盘领用');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: '确认出库' })).toBeFocused();
  await page.keyboard.press('Space');
  await expect(page.locator('#notice')).toHaveText('1 项出库登记已保存在这台电脑。');
  const manual = await (await page.request.get(`${baseUrl}/api/bootstrap`)).json();
  expect(manual.transactionTotal).toBe(after.transactionTotal + 1);
  expect(manual.materials.find(({ id }) => id === extraMaterials[0].id)).toMatchObject({ quantity: 1 });
  expect(manual.transactions.find(({ counterparty }) => counterparty === '纯键盘领用')).toMatchObject({
    type: 'out', userId: member.id, materialId: extraMaterials[0].id, quantity: 1,
  });

  // No shared source is required if each line already has one.
  await page.locator('#identify-title').click();
  await page.keyboard.type(memberCard);
  await page.keyboard.press('Enter');
  await expect(scanner).toBeFocused();
  await page.getByRole('radio', { name: '入库' }).check();
  for (const item of extraMaterials.slice(0, 2)) {
    await scanner.fill(`https://former.example.test/?material=${item.id}`);
    await scanner.press('Enter');
    await expect(page.getByLabel(`${item.name}数量`, { exact: true })).toBeVisible();
  }
  for (const [index, source] of ['甲供应商', '乙供应商'].entries()) {
    const row = page.locator('#cart li').nth(index);
    await row.getByRole('button', { name: /修改来源/ }).click();
    await row.locator('.line-party input').fill(source);
  }
  await page.locator('#confirm').click();
  const dialog = page.getByRole('dialog', { name: '核对 2 个来源' });
  const accept = dialog.getByRole('button', { name: '确认入库' });
  await accept.press('Enter');
  await expect(dialog).toBeVisible();
  await accept.press('Space');
  await expect(page.locator('#notice')).toHaveText('2 项入库登记已保存在这台电脑。');
  const received = await (await page.request.get(`${baseUrl}/api/bootstrap`)).json();
  expect(received.transactionTotal).toBe(manual.transactionTotal + 2);
  for (const [index, source] of ['甲供应商', '乙供应商'].entries()) {
    expect(received.transactions.find(record => record.counterparty === source)).toMatchObject({
      type: 'in', materialId: extraMaterials[index].id, quantity: 1,
    });
  }
});

test('桌面端仅右侧内容区滚动，导航与退出入口保持可见', { tag: '@flow-sidebar' }, async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', '仅适用于桌面端固定侧栏布局');
  await page.goto(baseUrl);
  await page.locator('#login-username').fill('student');
  await page.locator('#login-password').fill('demo123');
  await page.locator('[data-login-form] button[type="submit"]').click();
  await expect(page.locator('body')).toHaveClass(/auth-ready/);

  const sidebar = page.locator('.sidebar');
  const content = page.locator('.content');
  const logout = sidebar.locator('[data-logout]');
  await expect(logout).toBeVisible();
  const sidebarBefore = await sidebar.boundingBox();
  const scrollResult = await content.evaluate((element) => {
    const before = element.scrollTop;
    element.scrollTop = element.scrollHeight;
    return { before, after: element.scrollTop, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight };
  });
  expect(scrollResult.scrollHeight).toBeGreaterThan(scrollResult.clientHeight);
  expect(scrollResult.after).toBeGreaterThan(scrollResult.before);
  await expect(logout).toBeVisible();
  const sidebarAfter = await sidebar.boundingBox();
  expect(sidebarAfter?.y).toBe(sidebarBefore?.y);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test('分仓流水：筛选与 CSV 均保留仓库名称及未分仓历史', { tag: '@flow-export' }, async ({ page }, testInfo) => {
  await page.request.post(baseUrl + '/api/login', { data: { username: 'admin', password: 'admin123' } });
  const before = await (await page.request.get(baseUrl + '/api/bootstrap')).json();
  await page.route('**/api/bootstrap', route => route.fulfill({ json: { ...before, warehouseSelection: true,
    warehouseNames: { a: '试剂仓', b: '备用仓' } } }));
  const records = ['a', 'b', undefined].map((warehouseId, index) => ({
    ...before.transactions[0], warehouseId, id: 'item-' + index, materialName: ['玻璃样品瓶', '手套', '旧试剂'][index],
    type: 'out', quantity: 1, unit: '盒', userName: '林老师', occurredAt: new Date().toISOString(), counterparty: '101', note: '',
  }));
  await page.route('**/api/transactions?*', route => {
    const params = new URL(route.request().url()).searchParams;
    const id = params.get('warehouseId');
    const transactions = records.filter(row => !id || (row.warehouseId ?? '~') === id);
    return route.fulfill({ json: params.get('mode') === 'export' ? { transactions, inventoryEvents: [] }
      : { items: transactions.map(record => ({ kind: 'transaction', record })), total: transactions.length, hasMore: false, nextCursor: '' } });
  });
  await page.goto(baseUrl);
  const nav = testInfo.project.name.startsWith('mobile') ? '.mobile-nav' : '.sidebar';
  await page.locator(nav + ' [data-view-target="transactions"]').click();
  const panel = page.locator('[data-view="transactions"]');
  const picker = panel.getByRole('combobox', { name: /流水仓库/ });
  const rows = panel.locator('.record-row');
  await expect(rows).toHaveCount(3);
  await expect(rows.last()).toContainText('未分仓');
  await panel.screenshot({ path: testInfo.outputPath('history.png') });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await picker.click();
  await page.getByRole('option', { name: '试剂仓' }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('试剂仓');
  const download = page.waitForEvent('download');
  await panel.locator('[data-download-records]').click();
  const csv = await readFile(await (await download).path(), 'utf8');
  expect(csv.split('\n')[0]).toContain('仓库');
  expect(csv).toContain('试剂仓');
  expect(csv).not.toContain('手套');
  expect(csv).not.toContain('旧试剂');
  await picker.click();
  await page.getByRole('option', { name: '未分仓记录' }).click();
  await expect(rows).toContainText('旧试剂');
});

test('记录页自定义时间段保持紧凑并用于导出请求', { tag: ['@flow-export', '@workbench'] }, async ({ page }, testInfo) => {
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto(baseUrl);
  await page.locator('#login-username').fill('student');
  await page.locator('#login-password').fill('demo123');
  await page.locator('[data-login-form] button[type="submit"]').click();
  await expect(page.locator('body')).toHaveClass(/auth-ready/);
  const transactionNavigation = testInfo.project.name.startsWith('mobile')
    ? page.locator('.mobile-nav [data-view-target="transactions"]')
    : page.locator('.sidebar [data-view-target="transactions"]');
  await transactionNavigation.click();
  await expect(page.locator('[data-view="transactions"]')).toHaveClass(/active/);

  const view = page.locator('[data-view="transactions"]');
  if (testInfo.project.name.startsWith('mobile')) {
    // The default list should start after the title/actions and two rows of filters.
    const layout = await view.evaluate(async node => {
      // Fractional translateY during the view transition distorts 44px DOMRects in Chromium.
      await Promise.all(node.getAnimations().map(animation => animation.finished));
      const box = selector => node.querySelector(selector).getBoundingClientRect();
      const heading = box('.page-heading');
      return {
        toolbarHeight: box('.records-panel').top - heading.top,
        actions: Array.from(document.querySelectorAll('.mobile-nav [data-open-scanner], .mobile-register, .records-heading-actions [data-download-records]'), button => {
          const { width, height } = button.getBoundingClientRect();
          return Math.min(width, height);
        }),
        scopeTop: box('.record-scope').top,
        searchTop: box('#record-search').top,
      };
    });
    expect(layout.toolbarHeight).toBeLessThan(180);
    expect(layout.actions).toHaveLength(3);
    expect(Math.min(...layout.actions)).toBeGreaterThanOrEqual(44);
    expect(layout.searchTop).toBeCloseTo(layout.scopeTop, 1);
    await expect(view.locator('[data-record-scope=mine]')).toHaveAttribute('aria-pressed', 'true');
    await view.locator('[data-record-scope=all]').click();
  }
  await view.getByRole('combobox', { name: /记录时间/ }).click();
  await view.getByRole('option', { name: '自定义时间段' }).click();
  const customRange = page.locator('[data-record-custom-range]');
  await expect(customRange).toBeVisible();
  const from = page.locator('[data-record-range-from]');
  const to = page.locator('[data-record-range-to]');
  await expect(from).not.toHaveValue('');
  await expect(to).not.toHaveValue('');

  const exportRequest = page.waitForRequest((request) => request.url().includes('/api/transactions?') && request.url().includes('mode=export'));
  await page.locator('[data-download-records]').click();
  const requestUrl = new URL((await exportRequest).url());
  expect(requestUrl.searchParams.get('from')).toBeTruthy();
  expect(requestUrl.searchParams.get('to')).toBeTruthy();
  expect(requestUrl.searchParams.get('scope')).toBe('all');

  await view.getByRole('button', { name: '我的记录' }).click();
  await view.getByRole('combobox', { name: /记录类型/ }).click();
  await view.getByRole('option', { name: '领出库存' }).click();
  const filtered = page.waitForRequest(request => {
    const { pathname, searchParams } = new URL(request.url());
    return pathname === '/api/transactions' && searchParams.get('mode') === 'page' && searchParams.get('q') === '手套';
  });
  await view.getByLabel('搜索记录').fill('手套');
  const filters = new URL((await filtered).url()).searchParams;
  expect(filters.get('type')).toBe('out');
  expect(filters.get('scope')).toBe('mine');
  expect(filters.get('from')).toBe(requestUrl.searchParams.get('from'));
  expect(filters.get('to')).toBe(requestUrl.searchParams.get('to'));

  const hasHorizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(hasHorizontalOverflow, `${testInfo.project.name} 的自定义时间段不应产生页面级横向滚动`).toBe(false);
  expect(pageErrors, `页面运行错误：${pageErrors.join('; ')}`).toEqual([]);
});

test('记录列表的耗材标识在桌面、平板和手机端保持统一策略', { tag: '@flow-labels' }, async ({ page }, testInfo) => {
  await page.goto(baseUrl);
  await page.locator('#login-username').fill('student');
  await page.locator('#login-password').fill('demo123');
  await page.locator('[data-login-form] button[type="submit"]').click();
  await expect(page.locator('body')).toHaveClass(/auth-ready/);
  const transactionNavigation = testInfo.project.name.startsWith('mobile')
    ? page.locator('.mobile-nav [data-view-target="transactions"]')
    : page.locator('.sidebar [data-view-target="transactions"]');
  await transactionNavigation.click();
  await expect(page.locator('[data-view="transactions"]')).toHaveClass(/active/);
  await expect.poll(async () => page.locator('[data-records-body] .record-row').count()).toBeGreaterThan(0);

  const rowCount = await page.locator('[data-records-body] .record-row').count();
  const materialIconCount = await page.locator('[data-records-body] .record-material-icon:visible').count();
  if (testInfo.project.name.startsWith('mobile')) {
    expect(materialIconCount).toBe(0);
  } else {
    expect(materialIconCount).toBe(rowCount);
  }
});

test('普通耗材微小盘差显示原因并保留精确差额', { tag: '@flow-stocktake' }, async ({ page }, testInfo) => {
  const app = await startApp();
  try {
    await page.goto(app.url);
    await page.locator('#login-username').fill('admin');
    await page.locator('#login-password').fill('admin123');
    await page.locator('[data-login-form] button[type="submit"]').click();
    await expect(page.locator('body')).toHaveClass(/auth-ready/);
    const nav = testInfo.project.name.startsWith('mobile') ? '.mobile-nav' : '.sidebar';
    await page.locator(nav + ' [data-view-target="inventory"]').click();
    await page.locator('[data-inventory-more]').click();
    await page.locator('[data-inventory-action="stocktake"]').click();
    await page.locator('[data-stocktake-create-open]').click();
    const created = page.waitForResponse((res) => res.url().endsWith('/api/stocktakes') && res.request().method() === 'POST');
    await page.locator('[data-stocktake-create-form] button[type="submit"]').click();
    const { stocktake } = await (await created).json();
    const item = stocktake.items.find((row) => row.scopeType === 'material' && Number.isInteger(row.expectedQuantity));
    const button = page.locator('[data-stocktake-count-item="' + item.id + '"]');
    await button.click();
    const field = page.locator('#stocktake-counted-quantity');
    const reason = page.locator('#stocktake-difference-reason');
    await field.fill(String(item.expectedQuantity));
    await expect(reason).toBeHidden();
    await field.fill(item.expectedQuantity + '.0000000001');
    await expect(reason).toBeVisible();
    await expect(reason).toHaveJSProperty('required', true);
    await reason.fill('实盘复核');
    await page.locator('[data-stocktake-count-form] button[type="submit"]').click();
    await expect(page.locator('.stocktake-item-row').filter({ has: button }).locator('.variance strong')).toHaveText('+0.0000000001');
  } finally {
    await app.stop();
  }
});

test('管理员可为每种耗材独立设置临期提醒天数', { tag: '@flow-expiry' }, async ({ page }, testInfo) => {
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto(baseUrl);
  await page.locator('#login-username').fill('admin');
  await page.locator('#login-password').fill('admin123');
  await page.locator('[data-login-form] button[type="submit"]').click();
  await expect(page.locator('body')).toHaveClass(/auth-ready/);

  const inventoryNavigation = testInfo.project.name.startsWith('mobile')
    ? page.locator('.mobile-nav [data-view-target="inventory"]')
    : page.locator('.sidebar [data-view-target="inventory"]');
  await inventoryNavigation.click();
  await page.locator('[data-inventory-more]').click();
  await page.locator('[data-inventory-action="add"]').click();

  const modal = page.locator('[data-modal="material-action"]');
  await expect(modal).toHaveClass(/open/);
  const expiryWarningDays = page.locator('#edit-material-expiry-warning-days');
  await expect(expiryWarningDays).toBeVisible();
  await expect(expiryWarningDays).toHaveValue('30');
  expect(await modal.locator('.modal').evaluate((element) => element.scrollWidth > element.clientWidth), `${testInfo.project.name} 的耗材弹窗不应横向溢出`).toBe(false);

  const materialName = `临期提醒界面回归-${testInfo.project.name}`;
  await page.locator('#edit-material-name').fill(materialName);
  await page.locator('#edit-material-category').fill('界面回归');
  await page.locator('#edit-material-unit').fill('瓶');
  await expiryWarningDays.fill('7');
  await page.locator('[data-material-action-form] button[type="submit"]').click();
  await expect(modal).not.toHaveClass(/open/);
  await expect.poll(async () => {
    const bootstrap = await readBootstrap(page);
    return bootstrap.materials.find((material) => material.name === materialName)?.expiryWarningDays;
  }).toBe(7);

  expect(pageErrors, `页面运行错误：${pageErrors.join('; ')}`).toEqual([]);
  const hasHorizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(hasHorizontalOverflow, `${testInfo.project.name} 不应出现页面级横向滚动`).toBe(false);
});

async function openSidebar(page, testInfo) {
  if (testInfo.project.name.startsWith('mobile') && !await page.locator('.sidebar.mobile-open').count()) {
    await page.locator('[data-menu-toggle]').click();
    await expect(page.locator('.sidebar.mobile-open')).toBeVisible();
  }
}

async function openSystemSettings(page, testInfo) {
  await openSidebar(page, testInfo);
  await page.locator('[data-open-settings]').click();
  const dialog = page.locator('[data-modal="settings"]');
  await expect(dialog).toBeVisible();
  return dialog;
}

async function openWarehouseSync(page, testInfo) {
  await openSidebar(page, testInfo);
  await page.locator('[data-open-warehouse-sync]').click();
  const dialog = page.locator('[data-modal="warehouse-sync"]');
  await expect(dialog).toBeVisible();
  return dialog;
}

async function selectSettingsCategory(dialog, key) {
  const back = dialog.locator('[data-settings-back]');
  if (await back.isVisible()) await back.click();
  await dialog.locator(`[data-settings-tab="${key}"]`).click();
}

async function expectVisibleSettingsPanel(dialog, panelName) {
  if (await dialog.locator('.settings-tabs[role="tablist"]').isVisible()) {
    await expect(dialog.locator('[data-settings-tab][aria-selected="true"]')).toHaveAttribute('data-settings-tab', panelName);
  }
  const visiblePanels = await dialog.locator('[data-settings-panel]').evaluateAll((panels) => panels
    .filter((panel) => getComputedStyle(panel).display !== 'none')
    .map((panel) => panel.dataset.settingsPanel));
  expect(visiblePanels, '系统设置只应显示选中的面板').toEqual([panelName]);
}

test('系统设置在保存实验室信息和切换标签后只显示当前面板', { tag: '@flow-settings' }, async ({ page }, testInfo) => {
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto(baseUrl);
  await page.locator('#login-username').fill('admin');
  await page.locator('#login-password').fill('admin123');
  await page.locator('[data-login-form] button[type="submit"]').click();
  await expect(page.locator('body')).toHaveClass(/auth-ready/);
  const dialog = await openSystemSettings(page, testInfo);
  const categories = dialog.locator('[data-settings-tab]:visible');
  await expect(categories).toHaveCount(6);
  await expect(dialog.locator('[data-settings-tab="warehouse"]')).toHaveCount(0);
  const rows = await categories.evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect()));
  expect(rows.every((row, i) => row.x === rows[0].x && (!i || row.y >= rows[i - 1].bottom))).toBe(true);
  const lab = dialog.locator('[data-settings-tab="lab"]');
  if (testInfo.project.name.startsWith('mobile')) {
    await expect(dialog.locator('[data-settings-panel]:visible')).toHaveCount(0);
    if (process.env.WAREHOUSE_QA_SCREENSHOTS) await page.screenshot({ path: testInfo.outputPath('settings-list.png') });
    await selectSettingsCategory(dialog, 'lab');
    await dialog.locator('[data-settings-back]').click();
    await expect(lab).toBeFocused();
    await selectSettingsCategory(dialog, 'lab');
  } else {
    await expect(dialog.getByRole('tablist', { name: '设置分类' })).toHaveAttribute('aria-orientation', 'vertical');
    await lab.press('ArrowDown');
    await expectVisibleSettingsPanel(dialog, 'groups');
    await page.keyboard.press('ArrowUp');
    await expect(lab).toBeFocused();
    await page.keyboard.press('End');
    await expectVisibleSettingsPanel(dialog, 'maintenance');
    await page.keyboard.press('Home');
    await expect(lab).toBeFocused();
  }
  await expectVisibleSettingsPanel(dialog, 'lab');
  if (process.env.WAREHOUSE_QA_SCREENSHOTS) await page.screenshot({ path: testInfo.outputPath('settings-lab.png') });

  const chooseIcon = dialog.locator('label[for="settings-brand-file"]');
  const restoreIcon = dialog.locator('[data-remove-brand]');
  await expect(chooseIcon).toBeVisible();
  await expect(restoreIcon).toBeVisible();
  expect((await chooseIcon.boundingBox()).y).toBeCloseTo((await restoreIcon.boundingBox()).y, 0);
  expect(await dialog.locator('.settings-content').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await dialog.locator('#settings-lab-name').focus();
  await page.keyboard.press('Tab');
  await expect(dialog.locator('#settings-brand-file')).toBeFocused();
  await expect(chooseIcon).toHaveCSS('outline-style', 'solid');

  const defaultIcon = dialog.locator('[data-brand-preview-default]');
  const customIcon = dialog.locator('[data-brand-preview-image]');
  await expect(defaultIcon).toBeVisible();
  await expect.poll(() => defaultIcon.evaluate(image => image.naturalWidth)).toBeGreaterThan(0);
  await expect(restoreIcon).toBeDisabled();
  await dialog.locator('#settings-brand-file').setInputFiles(path.join(rootDir, 'public/icons/openlabstock-512-v2.png'));
  await expect(customIcon).toBeVisible();
  await expect.poll(() => customIcon.evaluate(image => image.naturalWidth)).toBeGreaterThan(0);
  await expect(defaultIcon).toBeHidden();
  await expect(restoreIcon).toBeEnabled();
  await restoreIcon.click();
  await expect(customIcon).toBeHidden();
  await expect(defaultIcon).toBeVisible();
  await expect(restoreIcon).toBeDisabled();

  const labName = `设置面板回归-${testInfo.project.name}`;
  await dialog.locator('#settings-lab-name').fill(labName);
  const saveButton = dialog.locator('[data-lab-settings-form] button[type="submit"]');
  const settingsUrl = `${baseUrl}/api/settings`;
  const allowSave = Promise.withResolvers();
  await page.route(settingsUrl, async (route) => {
    if (route.request().method() === 'PATCH') await allowSave.promise;
    await route.continue();
  });
  const saved = page.waitForResponse((response) => response.url() === settingsUrl && response.request().method() === 'PATCH');
  try {
    await saveButton.click();
    await expect(saveButton).toBeDisabled();
  } finally {
    allowSave.resolve();
  }
  expect((await saved).status()).toBe(200);
  await expect(saveButton).toBeEnabled();
  await expect(page.locator('[data-toast-message]')).toHaveText('实验室信息已保存');
  await expectVisibleSettingsPanel(dialog, 'lab');
  expect((await readBootstrap(page)).settings.labName).toBe(labName);

  await selectSettingsCategory(dialog, 'groups');
  const groups = dialog.locator('[data-organization-settings-tab="groups"]');
  await expect(page.locator('[data-toast]')).not.toHaveClass(/show/);
  const tags = dialog.locator('[data-organization-settings-tab="tags"]');
  await groups.press('ArrowRight');
  await expect(tags).toBeFocused();
  await expect(tags).toHaveAttribute('aria-selected', 'true');
  await expect(dialog.locator('[data-organization-settings-panel="groups"]')).toBeHidden();
  await page.keyboard.press('Home');
  await expect(groups).toBeFocused();
  await expect(dialog.locator('[data-organization-settings-panel="groups"]')).toBeVisible();
  await dialog.locator('.modal').screenshot({ path: testInfo.outputPath('settings.png'), animations: 'disabled' });
  await selectSettingsCategory(dialog, 'alerts');
  await expectVisibleSettingsPanel(dialog, 'alerts');
  await expect(dialog.locator('[data-alert-settings-form]')).toBeVisible();

  await selectSettingsCategory(dialog, 'maintenance');
  await expectVisibleSettingsPanel(dialog, 'maintenance');
  await expect(dialog.locator('[data-maintenance-version]')).not.toHaveText('尚未检查');
  await expect(dialog.locator('[data-maintenance-database]')).toHaveText('正常');
  await expect(dialog.locator('[data-maintenance-backup]')).toHaveText('尚未生成');

  await selectSettingsCategory(dialog, 'lab');
  await expectVisibleSettingsPanel(dialog, 'lab');
  expect(pageErrors, `页面运行错误：${pageErrors.join('; ')}`).toEqual([]);
  const hasHorizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(hasHorizontalOverflow, `${testInfo.project.name} 的系统设置不应产生页面级横向滚动`).toBe(false);
});

test('网页成员导出固定个人码，换发须验证本人当前密码', { tag: '@flow-profile' }, async ({ page, request }, testInfo) => {
  const center = await startApp({ WAREHOUSE_TERMINAL: '0' });
  try {
    const url = center.url;
    await page.goto(url);
    await expect(page.locator('[data-login-form]')).toBeVisible();
    await expect(page.getByRole('link', { name: '进入仓库登记' })).toHaveCount(0);
    expect((await request.post(url + '/api/login', { data: { username: 'admin', password: 'admin123' } })).ok()).toBeTruthy();
    expect((await request.post(url + '/api/warehouse-sync/settings', {
      data: { action: 'pairing-code', origin: url },
    })).ok()).toBeTruthy();
    expect((await page.request.post(url + '/api/login', { data: { username: 'student', password: 'demo123' } })).ok()).toBeTruthy();
    expect((await page.request.get(url + '/warehouse/')).status()).toBe(404);
    await page.goto(url);
    const quickCode = page.getByRole('link', { name: '我的个人码', exact: true });
    await expect(quickCode).toBeVisible();
    if (testInfo.project.name === 'desktop') {
      const profile = await openSystemSettings(page, testInfo);
      await profile.getByRole('link', { name: '查看我的个人码' }).click();
    } else {
      await quickCode.click();
    }
    await expect(page.locator('#setup-title')).toHaveText('我的个人码');
    await expect(page.locator('#personal-site')).toHaveText('OpenLabStock');
    await expect(page.locator('#terminal-brand')).toBeHidden();
    await expect(page).toHaveTitle('我的个人码 · OpenLabStock');
    await expect(page.locator('#member-picker')).toBeHidden();
    await expect(page.locator('#handoff-terminal')).toBeHidden();
    const canvas = page.locator('#badge-qr');
    const show = async () => {
      await expect(canvas).toBeVisible();
      await expect(page.locator('#view-badge')).toBeHidden();
      expect((await canvas.boundingBox()).width).toBeGreaterThan(240);
      return canvas.evaluate(node => node.toDataURL());
    };
    const original = await show();
    await page.screenshot({ path: testInfo.outputPath('my-code.png'), animations: 'disabled' });
    await expect(page.locator('#revoke-badge')).toBeHidden();
    await page.locator('#replace-badge').click();
    const password = page.locator('#replacement-password');
    await password.fill('cancelled');
    await page.keyboard.press('Escape');
    await expect(password).toHaveValue('');
    expect(await show()).toBe(original);
    await page.reload();
    expect(await show()).toBe(original);
    const download = page.waitForEvent('download');
    await page.locator('#save-badge').click();
    expect((await readFile(await (await download).path())).toString('base64')).toBe(original.split(',')[1]);
    await expect(page.locator('#print-badge')).toHaveCount(0);
    await page.locator('#replace-badge').click();
    await password.fill('wrong-password');
    await password.press('Enter');
    await expect(page.locator('#replacement-error')).toContainText('当前密码不正确');
    await expect(password).toHaveValue('');
    expect(await show()).toBe(original);
    await page.screenshot({ path: testInfo.outputPath('password.png'), animations: 'disabled' });
    await password.fill('demo123');
    await page.getByRole('button', { name: '确认换发' }).click();
    await expect(password).toBeHidden();
    const replaced = await show();
    expect(replaced).not.toBe(original);
    await page.reload();
    expect(await show()).toBe(replaced);
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
  } finally { await center.stop(); }
});

test('普通成员打开系统设置时只显示个人账号面板', { tag: '@flow-profile' }, async ({ page }, testInfo) => {
  await page.goto(baseUrl);
  await page.locator('#login-username').fill('student');
  await page.locator('#login-password').fill('demo123');
  await page.locator('[data-login-form] button[type="submit"]').click();
  await expect(page.locator('body')).toHaveClass(/auth-ready/);
  const dialog = await openSystemSettings(page, testInfo);
  await expectVisibleSettingsPanel(dialog, 'account');
  await expect(dialog.locator('.settings-tabs')).toBeHidden();
  await expect(dialog.locator('[data-settings-back]')).toBeHidden();
  await expect(page.locator('[data-open-warehouse]')).toHaveJSProperty('hidden', false);
  await expect(page.locator('[data-open-warehouse-sync]')).toHaveJSProperty('hidden', true);
  await expect(page.locator('[data-manage-warehouse-badges]')).toHaveJSProperty('hidden', true);
  const firstBadge = page.waitForResponse('**/api/warehouse/badge');
  await dialog.getByRole('link', { name: '查看我的个人码' }).click();
  await expect(page.getByRole('heading', { name: '我的仓库个人码' })).toBeVisible();
  await expect(page.getByRole('searchbox', { name: '查找成员' })).toBeHidden();
  await expect(page.getByLabel('读取卡号')).toBeHidden();
  const qr = page.getByRole('img', { name: '成员个人二维码' });
  await expect(qr).toBeVisible();
  const firstCode = (await (await firstBadge).json()).code;
  expect(firstCode).toMatch(/^OLS1[A-F0-9]{32}$/);
  const png = page.getByRole('button', { name: '导出个人码' });
  await expect(page.locator('#view-badge')).toBeHidden();
  await expect(png).toBeVisible();
  const again = page.waitForResponse('**/api/warehouse/badge');
  await page.reload();
  await expect(qr).toBeVisible();
  expect((await (await again).json()).code).toBe(firstCode);
  const expectedImage = await qr.evaluate((canvas) => canvas.toDataURL('image/png').split(',')[1]);
  const waitDownload = page.waitForEvent('download');
  await png.click();
  const download = await waitDownload;
  expect(download.suggestedFilename()).toBe('OpenLabStock-个人码.png');
  const image = await readFile(await download.path());
  expect(image.equals(Buffer.from(expectedImage, 'base64'))).toBe(true);
  expect(image.readUInt32BE(16)).toBeGreaterThanOrEqual(384);
  await expect(page.getByRole('button', { name: '换发个人码' })).toBeVisible();
  await expect(page.getByRole('button', { name: /作废个人码|打印个人码/ })).toHaveCount(0);
  await page.locator('#replace-badge').click();
  await page.locator('#replacement-password').fill('demo123');
  await page.getByRole('button', { name: '确认换发' }).click();
  await expect(page.locator('#replacement-dialog')).toBeHidden();
  expect(await qr.evaluate(canvas => canvas.toDataURL('image/png').split(',')[1])).not.toBe(expectedImage);
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
  if (process.env.WAREHOUSE_QA_SCREENSHOTS) await page.screenshot({ path: testInfo.outputPath('own-warehouse-code.png') });
  const maintenance = await page.request.get(`${baseUrl}/api/admin/maintenance-status`);
  expect(maintenance.status()).toBe(403);
});


test('登录页可直接进入登记待机，退出工作台后仍有入口，返回不恢复权限', { tag: '@flow-handoff' }, async ({ page }, testInfo) => {
  const entry = page.getByRole('link', { name: '进入仓库登记' });
  const login = page.locator('[data-login-form]');
  const enterAndReturn = async () => {
    await expect(entry).toBeVisible();
    await entry.click();
    await expect(page).toHaveURL(baseUrl + '/warehouse/');
    await expect(page.locator('#identify')).toBeVisible();
    await expect(page.locator('#register')).toBeHidden();
    await expect(page.locator('#badge-settings')).toBeHidden();
    await expect(page.locator('#exit-workbench')).toBeHidden();
    expect((await page.request.get(baseUrl + '/api/warehouse/members')).status()).toBe(403);
    await page.getByRole('link', { name: '返回工作台' }).click();
    await expect(login).toBeVisible();
    expect((await page.request.get(baseUrl + '/api/bootstrap')).status()).toBe(401);
  };
  await page.goto(baseUrl);
  await expect(login).toBeVisible();
  await expect(entry).toBeInViewport();
  await enterAndReturn();
  // Another tab may have signed in while this login page was open.
  const signIn = () => page.request.post(baseUrl + '/api/login', { data: { username: 'admin', password: 'admin123' } });
  expect((await signIn()).ok()).toBe(true);
  await enterAndReturn();
  expect((await signIn()).ok()).toBe(true);
  await page.reload();
  await expect(page.locator('body')).toHaveClass(/auth-ready/);
  await openSidebar(page, testInfo);
  await page.locator('.sidebar [data-logout]').click();
  await expect(login).toBeVisible();
  await enterAndReturn();
});

test('侧栏交接会清除其他工作台窗口，登记返回可取消或明确放弃', { tag: '@flow-handoff' }, async ({ page, context }, testInfo) => {
  const admin = await page.request.post(baseUrl + '/api/login', { data: { username: 'admin', password: 'admin123' } });
  expect(admin.ok()).toBe(true);
  const stock = await (await page.request.get(baseUrl + '/api/bootstrap')).json();
  const item = stock.materials.find(m => m.trackingMode === 'quantity' && m.active && m.quantity >= 2);
  const other = await context.newPage();
  await other.goto(baseUrl);
  await expect(other.locator('body')).toHaveClass(/auth-ready/);
  await page.goto(baseUrl);
  await expect(page.locator('body')).toHaveClass(/auth-ready/);
  await openSidebar(page, testInfo);
  await page.locator('[data-open-warehouse]').click();
  await expect(page.locator('#identify')).toBeVisible();
  await expect(other.locator('[data-login-form]')).toBeVisible();
  expect((await page.request.get(baseUrl + '/api/bootstrap')).status()).toBe(401);
  expect((await page.request.get(baseUrl + '/api/warehouse/members')).status()).toBe(403);
  await page.locator('#manual-login summary').click();
  await page.locator('#login-form [name=username]').fill('student');
  await page.locator('#login-form [name=password]').fill('demo123');
  await page.getByRole('button', { name: '开始登记' }).click();
  const scan = page.locator('#scan-text');
  await scan.fill(baseUrl + '/?material=' + item.id);
  await scan.press('Enter');
  const quantity = page.locator('#cart input[type=number]');
  await quantity.fill('2');
  await page.locator('#counterparty').fill('B305');
  const back = page.locator('#return-workbench');
  await back.click();
  await expect(page.getByRole('dialog', { name: '放弃本次登记？' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(quantity).toHaveValue('2');
  await expect(page.locator('#counterparty')).toHaveValue('B305');
  await back.click();
  await page.getByRole('button', { name: '放弃并离开' }).click();
  await expect(page.locator('[data-login-form]')).toBeVisible();
  await expect(page.locator('#login-username')).toHaveValue('');
  await page.goBack();
  await expect(page.locator('#identify')).toBeVisible();
  await expect(page.locator('#cart input')).toHaveCount(0);
  expect((await page.request.post(baseUrl + '/api/login', { data: { username: 'admin', password: 'admin123' } })).ok()).toBeTruthy();
  expect((await readBootstrap(page)).transactionTotal).toBe(stock.transactionTotal);
});

test('扫码页可直接退出工作台，注销失败能重试，退出不结束成员登记', { tag: '@flow-handoff' }, async ({ page }, testInfo) => {
  const url = baseUrl + '/warehouse/';
  const login = (username, password) => page.request.post(baseUrl + '/api/login', { data: { username, password } });
  const admin = await login('admin', 'admin123');
  expect(admin.ok()).toBe(true);
  const stock = await (await page.request.get(baseUrl + '/api/bootstrap')).json();
  const item = stock.materials.find(m => m.trackingMode === 'quantity' && m.active && m.quantity >= 2);
  const session = admin.headers()['set-cookie'].split(';')[0];
  const memberLists = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/warehouse/members') memberLists.push(request.url());
  });
  await page.goto(url);
  const exit = page.getByRole('button', { name: '退出管理员账号' });
  await expect(exit).toBeVisible();
  await expect(page.locator('#badge-settings')).toBeVisible();
  if (process.env.WAREHOUSE_QA_SCREENSHOTS) {
    await page.screenshot({ path: testInfo.outputPath('idle-sign-out.png') });
  }
  await page.route('**/api/logout', route => route.fulfill({ json: { ok: true, revocationComplete: false } }), { times: 1 });
  await exit.click();
  await expect(page.locator('#notice')).toContainText('未能确认工作台已退出');
  await expect(exit).toBeEnabled();
  expect((await page.request.get(baseUrl + '/api/bootstrap')).ok()).toBe(true);
  await exit.click();
  await expect(page.locator('#notice')).toContainText('工作台账号已退出');
  await expect(page).toHaveURL(url);
  await expect(page.locator('#identify')).toBeVisible();
  await expect(page.locator('#exit-workbench')).toBeHidden();
  await expect(page.locator('#badge-settings')).toBeHidden();
  await expect(page.locator('#sync-review-link')).toBeHidden();
  expect((await fetch(baseUrl + '/api/bootstrap', { headers: { Cookie: session } })).status).toBe(401);
  await page.reload();
  await expect(page.locator('#identify')).toBeVisible();
  await expect(page.locator('#exit-workbench')).toBeHidden();
  expect((await login('student', 'demo123')).ok()).toBe(true);
  await page.reload();
  const signOut = page.getByRole('button', { name: '退出工作台账号' });
  await expect(signOut).toBeVisible();
  await expect(page.locator('#badge-settings')).toBeHidden();
  await page.locator('#manual-login summary').click();
  await page.locator('#login-form [name=username]').fill('student');
  await page.locator('#login-form [name=password]').fill('demo123');
  await page.getByRole('button', { name: '开始登记' }).click();
  await expect(page.locator('#register')).toBeVisible();
  const scan = page.getByLabel('扫码或查找物品');
  await scan.fill(`https://previous.example.test/?material=${item.id}`);
  await scan.press('Enter');
  const quantity = page.locator('#cart input[type=number]');
  await quantity.fill('2');
  await signOut.click();
  await expect(page.locator('#notice')).toContainText('当前成员可继续登记');
  await expect(page.locator('#register')).toBeVisible();
  await expect(quantity).toHaveValue('2');
  expect((await page.request.get(baseUrl + '/api/bootstrap')).status()).toBe(401);
  await page.locator('#end-session').click();
  await page.getByRole('button', { name: '放弃并换人' }).click();
  await expect(page.locator('#identify')).toBeVisible();
  expect(memberLists).toEqual([]);
});

test('退出工作台后进入共享登记，浏览器后退也需要重新登录', { tag: '@flow-handoff' }, async ({ page }, testInfo) => {
  const login = await page.request.post(baseUrl + '/api/login', { data: { username: 'admin', password: 'admin123' } });
  expect(login.ok()).toBeTruthy();
  const sessionCookie = login.headers()['set-cookie'].split(';')[0];
  await page.goto(baseUrl + '/?view=members');
  const members = page.locator('[data-view="members"]');
  await expect(members.getByRole('heading', { name: '成员管理' })).toBeVisible();
  await members.locator('[data-member-tools] summary').click();
  await members.getByRole('link', { name: '个人码与卡片' }).click();
  const back = page.getByRole('link', { name: '返回工作台' });
  await expect(page.locator('.credentials-heading #return-workbench')).toBeVisible();
  await expect(back).toHaveCount(1);
  await back.click();
  await expect(page).toHaveURL(baseUrl + '/');
  await expect(page.locator('body')).toHaveClass(/auth-ready/);
  expect((await page.request.get(baseUrl + '/api/bootstrap')).status()).toBe(200);
  await page.goto(baseUrl + '/?view=members');
  await members.locator('[data-member-tools] summary').click();
  await members.getByRole('link', { name: '个人码与卡片' }).click();
  await selectWarehouseMember(page, 'student');
  await page.getByRole('button', { name: '查看个人码' }).click();
  const qr = page.getByRole('img', { name: '成员个人二维码' });
  await expect(qr).toBeVisible();
  const handoff = page.getByRole('button', { name: '退出账号并打开登记页' });
  await expect(handoff).toHaveAccessibleDescription(/退出你的工作台账号/);
  if (process.env.WAREHOUSE_QA_SCREENSHOTS) {
    await page.screenshot({ path: testInfo.outputPath('warehouse-handoff.png'), fullPage: true });
  }
  await page.route('**/api/logout', (route) => route.fulfill({ status: 503, json: { error: 'test: unavailable' } }), { times: 1 });
  await handoff.click();
  await expect(page.locator('#notice')).toContainText('未能确认工作台已退出');
  await expect(qr).toBeHidden();
  await expect(page).toHaveURL(/\/warehouse\/\?setup=1$/);
  await expect(handoff).toBeEnabled();
  await handoff.click();
  await expect(page).toHaveURL(baseUrl + '/warehouse/');
  await expect(page.getByLabel('个人码或卡号', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: '管理个人码与卡片' })).toBeHidden();
  expect((await page.request.get(baseUrl + '/api/bootstrap')).status()).toBe(401);
  expect((await fetch(baseUrl + '/api/bootstrap', { headers: { Cookie: sessionCookie } })).status).toBe(401);
  await page.goBack();
  await expect(page.locator('#login-username')).toBeVisible();
  await expect(members.getByRole('heading', { name: '成员管理' })).toBeHidden();
  await page.goto(baseUrl + '/warehouse/?mine=1');
  await expect(page.locator('#notice')).toContainText('请先登录本机工作台');
  await expect(page.getByRole('button', { name: '导出个人码' })).toBeHidden();
});

test('个人码与卡片可找同名成员，换人后不会显示上一位的二维码或卡号', { tag: '@flow-badge' }, async ({ page }, testInfo) => {
  const base = await page.request.post(baseUrl + '/api/login', { data: { username: 'admin', password: 'admin123' } });
  expect(base.ok()).toBeTruthy();
  const { groups } = await (await page.request.get(baseUrl + '/api/bootstrap')).json();
  const name = '王明';
  for (const username of ['card_fixture_a', 'card_fixture_b']) {
    const created = await page.request.post(baseUrl + '/api/users', {
      headers: { Origin: baseUrl },
      data: { username, name, password: 'warehouse-fixture-password', role: 'member', groupId: groups[0].id },
    });
    expect(created.ok()).toBeTruthy();
  }
  await page.goto(baseUrl + '/?view=members');
  const members = page.locator('[data-view="members"]');
  await expect(members.getByRole('heading', { name: '成员管理' })).toBeVisible();
  await members.getByRole('button', { name: '管理成员 王明', exact: true }).first().click();
  const dialog = page.getByRole('dialog', { name: '管理成员' });
  await expect(dialog.getByRole('heading', { name: '仓库登记凭证' })).toBeVisible();
  await expect(dialog.locator('[data-member-warehouse-status]')).toHaveText('个人码：首次查看自动生成 · 卡片：未绑定');
  await dialog.getByRole('link', { name: '查看个人码与管理卡片' }).click();
  const search = page.getByRole('searchbox', { name: '查找成员' });
  const selected = page.locator('#member-selection');
  const choices = page.locator('#member-results button');
  const view = page.getByRole('button', { name: '查看个人码' });
  await expect(search).toBeVisible();
  await expect(selected).toContainText('王明');
  await expect(view).toBeEnabled();
  const card = page.getByLabel('读取卡号');
  await page.keyboard.type('0000ABC');
  await page.keyboard.press('Enter');
  await expect(card).toHaveValue('0000ABC');
  await expect(page.locator('#card-preview')).toContainText('王明');
  await search.fill(groups[0].name + ' card_fixture_a');
  await expect(choices).toHaveCount(1);
  await expect(choices.first()).toContainText(groups[0].name);
  await search.fill('王明');
  await expect(card).toHaveValue('');
  await expect(page.locator('#card-preview')).toBeHidden();
  await expect(page.locator('#member-count')).toHaveText('2 位匹配成员');
  await search.press('ArrowDown');
  await expect(choices.nth(0)).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(choices.nth(1)).toBeFocused();
  if (process.env.WAREHOUSE_QA_SCREENSHOTS) await page.screenshot({ path: testInfo.outputPath('warehouse-member-search.png') });
  await page.keyboard.press('Enter');
  await expect(selected).toContainText('账号：card_fixture_b');
  await page.keyboard.type('00001847');
  await page.keyboard.press('Enter');
  await expect(card).toHaveValue('00001847');
  await expect(page.locator('#card-preview')).toContainText('card_fixture_b');
  if (process.env.WAREHOUSE_QA_SCREENSHOTS) await page.screenshot({ path: testInfo.outputPath('warehouse-card-ready.png'), fullPage: true });
  await view.click();
  await expect(page.locator('#issued')).toBeVisible();
  await search.fill('no-such-member');
  await expect(page.locator('#member-empty')).toHaveText('没有匹配的成员。试试其他姓名、账号或课题组。');
  await expect(page.locator('#issued')).toBeHidden();
  await expect(card).toHaveValue('');
  await expect(view).toBeHidden();

  await search.fill('CARD_FIXTURE_A');
  await expect(choices).toHaveCount(1);
  await choices.first().click();
  await expect(selected).toContainText('账号：card_fixture_a');
  const allowReply = Promise.withResolvers();
  const badgeRequest = Promise.withResolvers();
  await page.route('**/api/warehouse/badge', async (route) => {
    try {
      const response = await route.fetch();
      badgeRequest.resolve(response.status());
      await allowReply.promise;
      await route.fulfill({ response });
    } catch (error) {
      badgeRequest.reject(error);
      await route.abort();
    }
  });
  try {
    await view.click();
    expect(await badgeRequest.promise).toBe(200);
    await selectWarehouseMember(page, 'card_fixture_b');
    await expect(selected).toContainText('账号：card_fixture_b');
  } finally {
    allowReply.resolve();
  }
  await expect(view).toBeEnabled();
  await expect(page.locator('#issued')).toBeHidden();
  expect(await page.locator('#badge-qr').evaluate((canvas) => !canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.some((value) => value))).toBe(true);
  await expect(card).toHaveValue('');
  const revoke = page.getByRole('button', { name: '停用个人码', exact: true });
  await revoke.click();
  const confirmation = page.getByRole('dialog', { name: '停用个人码？' });
  await confirmation.getByRole('button', { name: '取消', exact: true }).click();
  await expect(view).toBeEnabled();
  await revoke.click();
  await confirmation.getByRole('button', { name: '停用个人码', exact: true }).click();
  await expect(page.locator('#badge-status')).toContainText('个人码已停用');
  await expect(view).toBeHidden();
  await expect(page.getByRole('button', { name: '重新启用个人码' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
  await page.getByRole('link', { name: '前往成员管理' }).click();
  await expect(members.getByRole('button', { name: '添加成员' })).toBeVisible();
});

test('无服务器的独立账本可分配管理员，普通成员可查公开备注但不能创建账号', { tag: '@workbench' }, async ({ page }, testInfo) => {
  const password = 'local-directory-fixture';
  const app = await startApp({ NODE_ENV: 'production', OPENLABSTOCK_PORTABLE: '1', OPENLABSTOCK_WORKSPACE: 'local', INITIAL_ADMIN_PASSWORD: password });
  try {
    await page.route('**/*', route => new URL(route.request().url()).origin === app.url ? route.continue() : route.abort());
    const post = (path, data) => page.request.post(app.url + path, { data, headers: { Origin: app.url } });
    const openAs = async username => {
      expect((await post('/api/login', { username, password })).ok()).toBe(true);
      await page.goto(app.url + '/?view=members');
      await expect(page.locator('[data-view="members"]')).toBeVisible();
    };
    const add = page.locator('[data-add-member]');
    await openAs('warehouse-admin');
    await expect(page.locator('[data-members-page-description]')).toContainText('无需联网');
    for (const [username, name, role] of [['local-admin', '林老师', '库存管理员'], ['local-stock', '王同学', '库存管理员'], ['local-member', '何同学', '成员']]) {
      await add.click();
      await page.locator('#member-name').fill(name);
      await page.locator('#member-username').fill(username);
      await page.locator('#member-password').fill(password);
      await page.locator('#member-password-confirm').fill(password);
      const roleField = page.locator('.field').filter({ has: page.locator('#member-role') });
      await roleField.locator('.m3-select-trigger').click();
      await roleField.locator('.m3-select-option').filter({ hasText: role }).click();
      if (username === 'local-stock') await page.locator('#member-note').fill('负责样品柜，周三值班');
      await page.locator('[data-member-form] button[type=submit]').click();
      await expect(page.locator('[data-directory-row]').filter({ hasText: name })).toContainText(role);
    }
    await post('/api/logout', {});
    await openAs('local-admin');
    await expect(add).toBeVisible();
    await post('/api/logout', {});
    await openAs('local-stock');
    await expect(add).toBeVisible();
    await expect(page.locator('[data-member-action]')).toHaveCount(1);
    await page.getByRole('button', { name: '管理成员 何同学' }).click();
    await expect(page.locator('[data-delete-member]')).toBeHidden();
    await expect(page.locator('[data-owner-transfer-section]')).toBeHidden();
    await expect(page.locator('[data-save-member-info]')).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('manager-access.png') });
    await post('/api/logout', {});
    for (const username of ['local-member']) {
      await openAs(username);
      await expect(add).toBeHidden();
      await expect(page.locator('[data-member-action]')).toHaveCount(0);
      await page.locator('#member-search').fill('周三');
      const row = page.locator('[data-directory-row]:visible');
      await expect(row).toHaveCount(1);
      await expect(row).toContainText('库存管理员');
      await expect(row).toContainText('负责样品柜，周三值班');
      const data = await readBootstrap(page);
      expect(data.members).toEqual([]);
      expect(data.directory.every(member => !('username' in member) && !('lastLoginAt' in member))).toBe(true);
      expect((await post('/api/users', { name: '越权创建', username: 'denied', password })).status()).toBe(403);
      if (username === 'local-member') await page.screenshot({ path: testInfo.outputPath('offline-directory.png') });
      await post('/api/logout', {});
    }
    await page.goto(app.url + '/warehouse/');
    await expect(page.locator('#identify-title')).toHaveText('请扫个人码或刷卡');
    await expect(page.locator('#identify')).not.toContainText('实验室网页');
  } finally {
    await app.stop();
  }
});

test('独立账本直接交接给成员，接任人旧会话失效', { tag: '@flow-password' }, async ({ page, request }, testInfo) => {
  const password = 'handover-owner';
  const app = await startApp({ NODE_ENV: 'production', OPENLABSTOCK_PORTABLE: '1', OPENLABSTOCK_WORKSPACE: 'local', INITIAL_ADMIN_PASSWORD: password });
  try {
    const post = (client, path, data) => client.post(app.url + path, { data, headers: { Origin: app.url } });
    const successor = { username: 'successor', password: 'successor-pass' };
    expect((await post(page.request, '/api/login', { username: 'warehouse-admin', password })).ok()).toBe(true);
    expect((await post(page.request, '/api/users', { ...successor, name: '接任人', role: 'member' })).ok()).toBe(true);
    await page.goto(app.url + '/?view=members');
    const manage = page.getByRole('button', { name: '管理成员 接任人' });
    await manage.click();
    await expect(page.locator('#member-action-role option[value="admin"]')).toHaveCount(0);
    expect((await post(request, '/api/login', successor)).ok()).toBe(true);
    await expect(page.locator('[data-owner-transfer-section]')).toContainText('你将变为成员');
    await page.locator('[data-owner-transfer-section] summary').click();
    await page.locator('#owner-transfer-password').scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath('handover.png') });
    await page.locator('#owner-transfer-password').fill(password);
    await page.locator('[data-owner-transfer-form] button[type=submit]').click();
    await page.getByRole('button', { name: '确认交接', exact: true }).click();
    await expect(page.locator('[data-toast-message]')).toContainText('已交接给');
    expect((await readBootstrap(page)).user).toMatchObject({ role: 'member', isOwner: false });
    expect((await request.get(app.url + '/api/bootstrap')).status()).toBe(401);
    expect((await post(request, '/api/login', successor)).ok()).toBe(true);
    expect((await (await request.get(app.url + '/api/bootstrap')).json()).user).toMatchObject({ username: successor.username, isOwner: true });
    await expect(page.locator('[data-directory-description]')).not.toContainText('转移所有权');
  } finally {
    await app.stop();
  }
});

test('独立账本离线修改与重置密码，确认一致才会提交，成员按角色登录', { tag: '@flow-password' }, async ({ page }, testInfo) => {
  const initial = 'standalone-owner';
  const updated = 'standalone-updated';
  const memberPassword = 'standalone-member';
  const app = await startApp({ NODE_ENV: 'production', OPENLABSTOCK_PORTABLE: '1', OPENLABSTOCK_WORKSPACE: 'local', INITIAL_ADMIN_PASSWORD: initial });
  try {
    await page.route('**/*', route => new URL(route.request().url()).origin === app.url ? route.continue() : route.abort());
    const post = (path, data) => page.request.post(app.url + path, { data, headers: { Origin: app.url } });
    const login = (username, password) => post('/api/login', { username, password });
    const calls = [];
    page.on('request', r => {
      if (r.method() === 'POST' && /\/(reset-)?password$/.test(r.url())) calls.push(Object.keys(r.postDataJSON()).sort());
    });
    await page.goto(app.url);
    await expect(page.locator('[data-login-scope]')).toContainText('本机已启用的成员账号');
    await expect(page.locator('.login-brand [data-default-brand-icon]')).toBeVisible();
    await expect(page.locator('.login-brand [data-default-brand-icon]')).toHaveAttribute('src', '/icons/openlabstock-512-v2.png');
    expect((await login('warehouse-admin', initial)).ok()).toBe(true);
    expect((await post('/api/users', { name: '普通成员', username: 'local-member', password: initial, role: 'member' })).ok()).toBe(true);
    const member = (await readBootstrap(page)).members.find(m => m.username === 'local-member');
    await page.goto(app.url + '/?view=members');
    await page.locator(`[data-member-action="${member.id}"]`).click();
    await expect(page.locator('[data-member-info-form] [data-save-member-info]')).toBeVisible();
    await expect(page.locator('.member-editor > .modal-footer [data-close-modal]')).toBeInViewport();
    await page.locator('#member-reset-password').fill(memberPassword);
    const reset = page.locator('#member-reset-password-confirm');
    await reset.fill(memberPassword + 'x');
    const save = page.locator('[data-reset-member-password] button[type=submit]');
    await save.click();
    await expect(reset).toBeFocused();
    await expect(page.locator('#member-reset-password-confirm-error')).toBeVisible();
    expect(calls).toHaveLength(0);
    await reset.fill(memberPassword);
    await save.click();
    await expect(reset).toBeHidden();
    const settings = await openSystemSettings(page, testInfo);
    const account = settings.locator('[data-password-form]');
    if (!await account.isVisible()) await selectSettingsCategory(settings, 'account');
    await account.locator('#current-password').fill(initial);
    await account.locator('#new-password').fill(updated);
    await account.locator('#new-password-confirm').fill(initial);
    await account.locator('button[type=submit]').click();
    await expect(account.locator('#new-password-confirm-error')).toBeVisible();
    expect(calls).toEqual([['newPassword']]);
    await account.locator('#new-password-confirm').fill(updated);
    await account.locator('button[type=submit]').click();
    await expect(account).toBeHidden();
    expect(calls).toEqual([['newPassword'], ['currentPassword', 'newPassword']]);
    await post('/api/logout', {});
    expect((await login('warehouse-admin', initial)).status()).toBe(401);
    expect((await login('warehouse-admin', updated)).ok()).toBe(true);
    await post('/api/logout', {});
    expect((await login('local-member', initial)).status()).toBe(401);
    expect((await login('local-member', memberPassword)).ok()).toBe(true);
    expect((await readBootstrap(page)).user.role).toBe('member');
    expect((await page.request.get(app.url + '/api/warehouse/members')).status()).toBe(403);
  } finally { await app.stop(); }
});

test('密码更新后清空旧会话并引导成员重新登录', { tag: '@flow-password' }, async ({ page }, testInfo) => {
  await page.goto(baseUrl);
  await page.locator('#login-username').fill('student');
  await page.locator('#login-password').fill('demo123');
  await page.locator('[data-login-form] button[type="submit"]').click();
  await expect(page.locator('body')).toHaveClass(/auth-ready/);

  const dialog = await openSystemSettings(page, testInfo);
  await expectVisibleSettingsPanel(dialog, 'account');
  await page.route(baseUrl + '/api/password', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, reauthenticate: true }),
  }));
  await dialog.locator('#current-password').fill('demo123');
  await dialog.locator('#new-password').fill('replacement-pass-123');
  await dialog.locator('#new-password-confirm').fill('replacement-pass-123');
  await dialog.locator('[data-password-form] button[type="submit"]').click();

  await expect(page.locator('body')).toHaveClass(/auth-login/);
  await expect(page.locator('#login-username')).toHaveValue('student');
  await expect(page.locator('#login-password')).toHaveValue('');
  await expect(page.locator('[data-login-notice]')).toHaveText('密码已更新，请使用新密码登录。');
});

test('耗材位置与长期备注独立于流水，重试不覆盖后续修改', { tag: '@workbench' }, async ({ page }, testInfo) => {
  const password = 'stock-place-check';
  const app = await startApp({ NODE_ENV: 'production', OPENLABSTOCK_PORTABLE: '1', OPENLABSTOCK_WORKSPACE: 'local', INITIAL_ADMIN_PASSWORD: password });
  try {
    const post = (path, data, id) => page.request.post(app.url + path, { data, headers: { Origin: app.url, ...(id && { 'x-request-id': id }) } });
    expect((await post('/api/login', { username: 'warehouse-admin', password })).ok()).toBe(true);
    await page.goto(app.url);
    await page.locator('[data-first-inbound]:visible').first().click();
    await page.locator('#material-name').fill('无尘纸');
    await page.locator('#material-quantity').fill('6');
    await page.locator('#material-unit').fill('包');
    await page.locator('#entry-storage-location').fill('302 室 · B 柜 · 第 2 层');
    await page.locator('#entry-material-note').fill('取用后请封好袋口');
    await page.locator('[data-transaction-form] button[type=submit]').click();
    await expect(page.locator('[data-modal=transaction]')).toBeHidden();
    const item = async () => (await readBootstrap(page)).materials[0];
    const initial = await item();
    expect(initial).toMatchObject({ storageLocation: '302 室 · B 柜 · 第 2 层', materialNote: '取用后请封好袋口' });
    const input = { type: 'in', materialId: initial.id, quantity: 2, storageLocation: '第二层', note: '本次采购', expectedDetails: initial };
    const id = '27615644-b78b-49b7-9e20-c6f1b3e88968';
    expect((await post('/api/transactions', input, id)).status()).toBe(201);
    expect((await post('/api/transactions', { ...input, storageLocation: '过期的位置' })).status()).toBe(409);
    expect((await post('/api/transactions', { ...input, type: 'out' })).status()).toBe(403);
    expect((await post('/api/transactions', { ...input, storageLocation: 'B 柜', expectedDetails: undefined })).status()).toBe(201);
    expect((await post('/api/transactions', input, id)).status()).toBe(200);
    expect(await item()).toMatchObject({ storageLocation: 'B 柜', materialNote: initial.materialNote, quantity: 10 });
    await page.reload();
    await page.locator('[data-view-target=inventory]:visible').first().click();
    const row = page.locator('[data-inventory-body]').getByText('无尘纸', { exact: true }).first();
    await row.click();
    await expect(page.locator('[data-material-info-location]')).toHaveText('B 柜');
    await expect(page.locator('[data-material-info-note]')).toHaveText(initial.materialNote);
    await page.screenshot({ path: testInfo.outputPath('details.png'), animations: 'disabled' });
  } finally { await app.stop(); }
});
