import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Keep the redisplay key outside SQLite: a database export alone cannot mint QR codes.
// This file stays in the local data directory across application upgrades.
export function warehouseBadgeKey(dataDir) {
  const file = path.join(dataDir, 'warehouse-badge.key');
  return async function readBadgeKey(create = false) {
    try {
      const key = await readFile(file);
      if (key.length !== 32) {
        if (!create) return null;
        throw Object.assign(new Error('本机的个人码密钥文件不完整，请先从安全备份恢复密钥。'), { statusCode: 503 });
      }
      return key;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!create) return null;
    }
    const key = randomBytes(32);
    await writeFile(file, key, { flag: 'wx', mode: 0o600, flush: true });
    return key;
  };
}
