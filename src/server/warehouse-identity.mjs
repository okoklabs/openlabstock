import { createHash, createHmac } from 'node:crypto';
import { hashPassword, verifyPassword } from '../../password.mjs';

export const warehouseLoginPath = '/api/warehouse-sync/member-login';
export const offlineWindow = 24 * 60 * 60 * 1000;
const failure = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const ownerHelp = '请连接网络，用实验室账号登录一次。也可以刷卡或扫个人码。';
const unavailable = () => failure(503, '暂时无法核对实验室账号。请稍后重试，或刷卡、扫个人码。');
const upgradeRequired = () => failure(503, '当前库存服务器尚不支持实验室账号登录，请联系管理员更新库存服务器。需要领用时，可在仓库登记页使用已绑定的卡片。');

// A password change rotates the account's random salt. The device sees only
// an opaque change marker, never the salt, password verifier or login cookie.
export function memberVersion(deviceId, account) {
  return createHash('sha256').update(JSON.stringify([deviceId, account.id, account.username, account.salt])).digest('hex');
}

export function memberVersions(deviceId, accounts) {
  return Object.fromEntries(accounts.map(account => [account.id, memberVersion(deviceId, account)]));
}

export function checkMemberLogin(binding, account, input) {
  if (binding.deviceId !== input?.deviceId || binding.warehouseId !== input?.warehouseId) {
    throw failure(403, '请重新核对登记机配对。');
  }
  if (!account || !account.salt || !account.passwordHash || !validInput(input) ||
      !verifyPassword(input.password, account)) return null;
  return { version: 1, deviceId: binding.deviceId, warehouseId: binding.warehouseId,
    memberId: account.id, username: account.username, stamp: memberVersion(binding.deviceId, account) };
}

function validInput(input) {
  return typeof input?.username === 'string' && input.username.trim().length > 0 && input.username.length <= 120
    && typeof input.password === 'string' && input.password.length > 0 && input.password.length <= 128;
}

function proof(key, config, id, stamp, username, password) {
  return createHmac('sha256', key).update(JSON.stringify(['offline-login-v1', config.warehouseId, config.deviceId,
    id, stamp, username, password])).digest('hex');
}

export function activeGrant(grant, now = Date.now()) {
  return Boolean(grant && Number.isSafeInteger(grant.checkedAt) &&
    now >= grant.checkedAt && now - grant.checkedAt < offlineWindow);
}

function disconnected(error) {
  return error?.name === 'TimeoutError' || ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN',
    'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(error?.cause?.code);
}

// Runs outside the SQLite writer. Only a network outage permits offline use.
// HTTP errors, device rejection, certificate failures and redirects cannot do so.
export async function prepareMemberLogin(config, sync, input, readKey, workbench = false) {
  if (!validInput(input)) return { denied: true };
  const username = input.username.trim();
  const { deviceId, warehouseId } = config;
  const epoch = sync.accessEpoch();
  const url = new URL(warehouseLoginPath, config.destination);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) throw unavailable();
  let response;
  try {
    response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000),
      headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId, warehouseId, username, password: input.password, ...(workbench ? { badgeAccess: true, managementAccess: true } : {}) }) });
  } catch (error) {
    if (!disconnected(error)) throw unavailable();
    const grant = sync.findLogin(username);
    const key = await readKey(false);
    if (!key || !activeGrant(grant)) throw failure(503, ownerHelp);
    const { id, stamp } = grant;
    if (!verifyPassword(proof(key, config, id, stamp, username, input.password), grant)) return { denied: true };
    return { id, grant, offline: true, epoch };
  }
  if (!response.ok) {
    if (response.status === 401) {
      // A typo must not log someone else out on a shared computer.
      const grant = sync.findLogin(username);
      // 20261226-r1 sends unknown API paths through its workbench login guard.
      // Match only that legacy reply, never treat a rejection as an outage.
      if (!grant && !epoch && response.headers.get('content-type')?.includes('application/json')) {
        const legacy = await response.json().catch(() => null);
        if (legacy?.error === '请先登录') throw upgradeRequired();
      } else {
        await response.body?.cancel();
      }
      const key = grant && await readKey(false);
      const rejected = key && verifyPassword(proof(key, config, grant.id, grant.stamp, username, input.password), grant);
      return { denied: true, rejected: rejected ? grant : null };
    }
    await response.body?.cancel();
    if (response.status === 403) return { denied: true, revoked: true };
    if (response.status === 429) throw failure(429, '尝试次数过多，请稍后重试。');
    if (response.status === 404) throw upgradeRequired();
    throw unavailable();
  }
  const result = await response.json().catch(() => null);
  if (result?.version !== 1 || result.deviceId !== deviceId || result.warehouseId !== warehouseId ||
      typeof result.memberId !== 'string' || !result.memberId || !/^[a-f0-9]{64}$/.test(result.stamp) ||
      typeof result.username !== 'string' || result.username.toLowerCase() !== username.toLowerCase()) throw unavailable();
  const { memberId: id, stamp } = result;
  const key = await readKey(true);
  const checkedAt = Date.now();
  const grant = { id, username, stamp, checkedAt, expiresAt: checkedAt + offlineWindow,
    ...hashPassword(proof(key, config, id, stamp, username, input.password)) };
  return { id, grant, epoch, memberTicket: workbench ? result.memberTicket : undefined, badgeTicket: workbench ? result.badgeTicket : undefined, badgeUsername: result.username };
}

export function acceptMemberLogin(view, result) {
  const sync = view.warehouseSync;
  if (result.revoked) sync.reconcileLogins({});
  if (result.denied) {
    if (result.rejected) sync.forgetLogin(result.rejected);
    return null;
  }
  const { id, grant, offline, epoch } = result;
  const user = view.readActiveUser(id);
  if (!user || sync.isLocalSetupOwner(id) || epoch !== sync.accessEpoch()) {
    throw failure(409, '成员信息正在更新。请连接网络，稍后再试。');
  }
  if (offline) {
    const current = sync.loginFor(id);
    if (!activeGrant(current) || current.stamp !== grant.stamp || current.checkedAt !== grant.checkedAt) return null;
  } else {
    sync.rememberLogin(grant);
  }
  return user;
}
