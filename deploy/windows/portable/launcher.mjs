import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

const host = '127.0.0.1';
const port = 4388;
const url = `http://${host}:${port}/`;
const app = new URL('./app/', import.meta.url);

async function initialized(databasePath) {
  const info = await stat(databasePath).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info?.size) return false;
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const metadata = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'metadata'").get();
    return Boolean(metadata && db.prepare("SELECT 1 FROM metadata WHERE key = 'initialized'").get());
  } finally {
    db.close();
  }
}

async function firstPassword() {
  // Used for automated setup. The value is never persisted by the launcher.
  const supplied = process.env.OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD;
  if (supplied !== undefined) {
    if (supplied.length < 8 || supplied.length > 128) throw new Error('管理员密码须为 8–128 位。');
    return supplied;
  }
  if (!process.stdin.isTTY) throw new Error('请双击 Start OpenLabStock.cmd，在启动窗口设置管理员密码。');
  const silent = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const prompt = createInterface({ input: process.stdin, output: silent, terminal: true, historySize: 0 });
  const canceled = new AbortController();
  prompt.on('SIGINT', () => canceled.abort());
  async function ask(label) {
    process.stdout.write(label);
    const answer = await prompt.question('', { signal: canceled.signal });
    process.stdout.write('\n');
    return answer;
  }
  try {
    console.log('首次启动。管理员账号为 admin。输入密码时屏幕不会显示字符。');
    for (;;) {
      const password = await ask('设置管理员密码（8–128 位）：');
      if (password.length < 8 || password.length > 128) {
        console.log('密码长度不符，请重试。');
        continue;
      }
      if (password === await ask('再输入一次密码：')) return password;
      console.log('两次输入不同，请重试。');
    }
  } finally {
    prompt.close();
  }
}

async function checkPort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', (error) => {
      reject(error.code === 'EADDRINUSE' ? new Error(`端口 ${port} 已被占用。请关闭占用该端口的程序后再启动。`) : error);
    });
    probe.listen(port, host, () => probe.close(resolve));
  });
}

async function waitForApp(version, token) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await fetch(`${url}api/health?detail=1`, {
        headers: { 'x-openlabstock-health-token': token },
        signal: AbortSignal.timeout(800),
        redirect: 'error',
      });
      if (response.ok) {
        const health = await response.json();
        if (health.ok && health.version === version) return;
      }
    } catch {
      // The local server may still be opening SQLite.
    }
    await delay(250);
  }
  throw new Error('启动后的本机健康检查超时。请重新打开启动程序。');
}

async function main() {
  if (process.platform !== 'win32' || !path.isAbsolute(process.env.LOCALAPPDATA ?? '')) {
    throw new Error('请在 Windows 用户会话中启动 OpenLabStock。');
  }
  const base = path.join(process.env.LOCALAPPDATA, 'OpenLabStock', 'Warehouse');
  const dataDir = path.join(base, 'data');
  const backupDir = path.join(base, 'backups');
  const databasePath = path.join(dataDir, 'labstock.sqlite');
  process.env.DATA_DIR = dataDir;
  process.env.BACKUP_DIR = backupDir;

  if (process.argv.includes('--backup')) {
    if (!await initialized(databasePath)) throw new Error('请先启动并初始化 OpenLabStock。');
    await import(new URL('scripts/backup.mjs', app));
    return;
  }

  await mkdir(dataDir, { recursive: true });
  const lock = new DatabaseSync(path.join(base, 'launcher.sqlite'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();
    if (error.errcode === 5) throw new Error(`OpenLabStock 已经启动或正在启动。请返回原窗口，或在浏览器打开 ${url}`);
    throw error;
  }
  // The separate launcher lock is released when the process exits.
  process.once('exit', () => lock.close());
  await checkPort();

  const token = randomBytes(24).toString('hex');
  const appVersion = JSON.parse(await readFile(new URL('package.json', app), 'utf8')).version;
  Object.assign(process.env, {
    NODE_ENV: 'production', HOST: host, PORT: String(port), APP_VERSION: appVersion,
    WAREHOUSE_TERMINAL: '1',
    TRUST_PROXY: 'false', COOKIE_SECURE: 'false', HEALTH_DETAIL_TOKEN: token, INSTANCE_EXPIRES_AT: '',
    INITIAL_ADMIN_PASSWORD: await initialized(databasePath) ? '' : await firstPassword(),
  });
  delete process.env.OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD;
  await import(new URL('server.mjs', app));
  delete process.env.INITIAL_ADMIN_PASSWORD;
  await waitForApp(appVersion, token);
  const openUrl = process.argv.includes('--warehouse') ? `${url}warehouse/` : url;
  console.log(`在浏览器打开 ${openUrl}。保持此窗口运行，按 Ctrl+C 停止服务。`);
  if (!process.argv.includes('--no-browser')) {
    const browser = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', openUrl], { stdio: 'ignore', windowsHide: true });
    browser.on('error', () => console.log(`请手动在浏览器打开 ${openUrl}`));
    browser.unref();
  }
}

try {
  await main();
} catch (error) {
  console.error(error.name === 'AbortError' ? '已取消启动。' : error.message);
  process.exit(1);
}
