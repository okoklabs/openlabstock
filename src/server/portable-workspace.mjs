import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const other = (slot) => slot === 'local' ? 'connected' : 'local';

// Only these two slots are valid. Never accept a directory from an HTTP client.
export function portableWorkspace(base) {
  const file = path.join(base, 'workspace.json');
  function paths(slot) {
    if (!['local', 'connected'].includes(slot)) throw new Error('本机工作区选择无效。');
    const root = slot === 'local' ? base : path.join(base, 'connected');
    const dataDir = path.join(root, 'data');
    return { dataDir, backupDir: path.join(root, 'backups'), databasePath: path.join(dataDir, 'labstock.sqlite') };
  }

  function read() {
    let raw;
    try { raw = readFileSync(file, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return { active: 'local', next: null };
      throw error;
    }
    const { active, next } = JSON.parse(raw);
    paths(active);
    if (next !== null && next !== other(active)) throw new Error('下次启动的工作区无效。');
    return { active, next };
  }

  function save(active, next) {
    const temp = file + '.' + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify({ active, next }), { flag: 'wx', mode: 0o600 });
      renameSync(temp, file);
    } finally { rmSync(temp, { force: true }); }
  }

  function status() {
    const { active, next } = read();
    return { active, next, hasSecondary: existsSync(paths('connected').databasePath) };
  }

  function schedule(active, next) {
    if (read().active !== active || (next !== null && next !== other(active))) {
      throw Object.assign(new Error('工作区已变化，请重新打开设置。'), { statusCode: 409 });
    }
    save(active, next);
  }

  // Only the launcher holding the shared exclusive lock may consume a request.
  // If setup is abandoned, a restart returns to the previous known-good ledger.
  function prepareStart() {
    const { active, next } = read();
    if (!next) return { slot: active, commit() {} };
    save(active, null);
    const source = new DatabaseSync(paths(active).databasePath, { readOnly: true });
    try {
      if (source.prepare("SELECT 1 FROM warehouse_sync_outbox WHERE state <> 'applied' LIMIT 1").get()) {
        return { slot: active, blocked: true, commit() {} };
      }
    } finally { source.close(); }
    return { slot: next, commit() { save(next, null); } };
  }

  return { paths, status, schedule, prepareStart };
}
