import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const host = '127.0.0.1';
const port = Number(process.env.OPENLABSTOCK_PORTABLE_PORT ?? 4388);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('OPENLABSTOCK_PORTABLE_PORT must be a valid TCP port.');
}
const url = `http://${host}:${port}/`;
const app = new URL('./app/', import.meta.url);
const noBrowser = process.argv.includes('--no-browser') || process.env.OPENLABSTOCK_NO_BROWSER === '1';

function openBrowser(address) {
  const browser = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', address], { stdio: 'ignore', windowsHide: true });
  browser.on('error', () => console.log(`无法打开默认浏览器，请确认 Windows 默认浏览器已设置后重新启动。`));
  browser.unref();
}

const setupPage = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>设置 OpenLabStock</title>
<style>
  *{box-sizing:border-box} body{margin:0;background:#f5f8fb;color:#15263b;font:16px/1.55 system-ui,sans-serif}
  main{width:min(100% - 32px,460px);margin:clamp(24px,12vh,120px) auto;padding:32px;border:1px solid #dbe4ef;border-radius:16px;background:#fff}
  h1{margin:0;font-size:26px;line-height:1.25} p{color:#47576b} label{display:block;margin:16px 0 6px;font-weight:600}
  input,button{width:100%;font:inherit;border-radius:8px;padding:10px 12px} input{border:1px solid #8093a7}
  button{margin-top:20px;background:#184b81;color:#fff;border:0;font-weight:650;cursor:pointer} button:disabled{opacity:.65}
  #status{margin-bottom:0} #status:empty{display:none}
</style>
<main><h1>设置这台电脑</h1><p>为本机管理员 <strong>warehouse-admin</strong> 设置密码。登录后即可使用库存工作台，数据保存在这台电脑，无需连接服务器。</p>
<form><label for="password">管理员密码（至少 8 位）</label><input id="password" type="password" minlength="8" maxlength="128" autocomplete="new-password" required>
<label for="confirm">确认密码</label><input id="confirm" type="password" minlength="8" maxlength="128" autocomplete="new-password" required>
<button>创建管理员</button><p id="status" role="status"></p></form></main>
<script>
  const form = document.querySelector('form');
  const button = form.querySelector('button');
  const status = document.querySelector('#status');
  const token = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  if (!token) { status.textContent = '请使用启动程序自动打开的设置窗口。'; button.disabled = true; }
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const password = document.querySelector('#password').value;
    if (password !== document.querySelector('#confirm').value) { status.textContent = '两次密码不一致，请重新输入。'; return; }
    button.disabled = true;
    try {
      const response = await fetch('/setup', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Setup-Token': token }, body: JSON.stringify({ password }) });
      if (!response.ok) throw new Error((await response.json()).error);
      form.reset();
      status.textContent = '正在启动工作台…';
      for (let attempt = 0; attempt < 40; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        const health = await fetch('/api/health', { cache: 'no-store' }).catch(() => null);
        if (health?.ok) { location.replace('/'); return; }
      }
      status.textContent = '启动等待超时，请重新双击启动程序。';
    } catch (error) { status.textContent = error.message; button.disabled = false; }
  });
</script></html>`;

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

async function firstPassword(connected) {
  // Used for automated setup. The value is never persisted by the launcher.
  const supplied = process.env.OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD;
  if (supplied !== undefined) {
    if (supplied.length < 8 || supplied.length > 128) throw new Error('管理员密码须为 8–128 位。');
    return supplied;
  }
  if (noBrowser) throw new Error('首次启动请双击 Start OpenLabStock.cmd 完成浏览器设置。');
  const token = randomBytes(32).toString('hex');
  const origin = new URL(url).origin;
  let accepted = false;
  return new Promise((resolve, reject) => {
    const setup = createServer(async (request, response) => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Connection', 'close');
      response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'");
      const json = (status, body) => response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
      if (request.headers.host !== `${host}:${port}` || request.url !== '/setup') return json(404, { error: '尚未完成设置。' });
      if (request.method === 'GET') return response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(connected
        ? setupPage.replace('设置这台电脑', '设置联网工作区').replace('登录后即可使用库存工作台，数据保存在这台电脑，无需连接服务器。', '原账本已保留。登录后请先打开「仓库同步」并粘贴服务器配对码，不要先录入数据。')
        : setupPage);
      const suppliedToken = Buffer.from(String(request.headers['x-setup-token'] ?? ''));
      if (accepted || request.method !== 'POST' || request.headers.origin !== origin || suppliedToken.length !== token.length
        || !timingSafeEqual(suppliedToken, Buffer.from(token))) return json(403, { error: '设置窗口已失效，请重新启动。' });
      try {
        let body = '';
        for await (const chunk of request) {
          body += chunk;
          if (body.length > 4096) return json(400, { error: '输入内容过长。' });
        }
        const { password } = JSON.parse(body);
        if (typeof password !== 'string' || password.length < 8 || password.length > 128) return json(400, { error: '管理员密码须为 8–128 位。' });
        if (accepted) return json(409, { error: '已经完成设置。' });
        accepted = true;
        json(200, { ok: true });
        setup.close(() => resolve(password));
      } catch {
        if (!response.headersSent) json(400, { error: '无法读取设置，请重新输入。' });
      }
    });
    setup.once('error', reject);
    setup.listen(port, host, () => {
      if (!noBrowser) openBrowser(`${url}setup#${token}`);
    });
  });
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

