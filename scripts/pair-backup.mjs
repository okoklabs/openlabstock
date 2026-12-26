import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { createBackupCopy } from '../src/server/backup-copy.mjs';

const [action, folder, ...extra] = process.argv.slice(2);
if (!process.env.DATA_DIR || !path.isAbsolute(process.env.DATA_DIR) || extra.length
  || !(action === '--disable' && !folder || action === '--offsite' && folder && path.isAbsolute(folder))) {
  throw new Error('停服后设置绝对路径 DATA_DIR，使用 --offsite 已挂载的受控异地目录 或 --disable。');
}
const data = process.env.DATA_DIR;
const backupDir = path.resolve(process.env.BACKUP_DIR ?? path.join(data, 'backups'));
const db = new DatabaseSync(path.join(data, 'labstock.sqlite'), { readOnly: true });
try {
  const owner = db.prepare("SELECT value FROM metadata WHERE key = 'owner_user_id'").get()?.value;
  if (!owner || !db.prepare("SELECT id FROM users WHERE id=? AND role='admin' AND active=1").get(owner)) {
    throw new Error('请先设置有效的账本所有者。');
  }
  const copy = createBackupCopy({ backupDir });
  await copy.configure(folder, owner, { offsite: true });
  console.log(folder ? '已绑定指定挂载目录。启动后请核对异地实际收到的副本和恢复时间。' : '已解除绑定，已有文件保留。');
} finally {
  db.close();
}
