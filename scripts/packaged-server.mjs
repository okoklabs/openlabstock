import { spawn } from 'node:child_process';
import path from 'node:path';

export async function waitForHealth(origin, child, output) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Packaged server exited early (${child.exitCode ?? child.signalCode})\n${output()}`);
    try {
      const response = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return response.json();
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Packaged server did not become healthy\n${output()}`);
}

export async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(resolve, 3_000).unref()),
  ]);
  if (child.exitCode === null && child.signalCode === null) {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGKILL');
    await exited;
  }
}

export function startPackagedServer({ temporaryRoot, applicationRoot = temporaryRoot, port, dataDir, password, warehouse = false }) {
  let logs = '';
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: applicationRoot,
    env: {
      // Do not inherit host instance settings, credentials or Node preload options.
      NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(port), DATA_DIR: dataDir,
      BACKUP_DIR: path.join(temporaryRoot, 'backups'), INITIAL_ADMIN_PASSWORD: password,
      SHARED_POSTGRES_API: '', TRUST_PROXY: '0', WAREHOUSE_SYNC_MODE: '',
      WAREHOUSE_TERMINAL: warehouse ? '1' : '0', OPENLABSTOCK_PORTABLE: '0',
      OPENLABSTOCK_SOURCE_COMMIT: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => { logs += chunk; });
  child.stderr.on('data', (chunk) => { logs += chunk; });
  return { child, output: () => logs };
}
