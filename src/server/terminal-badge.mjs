import { managementPurpose } from './terminal-directory.mjs';
import { randomBytes } from 'node:crypto';
import { memberVersion, offlineWindow, warehouseLoginPath } from './warehouse-identity.mjs';

export const terminalBadgePath = '/api/warehouse/personal-code';
export const badgePurpose = 'view-member-code';
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const signIn = () => fail(403, '请联网后重新登录实验室工作台。');

// Server-side only. Neither end persists tickets, QR contents or passwords.
// An offline login and a kiosk identification never create a ticket.
function cache() {
  const entries = new Map();
  return {
    set(key, value) {
      if (entries.size >= 2048) entries.delete(entries.keys().next().value);
      entries.set(key, { ...value, expires: Date.now() + offlineWindow });
    },
    get(key) {
      const item = entries.get(key);
      if (!item || item.expires <= Date.now()) {
        entries.delete(key);
        throw signIn();
      }
      return item;
    },
    delete(key) { entries.delete(key); },
  };
}

const receiver = cache();
const terminal = cache();

export function issueBadgeTicket(identity, team, purpose = badgePurpose) {
  const ticket = randomBytes(32).toString('hex');
  const { deviceId, warehouseId, memberId, username, stamp } = identity;
  receiver.set(ticket, { deviceId, warehouseId, memberId, username, stamp, team, purpose });
  return ticket;
}

export function lookupBadgeTicket(input, team) {
  const grant = receiver.get(input.ticket);
  if (grant.purpose !== (input.purpose ?? badgePurpose) || grant.team !== team || grant.deviceId !== input.deviceId || grant.warehouseId !== input.warehouseId
    || grant.username !== input.username) throw signIn();
  return grant;
}

export function requireBadgeOwner(grant, actor) {
  if (!actor?.salt || actor.id !== grant.memberId || actor.username !== grant.username
    || memberVersion(grant.deviceId, actor) !== grant.stamp) throw signIn();
}

export function rememberBadgeTicket(sessionId, prepared) {
  const result = prepared?.result;
  if (result?.offline || !result?.grant || !/^[0-9a-f]{64}$/.test(result.badgeTicket ?? '')) return;
  terminal.set(sessionId, { config: prepared.config, memberId: result.id,
    username: result.badgeUsername, memberTicket: result.memberTicket, ticket: result.badgeTicket });
}

export function forgetBadgeTicket(sessionId) {
  terminal.delete(sessionId);
}

export async function fetchTerminalMembers(sessionId, actor, config, command) {
  const expired = () => fail(403, command?.resource === 'equipment' ? '请联网后重新登录实验室账号，再查找设备。' : '请联网后重新登录实验室管理员账号。');
  let grant;
  try { grant = terminal.get(sessionId); } catch { throw expired(); }
  if (!actor || grant.memberId !== actor.id || grant.config !== config || !grant.memberTicket) throw expired();
  const { deviceId, warehouseId, destination } = config;
  const url = new URL(warehouseLoginPath, destination);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) throw expired();
  let response, payload;
  try {
    response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId, warehouseId, username: grant.username, ticket: grant.memberTicket,
        purpose: managementPurpose, command }) });
    payload = await response.json();
  } catch {
    throw fail(503, command?.method === 'GET' ? '暂时无法连接实验室，请联网后刷新。' : '未收到服务器确认，请联网后刷新并核对结果。');
  }
  if (terminal.get(sessionId) !== grant) throw expired();
  if (response.status === 401) throw expired();
  if (!response.ok) throw fail(response.status, payload?.error || '成员管理暂不可用。');
  return payload;
}

export async function fetchTerminalBadge(sessionId, actor, config) {
  const grant = terminal.get(sessionId);
  if (!actor || grant.memberId !== actor.id || grant.config !== config) throw signIn();
  const { deviceId, warehouseId, destination } = config;
  const url = new URL(warehouseLoginPath, destination);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) throw signIn();
  let response;
  try {
    response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId, warehouseId, username: grant.username, ticket: grant.ticket, purpose: badgePurpose }) });
  } catch {
    throw fail(503, '查看个人码需要联网。网络恢复后请重试，已保存的个人码仍可用于登记。');
  }
  if ([401, 403].includes(response.status)) throw signIn();
  if (!response.ok) throw fail(503, '暂时无法获取个人码，请在实验室网页查看。');
  const result = await response.json().catch(() => null);
  if (result?.memberId !== actor.id || terminal.get(sessionId) !== grant) throw signIn();
  if (result.badgeStatus === 'revoked') throw fail(409, '个人码已作废，请在实验室网页换发。');
  if (!/^OLS2[A-F0-9]{32}$/.test(result.code ?? '')) throw fail(503, '暂时无法显示个人码，请在实验室网页查看。');
  return { code: result.code };
}
