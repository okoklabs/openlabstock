import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import { createHash } from 'node:crypto';
import { warehouseMigrationPath, validSetupBaseline } from './warehouse-sync.mjs';
import { hasMigrationFields } from '../../packages/contracts/src/warehouse/migration.mjs';
import { checkMigrationBalances } from '../../packages/core/src/domain/inventory/migration.mjs';

const compress = promisify(gzip);
export const compressTransfer = data => compress(data, { level: 1 });
const decompress = promisify(gunzip);
const error = (statusCode, message) => Object.assign(new Error(message), { statusCode });
export const migrationMaxBytes = 32 * 1024 * 1024;
export const migrationEncoding = 'gzip';

export function validateMigration(snapshot) {
  if (!hasMigrationFields(snapshot) || !validSetupBaseline(snapshot.baseline)
    || !snapshot.baseline.members.length || snapshot.baseline.groups.filter(row => row.is_default === 1).length !== 1
    || createHash('sha256').update(JSON.stringify([snapshot.baseline, snapshot.history])).digest('hex') !== snapshot.digest) {
    throw error(400, '迁入数据不完整或含有不支持的字段。');
  }
  checkMigrationBalances(snapshot.baseline, snapshot.history);
  return snapshot;
}

export function serializeMigration(snapshot, encoding, legacyLimit) {
  const data = JSON.stringify(snapshot);
  const bytes = Buffer.byteLength(data);
  if (bytes > migrationMaxBytes) throw error(413, '迁入数据超过 32 MiB，未更改库存。');
  if (bytes > legacyLimit && encoding !== migrationEncoding) {
    throw error(413, '服务器不支持大批量迁入，请先升级服务器。');
  }
  return data;
}

export async function decodeMigration(buffer, maxBytes = migrationMaxBytes) {
  let decoded;
  try {
    decoded = await decompress(buffer, { maxOutputLength: maxBytes });
  } catch (cause) {
    if (cause.code === 'ERR_BUFFER_TOO_LARGE') throw error(413, '解压后的迁入数据超过大小限制。');
    throw error(400, '迁入数据不完整，请重新测试连接。');
  }
  try {
    return JSON.parse(decoded.toString('utf8'));
  } catch {
    throw error(400, '无法读取迁入数据。');
  }
}

export async function sendMigration(config, data, encoding, digest) {
  const headers = {
    Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json',
    'X-Migration-Ticket': config.migrationTicket,
  };
  const compressed = encoding === migrationEncoding;
  if (compressed) headers['Content-Encoding'] = migrationEncoding;
  const body = compressed ? await compressTransfer(data) : data;
  const response = await fetch(new URL(warehouseMigrationPath, config.destination), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000), body, headers,
  }).catch(() => null);
  if (response && !response.ok) {
    await response.body?.cancel();
    if (response.status === 404) throw error(409, '服务器未启用首次迁入。请联系服务器管理员，本机库存已保留。');
    if ([401, 403].includes(response.status)) throw error(409, '迁入授权无效，请在服务器重新生成迁入码。');
    if (response.status === 413) throw error(413, '迁入数据超出服务器接收限制，请检查服务器和反向代理的上传限制。');
    if (response.status === 409) throw error(409, '迁入授权或库存校验未通过，请重新核对两端数据与迁入码。');
  }
  const result = response?.ok ? await response.json().catch(() => null) : null;
  if (result?.digest !== digest) throw error(409, '未收到迁入确认，请重新测试连接，核对服务器是否已收到数据。');
}
