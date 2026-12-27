import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

const host = '127.0.0.1';
const port = Number(process.env.OPENLABSTOCK_PORTABLE_PORT ?? 4388);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('OPENLABSTOCK_PORTABLE_PORT must be a valid TCP port.');
}
const url = `http://${host}:${port}/`;
const app = new URL('./app/', import.meta.url);
const noBrowser = process.argv.includes('--no-browser') || process.env.OPENLABSTOCK_NO_BROWSER === '1';
const tray = process.argv.includes('--portable-ui');
let reopen;
let cancelSetup;
let finishSetup;

function openBrowser(address) {
  const browser = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', address], { stdio: 'ignore', windowsHide: true });
  browser.on('error', () => console.log(tray ? 'OPENLABSTOCK_BROWSER_ERROR' : '无法打开默认浏览器，请确认 Windows 默认浏览器已设置后重新启动。'));
  browser.unref();
}

const setupPage = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>设置 OpenLabStock</title>
<link rel="icon" href="/favicon.ico">
<style>
  *{box-sizing:border-box} body{margin:0;background:#f5f8f6;color:#18201c;font:15px/1.55 Inter,"Microsoft YaHei",system-ui,sans-serif}
  main{width:min(100% - 32px,456px);margin:clamp(16px,9vh,92px) auto;padding:clamp(20px,5vw,32px);border:1px solid #c4cec8;border-radius:8px;background:#fff}
  header{display:flex;align-items:center;gap:10px;color:#135d56;font-size:18px;font-weight:700}
  h1{margin:22px 0 8px;font-size:24px;line-height:1.35} p{color:#52615a;margin:0 0 8px}
  label{display:block;margin:16px 0 6px;font-weight:600} label span{font-weight:400;color:#52615a;font-size:14px}
  input,button{width:100%;font:inherit;font-size:16px;padding:11px 12px} input{border:1px solid #7a8981;border-radius:4px}
  :focus-visible{outline:2px solid #006b55;outline-offset:2px}
  button{margin-top:22px;background:#006b55;color:#fff;border:0;border-radius:24px;font-weight:650;cursor:pointer}
  button:hover{background:#005946} button:active{background:#004638} button:disabled{opacity:.65;cursor:wait}
  #status{margin:12px 0 0;color:#a62921} #status:empty{display:none}
</style>
<main>
<header><img src="/favicon.ico" width="34" height="34" alt="">OpenLabStock</header>
<h1>设置本机管理员密码</h1>
<p>库存保存在这台电脑上，断网也能用。设置好密码就可以登记第一笔库存。</p>
<p>下次登录用 <strong>warehouse-admin</strong> 和这个密码。</p>
<form>
<input type="hidden" name="username" autocomplete="username" value="warehouse-admin">
<label for="password">新密码 <span>至少 8 位</span></label>
<input id="password" type="password" minlength="8" maxlength="128" autocomplete="new-password" required autofocus>
<label for="confirm">确认密码</label><input id="confirm" type="password" minlength="8" maxlength="128" autocomplete="new-password" required>
<button>创建管理员并进入工作台</button><p id="status" role="status"></p></form></main>
<script>
  const form = document.querySelector('form');
  const button = form.querySelector('button');
  const status = document.querySelector('#status');
  const token = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  if (!token) { status.textContent = '请从任务栏重新打开 OpenLabStock，使用新打开的设置窗口。'; button.disabled = true; }
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    const password = document.querySelector('#password').value;
    const confirm = document.querySelector('#confirm');
    if (password !== confirm.value) {
      status.textContent = '两次密码不一致，请再次输入确认密码。';
      confirm.select();
      return;
    }
    status.textContent = '';
    button.disabled = true;
    button.textContent = '正在打开工作台…';
    for (const field of form.querySelectorAll('input')) field.readOnly = true;
    try {
      const response = await fetch('/setup', { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', 'X-Setup-Token': token }, body: JSON.stringify({ password }) });
      if (!response.ok) {
        status.textContent = (await response.json()).error;
        if (response.status === 400) {
          button.disabled = false;
          button.textContent = '创建管理员并进入工作台';
          for (const field of form.querySelectorAll('input')) field.readOnly = false;
        } else {
          form.reset();
          button.textContent = '请重新打开工作台';
        }
        return;
      }
      form.reset();
    } catch {
      form.reset();
      button.textContent = '连接已中断';
      status.textContent = '请重新打开 OpenLabStock。如果出现登录页，请用刚设置的密码登录。';
      return;
    }
    // Use the normal login flow once. A failed request falls back to the sign-in screen.
    await fetch('/api/login', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'warehouse-admin', password })
    }).catch(() => null);
    location.replace('/');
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

async function firstPassword(shouldStop) {
  // Used for automated setup. The value is never persisted by the launcher.
  const supplied = process.env.OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD;
  if (supplied !== undefined) {
    if (supplied.length < 8 || supplied.length > 128) throw new Error('管理员密码须为 8–128 位。');
    return supplied;
  }
  if (noBrowser && !tray) throw new Error('首次启动请双击启动程序完成浏览器设置。');
  const token = randomBytes(32).toString('hex');
  const origin = new URL(url).origin;
  let accepted = false;
  return new Promise((resolve, reject) => {
    const setup = createServer(async (request, response) => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Connection', 'close');
      response.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'");
      const json = (status, body) => response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
      if (request.headers.host === `${host}:${port}` && request.method === 'GET' && request.url === '/favicon.ico') {
        const icon = await readFile(new URL('dist/favicon.ico', app)).catch(() => null);
        if (icon) return response.writeHead(200, { 'Content-Type': 'image/x-icon' }).end(icon);
      }
      if (request.headers.host !== `${host}:${port}` || request.url !== '/setup') return json(404, { error: '尚未完成设置。' });
      if (request.method === 'GET') return response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(setupPage);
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
        cancelSetup = reopen = undefined;
        // Release the listener but keep this authenticated POST open. Only let the
        // browser sign in after the real server is listening and the ledger is ready.
        setup.close();
        finishSetup = () => json(200, { ok: true });
        resolve(password);
      } catch {
        if (!response.headersSent) json(400, { error: '无法读取设置，请重新输入。' });
      }
    });
    setup.once('error', reject);
    setup.listen(port, host, () => {
      if (tray) {
        cancelSetup = () => {
          accepted = true;
          setup.close(() => process.exit(0));
          setup.closeAllConnections();
        };
        reopen = () => { if (!noBrowser) openBrowser(`${url}setup#${token}`); };
        if (shouldStop()) return cancelSetup();
      }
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

async function confirmRecovery(running) {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  let answer;
  try {
    if (running) console.log('OpenLabStock 正在运行。请先保存登记并通知其他使用者，确认后将安全停止本机服务。');
    console.log('将备份本机数据库，然后重置系统所有者密码并结束该账号的旧登录会话。');
    console.log('库存、流水和成员资料不会清空。临时密码只显示在这个窗口。');
    answer = await prompt.question('输入 Y 并按回车确认，直接回车取消：');
  } finally {
    prompt.close();
  }
  if (answer.trim().toUpperCase() !== 'Y') {
    console.log('已取消，未修改本机密码。');
    return false;
  }
  return true;
}

function tryLock(lock) {
  try {
    lock.exec('BEGIN EXCLUSIVE');
    return true;
  } catch (error) {
    if (error.errcode === 5) return false;
    throw error;
  }
}

function marker(file) {
  try { return readFileSync(file, 'utf8').trim(); }
  catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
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
    console.log('正在使用本机库存。');
    return databasePath;
  };
  if (process.argv.includes('--backup')) {
    if (!await initialized(select(workspace.status().active))) throw new Error('请先启动并初始化 OpenLabStock。');
    await import(new URL('scripts/backup.mjs', app));
    return;
  }
  await mkdir(base, { recursive: true });
  const lock = new DatabaseSync(path.join(base, 'launcher.sqlite'));
  const pidFile = path.join(base, 'launcher.pid');
  const stopFile = path.join(base, 'stop.request');
  const stopCompleteFile = path.join(base, 'stop.complete');
  let acquired = tryLock(lock);
  async function takeOver(pid) {
    if (marker(pidFile) !== pid || existsSync(stopCompleteFile)) throw new Error('运行状态已变化，请重新打开程序。');
    console.log('正在安全停止 OpenLabStock…');
    writeFileSync(stopFile, pid, { flag: 'wx' });
    for (let i = 0; i < 100; i++) {
      await delay(200);
      if (marker(stopCompleteFile) === pid && tryLock(lock)) {
        acquired = true;
        return;
      }
    }
    throw new Error('未确认安全停止。请从通知区退出便携版，安装版从开始菜单运行 Stop OpenLabStock，再重试。');
  }
  if (resetOwner) {
    try {
      const pid = acquired ? '' : marker(pidFile);
      if (!acquired && !/^[1-9]\d*$/.test(pid)) throw new Error('启动或恢复工具正在运行，请关闭其他恢复窗口后重试。');
      const slot = workspace.status().active;
      if (!await initialized(select(slot))) throw new Error('当前工作区没有已初始化的 OpenLabStock。');
      if (!await confirmRecovery(!acquired)) return;
      if (!acquired) await takeOver(pid);
      await checkPort();
      if (workspace.status().active !== slot || !await initialized(workspace.paths(slot).databasePath)) throw new Error('工作区已变化，请重新打开恢复工具。');
      await import(new URL('scripts/reset-owner-password.mjs', app));
      console.log('请重新启动 OpenLabStock，登录后立即修改临时密码。');
    } finally {
      lock.close();
    }
    return;
  }
  const appVersion = JSON.parse(await readFile(new URL('package.json', app), 'utf8')).version;
  const upgrade = process.argv.find(arg => arg.startsWith('--upgrade-from='));
  async function upgradeRunningVersion(upgrade) {
    const { compareReleaseVersions, releaseTuple } = await import(new URL('scripts/release-version.mjs', app));
    const [pid, previous, target] = upgrade.slice('--upgrade-from='.length).split(':');
    if (!tray || acquired || !process.argv.includes('--keep-existing') || !/^[1-9]\d*$/.test(pid)
        || marker(pidFile) !== pid || !releaseTuple(previous) || !releaseTuple(target)
        || compareReleaseVersions(appVersion, target) !== 0 || compareReleaseVersions(appVersion, previous) <= 0) {
      throw new Error('运行版本已变化，请重新打开新版便携程序。');
    }
    const { active, next } = workspace.status();
    if (next) throw new Error('已安排切换账本。请先重启旧版完成切换，再升级。');
    const checkPrevious = async () => {
      const health = await fetch(url + 'api/health', { redirect: 'error', signal: AbortSignal.timeout(3000) })
        .then(response => response.ok ? response.json() : null).catch(() => null);
      const current = workspace.status();
      if (!health?.ok || !releaseTuple(health.version) || compareReleaseVersions(health.version, previous) !== 0
          || current.active !== active || current.next || marker(pidFile) !== pid) {
        throw new Error('未能确认旧版服务和当前账本，请等旧版启动完成后重试。');
      }
    };
    await checkPrevious();
    if (!await initialized(select(active))) throw new Error('请先在旧版完成首次设置。');
    try {
      // Verifies integrity, foreign keys and balances and publishes the manifest before returning.
      await import(new URL('scripts/backup.mjs', app));
    } catch {
      throw new Error('备份没有完成，未退出旧版。请检查备份目录的可用空间和写入权限，再重试升级。');
    }
    await checkPrevious();
    await takeOver(pid);
    const current = workspace.status();
    if (current.active !== active || current.next || !await initialized(select(active))) {
      throw new Error('账本已变化，已暂停升级。请重新打开旧版核对账本。');
    }
  }
  if (upgrade) {
    try {
      await upgradeRunningVersion(upgrade);
    } catch (error) {
      // Drain the health request on Windows before unloading the runtime.
      lock.close();
      console.error(error.message);
      process.exitCode = 1;
      return;
    }
  }
  if (!acquired) throw new Error('OpenLabStock 已经启动或正在启动。请返回原窗口，切换版本前请先退出正在运行的程序。');
  await checkPort();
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
      cancelSetup?.();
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
    try {
      const target = marker(stopFile);
      if (!target) return;
      unlinkSync(stopFile);
      if (target !== 'stop' && target !== String(process.pid)) return;
    } catch { return; }
    void requestGracefulStop()?.catch((error) => {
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
  const openWarehouse = process.argv.includes('--warehouse');
  const start = workspace.prepareStart();
  const databasePath = select(start.slot);
  await mkdir(process.env.DATA_DIR, { recursive: true });
  const needsSetup = !await initialized(databasePath);
  if (needsSetup && start.slot === 'connected') throw new Error('未找到旧版库存，请先检查备份。');
  const browserIsSettingUp = needsSetup && process.env.OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD === undefined;
  if (tray) {
    // This pipe belongs to the current launcher. Never expose lifecycle controls over HTTP.
    const commands = createInterface({ input: process.stdin, terminal: false });
    const stop = () => { void requestGracefulStop()?.catch(() => process.exit(1)); };
    commands.on('line', command => {
      if (command === 'open') reopen?.();
      if (command === 'stop') stop();
    });
    commands.once('close', stop);
  }
  Object.assign(process.env, {
    NODE_ENV: 'production', HOST: host, PORT: String(port), APP_VERSION: appVersion,
    OPENLABSTOCK_PORTABLE: '1', WAREHOUSE_TERMINAL: '1',
    TRUST_PROXY: 'false', COOKIE_SECURE: 'false', HEALTH_DETAIL_TOKEN: token, INSTANCE_EXPIRES_AT: '',
    OPENLABSTOCK_WORKSPACE: start.slot,
    OPENLABSTOCK_SWITCH_BLOCKED: start.blocked ? '1' : '0',
    INITIAL_ADMIN_PASSWORD: needsSetup ? await firstPassword(() => stopRequestedBeforeReady) : '',
  });
  delete process.env.OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD;
  const serverRuntime = await import(new URL('server.mjs', app));
  stopServer = serverRuntime.shutdown;
  if (typeof stopServer !== 'function') throw new Error('The server does not expose its graceful shutdown hook.');
  if (stopRequestedBeforeReady) await requestGracefulStop();
  delete process.env.INITIAL_ADMIN_PASSWORD;
  await waitForApp(appVersion, token);
  start.commit();
  finishSetup?.();
  finishSetup = undefined;
  const openUrl = `${url}launch${openWarehouse ? '?warehouse=1' : ''}`;
  if (tray) {
    reopen = () => { if (!noBrowser) openBrowser(openUrl); };
    console.log('OPENLABSTOCK_READY');
  }
  console.log(`在浏览器打开 ${openUrl}。保持此窗口运行，按 Ctrl+C 停止服务。`);
  if (!browserIsSettingUp && !noBrowser) openBrowser(openUrl);
}

try {
  await main();
} catch (error) {
  console.error(error.name === 'AbortError' ? '已取消启动。' : error.message);
  process.exit(1);
}