async function recoverOwner() {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  let answer;
  try {
    console.log('将备份本机数据库，然后重置系统所有者密码并结束该账号的旧登录会话。');
    console.log('库存、流水和成员资料不会清空。临时密码只显示在这个窗口。');
    answer = await prompt.question('输入 Y 并按回车确认，直接回车取消：');
  } finally {
    prompt.close();
  }
  if (answer.trim().toUpperCase() !== 'Y') {
    console.log('已取消，未修改本机密码。');
    return;
  }
  const backup = spawnSync(process.execPath, [fileURLToPath(new URL('scripts/backup.mjs', app)), '--keep-existing'], { stdio: 'inherit' });
  if (backup.status !== 0) throw new Error('备份未成功，未重置密码。请检查磁盘空间和本机数据目录权限。');
  await import(new URL('scripts/reset-owner-password.mjs', app));
}

async function main() {
  if (process.platform !== 'win32' || !path.isAbsolute(process.env.LOCALAPPDATA ?? '')) {
    throw new Error('请在 Windows 用户会话中启动 OpenLabStock。');
  }
  const base = path.join(process.env.LOCALAPPDATA, 'OpenLabStock', 'Warehouse');
  const { portableWorkspace } = await import(new URL('src/server/portable-workspace.mjs', app));
  const workspace = portableWorkspace(base);
  const resetOwner = process.argv.includes('--reset-owner-password');
  const select = (slot) => {
    const { dataDir, backupDir, databasePath } = workspace.paths(slot);
    process.env.DATA_DIR = dataDir;
    process.env.BACKUP_DIR = backupDir;
    console.log(slot === 'connected' ? '工作区：联网账本' : '工作区：原本机账本');
    return databasePath;
  };
  if (process.argv.includes('--backup')) {
    if (!await initialized(select(workspace.status().active))) throw new Error('请先启动并初始化 OpenLabStock。');
    await import(new URL('scripts/backup.mjs', app));
    return;
  }
  await mkdir(base, { recursive: true });
  const lock = new DatabaseSync(path.join(base, 'launcher.sqlite'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();
    if (error.errcode === 5 && resetOwner) throw new Error('请先停止 OpenLabStock，再打开密码恢复工具。仅关闭浏览器不会停止服务。');
    if (error.errcode === 5) throw new Error(`OpenLabStock 已经启动或正在启动。请返回原窗口，或在浏览器打开 ${url}`);
    throw error;
  }
  if (resetOwner) {
    try {
      await checkPort();
      if (!await initialized(select(workspace.status().active))) throw new Error('当前工作区没有已初始化的 OpenLabStock。');
      await recoverOwner();
    } finally {
      lock.close();
    }
    return;
  }
  await checkPort();

  const pidFile = path.join(base, 'launcher.pid');
  const stopFile = path.join(base, 'stop.request');
  const stopCompleteFile = path.join(base, 'stop.complete');
  try { unlinkSync(stopFile); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { unlinkSync(stopCompleteFile); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  writeFileSync(pidFile, String(process.pid), 'utf8');
  let stopRequestedBeforeReady = false;
  let stopPromise;
  let stopServer;
  let stopWatcher;
  const requestGracefulStop = () => {
    if (stopPromise) return stopPromise;
    if (!stopServer) {
      stopRequestedBeforeReady = true;
      return undefined;
    }
    clearInterval(stopWatcher);
    console.log('收到停止请求，正在安全关闭服务并保存数据…');
    stopPromise = stopServer('installer').then(() => {
      writeFileSync(stopCompleteFile, String(process.pid), 'utf8');
      process.exit(0);
    });
    return stopPromise;
  };
  // Windows does not provide POSIX signal delivery for a process to signal
  // itself. Call the server's shutdown hook directly so active requests drain
  // and SQLite is closed before the launcher releases its lock.
  stopWatcher = setInterval(() => {
    if (!existsSync(stopFile)) return;
    try { unlinkSync(stopFile); } catch {}
    void requestGracefulStop().catch((error) => {
      console.error('Could not stop OpenLabStock safely:', error);
    });
  }, 250);
  stopWatcher.unref();
  process.once('exit', () => {
    clearInterval(stopWatcher);
    try {
      if (readFileSync(pidFile, 'utf8') === String(process.pid)) unlinkSync(pidFile);
    } catch {}
    try { unlinkSync(stopFile); } catch {}
    // The separate launcher lock is released when the process exits.
    lock.close();
  });

  const token = randomBytes(24).toString('hex');
  const appVersion = JSON.parse(await readFile(new URL('package.json', app), 'utf8')).version;
  const openWarehouse = process.argv.includes('--warehouse');
  const start = workspace.prepareStart();
  const databasePath = select(start.slot);
  await mkdir(process.env.DATA_DIR, { recursive: true });
  const needsSetup = !await initialized(databasePath);
  const browserIsSettingUp = needsSetup && process.env.OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD === undefined;
  Object.assign(process.env, {
    NODE_ENV: 'production', HOST: host, PORT: String(port), APP_VERSION: appVersion,
    OPENLABSTOCK_PORTABLE: '1', WAREHOUSE_TERMINAL: '1',
    TRUST_PROXY: 'false', COOKIE_SECURE: 'false', HEALTH_DETAIL_TOKEN: token, INSTANCE_EXPIRES_AT: '',
    OPENLABSTOCK_WORKSPACE: start.slot,
    OPENLABSTOCK_SWITCH_BLOCKED: start.blocked ? '1' : '0',
    INITIAL_ADMIN_PASSWORD: needsSetup ? await firstPassword(start.slot === 'connected') : '',
  });
  delete process.env.OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD;
  const serverRuntime = await import(new URL('server.mjs', app));
  stopServer = serverRuntime.shutdown;
  if (typeof stopServer !== 'function') throw new Error('The server does not expose its graceful shutdown hook.');
  if (stopRequestedBeforeReady) await requestGracefulStop();
  delete process.env.INITIAL_ADMIN_PASSWORD;
  await waitForApp(appVersion, token);
  start.commit();
  const openUrl = openWarehouse ? `${url}warehouse/` : url;
  console.log(`在浏览器打开 ${openUrl}。保持此窗口运行，按 Ctrl+C 停止服务。`);
  if (!browserIsSettingUp && !noBrowser) openBrowser(openUrl);
}

try {
  await main();
} catch (error) {
  console.error(error.name === 'AbortError' ? '已取消启动。' : error.message);
  process.exit(1);
}
