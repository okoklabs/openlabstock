import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import { warehouseMigrationPath } from './warehouse-sync.mjs';

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const error = (statusCode, message) => Object.assign(new Error(message), { statusCode });
export const migrationMaxBytes = 32 * 1024 * 1024;
export const migrationEncoding = 'gzip';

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
  const body = compressed ? await compress(data, { level: 1 }) : data;
  const response = await fetch(new URL(warehouseMigrationPath, config.destination), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000), body, headers,
  }).catch(() => null);
  if (response && !response.ok) {
    await response.body?.cancel();
    if (response.status === 413) throw error(413, '迁入数据超出服务器接收限制，请检查服务器和反向代理的上传限制。');
    if (response.status === 409) throw error(409, '迁入授权或库存校验未通过，请重新核对两端数据与迁入码。');
  }
  const result = response?.ok ? await response.json().catch(() => null) : null;
  if (result?.digest !== digest) throw error(409, '未收到迁入确认，请重新测试连接，核对服务器是否已收到数据。');
}
