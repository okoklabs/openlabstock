import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rename } from 'node:fs/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readLatestBackupStatus } from './instance-health.mjs';
import { createBackupCopy } from './backup-copy.mjs';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../../scripts/backup.mjs', import.meta.url));
const intervalMs = 15 * 60_000;

export function createPortableBackup({ dataDir, backupDir, enqueueMutation, canRun, isActiveOwner, now = Date.now }) {
  const copy = createBackupCopy({ backupDir, isActiveOwner });
  let changing = false;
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

  function tick(verify = false) {
    if (stopped || changing || !canRun()) return;
    pending ??= check().then(async () => {
      if (!stopped && canRun()) await copy.sync(await readLatestBackupStatus(directory, now(), { includeFilename: true }), verify);
    }).catch(() => {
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

  async function configureCopy(folder, owner) {
    if (changing || stopped) throw new Error('Busy');
    changing = true;
    try {
      await pending;
      if (stopped || !canRun() || !isActiveOwner(owner)) throw new Error('Owner changed');
      await copy.configure(folder, owner);
    } finally { changing = false; }
    if (folder) await tick();
  }

  // Called inside the restore writer only after maintenance has drained pending work.
  async function archiveBeforeSwitch() {
    if (changing || pending || canRun()) throw new Error('自动备份仍在运行');
    const archive = path.join(backupDir, 'pre-restore-automatic-' + randomUUID());
    let moved = false;
    try {
      await rename(directory, archive);
      moved = true;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    try {
      await copy.configure(null);
    } catch (error) {
      if (moved) await rename(archive, directory);
      throw error;
    }
    failed = false;
  }

  return { start, stop, status, tick, configureCopy, copyStatus: copy.status,
    drain: () => pending, archiveBeforeSwitch };
}
