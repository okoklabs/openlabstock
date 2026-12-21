// Optional Windows package smoke. Chromium supplies a QR image as its native
// video input; mediaDevices and the app decoder are not replaced by browser mocks.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect, request } from '@playwright/test';
import QRCode from 'qrcode';

function qrVideo(text) {
  const { modules } = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const size = 480;
  const scale = Math.floor((size - 64) / modules.size);
  const offset = Math.floor((size - scale * modules.size) / 2);
  const yuv = Buffer.alloc(size * size * 3 / 2, 128);
  yuv.fill(235, 0, size * size);
  for (let y = 0; y < modules.size; y++) for (let x = 0; x < modules.size; x++) {
    if (!modules.get(y, x)) continue;
    for (let sub = 0; sub < scale; sub++) {
      const start = (offset + y * scale + sub) * size + offset + x * scale;
      yuv.fill(16, start, start + scale);
    }
  }
  return Buffer.concat([Buffer.from(`YUV4MPEG2 W${size} H${size} F15:1 Ip A1:1 C420jpeg\nFRAME\n`), yuv]);
}

const [origin, materialId, card, displayName] = process.argv.slice(2);
const password = process.env.OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD;
assert.match(origin ?? '', /^http:\/\/127\.0\.0\.1:\d{1,5}$/);
assert.match(materialId ?? '', /^[a-f0-9-]{36}$/i);
assert.ok(card && displayName && password, 'Run this against the isolated portable smoke fixtures.');
const scratch = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-camera-'));
const clip = path.join(scratch, 'previous-label.y4m');
let browser;
let admin;
try {
  await writeFile(clip, qrVideo(`https://previous.example.test/?material=${materialId}`));
  browser = await chromium.launch({ args: [
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${clip}`,
  ] });
  const browserContext = await browser.newContext({ viewport: { width: 1366, height: 768 }, serviceWorkers: 'block' });
  await browserContext.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const page = await browserContext.newPage();
  admin = await request.newContext({ baseURL: origin });
  assert.equal((await admin.post('/api/login', { headers: { Origin: origin }, data: { username: 'warehouse-admin', password } })).status(), 200);
  const snapshot = async () => {
    const response = await admin.get('/api/bootstrap');
    assert.equal(response.status(), 200);
    return response.json();
  };
  const before = await snapshot();
  const material = before.materials.find((item) => item.id === materialId);
  assert.ok(material?.quantity > 0);

  await page.goto(`${origin}/warehouse/`);
  const identify = page.getByLabel('个人码或卡号');
  const startCamera = page.getByRole('button', { name: '用摄像头扫码' });
  await expect(identify).toBeFocused();
  await expect(startCamera).toBeHidden();
  await page.keyboard.type(card);
  await page.keyboard.press('Enter');
  await expect(page.locator('#member-name')).toHaveText(displayName);
  await startCamera.click();
  const preview = page.locator('#camera-preview');
  const rows = page.locator('#cart li');
  await expect(preview).toBeVisible({ timeout: 12000 });
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText(material.name);
  await expect(page.getByLabel(`${material.name}数量`)).toHaveValue('1');
  await expect(page.getByRole('button', { name: '确认出库' })).toBeInViewport({ ratio: 1 });
  assert.equal((await snapshot()).transactionTotal, before.transactionTotal);

  const track = await preview.locator('video').evaluateHandle((video) => video.srcObject.getVideoTracks()[0]);
  assert.equal(await track.evaluate((entry) => entry.readyState), 'live');
  await page.getByLabel('去向', { exact: true }).fill('便携包摄像头验收');
  await expect(preview).toBeHidden();
  await expect.poll(() => track.evaluate((entry) => entry.readyState)).toBe('ended');
  await page.getByRole('button', { name: '确认出库' }).click();
  await expect(page.locator('#notice')).toHaveText('1 项出库登记已保存在这台电脑。');
  await expect(identify).toBeFocused();
  const after = await snapshot();
  assert.equal(after.transactionTotal, before.transactionTotal + 1);
  assert.equal(after.materials.find((item) => item.id === materialId)?.quantity, material.quantity - 1);
  console.log('Verified extracted portable browser: HID-style card, native fake-camera input with old QR, offline decode, explicit checkout, and camera release.');
} finally {
  await admin?.dispose();
  await browser?.close();
  await unlink(clip).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  await rmdir(scratch);
}
