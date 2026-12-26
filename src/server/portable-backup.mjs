import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { readLatestBackupStatus } from './instance-health.mjs';
import { createBackupCopy } from './backup-copy.mjs';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../../scripts/backup.mjs', import.meta.url));
const restore = fileURLToPath(new URL('../../scripts/restore-backup.mjs', import.meta.url));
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
  const receipt = path.join(backupDir, 'recovery-check.json');
  let issue = '';
  let checkedThisRun = false;

  async function lastCheck(location) {
    try {
      const saved = JSON.parse(await readFile(receipt, 'utf8'));
      const time = Date.parse(saved.verifiedAt);
      if (saved.location === location && time <= now() && Date.parse(saved.verifiedSnapshotAt) <= time
        && /^[A-F0-9]{64}$/.test(saved.sha256)) return saved;
    } catch { /* A missing or unreadable receipt requires another restore. */ }
    return {};
  }

  async function protection(owner) {
    const latest = await status();
    const target = await copy.status();
    const kind = !target ? 'local' : target.offsite ? 'offsite' : 'folder';
    const location = target ? target.directory : directory;
    const saved = location ? await lastCheck(location) : {};
    const current = saved.verifiedSnapshotAt === latest.createdAt && saved.sha256 === latest.sha256;
    const stale = latest.ageSeconds > 26 * 3600 || now() - Date.parse(saved.verifiedAt) > 26 * 3600000;
    const problem = failed ? 'backup' : target?.failure || issue ||
      (latest.status === 'missing' && !saved.verifiedAt ? 'missing' :
        latest.status !== 'ok' || Date.parse(latest.createdAt) > now() ? 'backup' :
        stale ? 'stale' : !current || (target && target.latest !== latest.createdAt) ? 'unchecked' : '');
    return {
      kind, observedAt: new Date(now()).toISOString(), running: Boolean(pending), canRetry: owner,
      location: owner && location ? location : ({ local: '本机备份目录', offsite: '指定异地挂载目录', folder: '其他目录' })[kind],
      snapshotAt: latest.status === 'ok' ? latest.createdAt : null, copyAt: target?.latest,
      verifiedAt: saved.verifiedAt, verifiedSnapshotAt: saved.verifiedSnapshotAt, issue: problem,
      warehouseRecovery: current && saved.warehouseRecovery === true,
    };
  }

  async function verifySnapshot(snapshot, force) {
    const external = await copy.sync(snapshot, force);
    const target = await copy.status();
    if (target && !external) {
      const failure = target.failure || 'copy';
      if (issue !== failure) console.error('自动备份副本未送达，请在数据保护中检查存储位置。');
      issue = failure;
      return;
    }
    const location = target?.directory ?? directory;
    const saved = await lastCheck(location);
    if (!force && checkedThisRun && !issue && saved.sha256 === snapshot.sha256 && saved.verifiedSnapshotAt === snapshot.createdAt
      && now() - Date.parse(saved.verifiedAt) < 86400000) return;
    const file = external ?? path.join(directory, snapshot.filename);
    const temp = receipt + '.' + randomUUID();
    try {
      // --check restores an independent copy, clears sessions and opens it again.
      const { stdout } = await run(process.execPath, [restore, file, '--check'], {
        windowsHide: true, env: { TEMP: tmpdir(), TMPDIR: tmpdir(), OPENLABSTOCK_EXPECTED_BACKUP_SHA256: snapshot.sha256 },
      });
      const { warehouseRecovery } = JSON.parse(stdout);
      if (typeof warehouseRecovery !== 'boolean') throw new Error('无法识别备份检查结果');
      await writeFile(temp, JSON.stringify({ location, sha256: snapshot.sha256, warehouseRecovery,
        verifiedSnapshotAt: snapshot.createdAt, verifiedAt: new Date(now()).toISOString() }),
        { mode: 0o600, flag: 'wx' });
      await rename(temp, receipt);
      checkedThisRun = true;
      issue = '';
    } catch {
      if (issue !== 'verify') console.error('自动恢复验证失败，请保留原文件并检查备份清单及临时目录。');
      issue = 'verify';
    } finally {
      await unlink(temp).catch(() => {});
    }
  }

  async function status() {
    const latest = await readLatestBackupStatus(directory, now());
    return { ...latest, failed, running: Boolean(pending) };
  }

  async function check(forceSnapshot) {
    const latest = await status();
    if (!forceSnapshot && latest.status === 'ok' && latest.ageSeconds < 86400 && Date.parse(latest.createdAt) <= now()) {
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

  function tick(verify = false, forceSnapshot = false) {
    if (stopped || changing || !canRun()) return;
    pending ??= check(forceSnapshot).then(async () => {
      if (stopped || !canRun()) return;
      const snapshot = await readLatestBackupStatus(directory, now(), { includeFilename: true });
      if (snapshot.status !== 'ok' || Date.parse(snapshot.createdAt) > now()) throw new Error();
      await verifySnapshot(snapshot, verify);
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

  async function configureCopy(folder, owner, options) {
    if (changing || stopped) throw new Error('Busy');
    changing = true;
    try {
      await pending;
      if (stopped || !canRun() || !isActiveOwner(owner)) throw new Error('Owner changed');
      await copy.configure(folder, owner, options);
      issue = '';
    } finally { changing = false; }
    await tick(true);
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
      await unlink(receipt).catch(error => { if (error.code !== 'ENOENT') throw error; });
      await copy.configure(null);
      issue = '';
    } catch (error) {
      if (moved) await rename(archive, directory);
      throw error;
    }
    failed = false;
  }

  return { start, stop, status, tick, protection, configureCopy, copyStatus: copy.status,
    drain: () => pending, archiveBeforeSwitch };
}
