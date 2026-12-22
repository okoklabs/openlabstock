import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readLatestBackupStatus } from './instance-health.mjs';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../../scripts/backup.mjs', import.meta.url));
const intervalMs = 15 * 60_000;

export function createPortableBackup({ dataDir, backupDir, enqueueMutation, canRun, now = Date.now }) {
  // Retention must never sweep user-created or pre-recovery snapshots.
  const directory = path.join(backupDir, 'automatic');
  let timer;
  let pending;
  let failed = false;
  let stopped = false;

  async function status() {
    const latest = await readLatestBackupStatus(directory, now());
    return { ...latest, failed, running: Boolean(pending) };
  }

  async function check() {
    const latest = await status();
    if (latest.status === 'ok' && latest.ageSeconds < 86400 && Date.parse(latest.createdAt) <= now()) {
      failed = false;
      return;
    }
    await enqueueMutation(async () => {
      if (stopped || !canRun()) return;
      await run(process.execPath, [script], {
        windowsHide: true,
        env: { DATA_DIR: dataDir, BACKUP_DIR: directory, BACKUP_RETENTION_DAYS: '14' },
      });
      failed = false;
    });
  }

  function tick() {
    if (stopped || !canRun()) return;
    pending ??= check().catch(() => {
      failed = true;
      console.error('自动备份失败，请检查磁盘空间和备份目录权限。稍后将自动重试。');
    }).finally(() => { pending = undefined; });
    return pending;
  }

  function start({ freshInstall = false } = {}) {
    if (timer || stopped) return;
    timer = setInterval(tick, intervalMs).unref();
    if (!freshInstall) void tick();
  }

  async function stop() {
    stopped = true;
    clearInterval(timer);
    await pending;
  }

  return { start, stop, status, tick };
}
