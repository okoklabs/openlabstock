import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const other = (slot) => slot === 'local' ? 'connected' : 'local';

// Only these two slots are valid. Never accept a directory from an HTTP client.
export function portableWorkspace(base) {
  const file = path.join(base, 'workspace.json');
  const startupFile = path.join(base, 'startup.json');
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

  function saveJson(target, value) {
    const temp = target + '.' + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
      renameSync(temp, target);
    } finally { rmSync(temp, { force: true }); }
  }

  function save(active, next) {
    saveJson(file, { active, next });
  }

  // A display preference must never switch ledgers or prevent startup.
  function startupPage() {
    try {
      if (JSON.parse(readFileSync(startupFile, 'utf8')).page === 'warehouse') return 'warehouse';
    } catch { /* Missing or unreadable preferences use the workbench. */ }
    return 'workbench';
  }

  function setStartupPage(page) {
    if (page !== 'warehouse' && page !== 'workbench') {
      throw Object.assign(new Error('请选择工作台或仓库登记。'), { statusCode: 400 });
    }
    saveJson(startupFile, { page });
  }

  function status() {
    const { active, next } = read();
    return { active, next, hasSecondary: existsSync(paths('connected').databasePath) };
  }

  function schedule(active, next) {
    if (next !== null && (!existsSync(paths('connected').databasePath) || !existsSync(paths('local').databasePath))) {
      throw Object.assign(new Error('连接服务器不需要切换数据。请在当前库存中开启同步。'), { statusCode: 409 });
    }
    if (read().active !== active || (next !== null && next !== other(active))) {
      throw Object.assign(new Error('工作区已变化，请重新打开设置。'), { statusCode: 409 });
    }
    save(active, next);
  }

  // Only the launcher holding the shared exclusive lock may consume a request.
  // If setup is abandoned, a restart returns to the previous known-good ledger.
  function prepareStart() {
    const { active, next } = read();
    if (!existsSync(paths(active).databasePath) && (active === 'connected' || existsSync(paths('connected').databasePath))) {
      throw new Error('未找到原有库存文件。请检查数据目录或从备份恢复。');
    }
    if (!next) return { slot: active, commit() {} };
    // Older versions scheduled a new database on restart. Never create it.
    if (!existsSync(paths(next).databasePath)) {
      save(active, null);
      return { slot: active, commit() {} };
    }
    save(active, null);
    const source = new DatabaseSync(paths(active).databasePath, { readOnly: true });
    try {
      if (source.prepare("SELECT 1 FROM warehouse_sync_outbox WHERE state <> 'applied' LIMIT 1").get()) {
        return { slot: active, blocked: true, commit() {} };
      }
    } finally { source.close(); }
    return { slot: next, commit() { save(next, null); } };
  }

  return { paths, status, schedule, prepareStart, startupPage, setStartupPage };
}
