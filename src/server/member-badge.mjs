import { createHash, createHmac, randomUUID } from 'node:crypto';
import { verifyPassword } from '../../password.mjs';

export const memberBadgePath = '/api/member-badge';
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const digest = value => createHash('sha256').update(value).digest('hex');

export function requireBadgePassword(actor, currentPassword) {
  if (typeof currentPassword !== 'string' || !currentPassword || currentPassword.length > 128
    || !actor.salt || !actor.passwordHash || !verifyPassword(currentPassword, actor)) {
    throw fail(400, '当前密码不正确，请重新输入。');
  }
}

// The caller locks the signed-in account until the new row and audit event commit.
// An explicit revoke is a tombstone: viewing the code can never re-enable it.
export function ownMemberBadge({ actor, scope, key, row, input }) {
  if (!input || Object.keys(input).some(field => !['action', 'revision', 'currentPassword'].includes(field))) {
    throw fail(400, '只能操作自己的个人码。');
  }
  const { action } = input;
  const info = { name: actor.name, revision: row?.nonce ?? null,
    badgeStatus: !row ? 'ready' : row.hash ? 'active' : 'revoked' };
  if (action === 'status' || (action === 'view' && row && !row.hash)) return { result: info };
  if (!['view', 'replace', 'revoke'].includes(action)) throw fail(400, '请选择个人码操作。');
  if (action !== 'view') requireBadgePassword(actor, input.currentPassword);
  if (action !== 'view' && (!row || input.revision !== row.nonce)) {
    throw fail(409, '个人码已变化，请刷新后重试。');
  }
  if (action === 'revoke') {
    const nonce = randomUUID();
    return { result: { ...info, revision: nonce, badgeStatus: 'revoked' }, save: { nonce, hash: null }, audit: 'badge_revoke' };
  }
  const nonce = action === 'view' && row ? row.nonce : randomUUID();
  const code = 'OLS2' + createHmac('sha256', key).update(JSON.stringify(['member-badge-v1', scope, actor.id, nonce]))
    .digest('hex').slice(0, 32).toUpperCase();
  const hash = digest(code);
  if (action === 'view' && row && hash !== row.hash) {
    throw fail(409, '暂时无法显示原码。你可以换发新码，换发后旧码将失效。');
  }
  const result = { ...info, badgeStatus: 'active', code, revision: nonce };
  if (action === 'view' && row) return { result };
  return { result, save: { nonce, hash }, audit: row ? 'badge_replace' : 'badge_create' };
}
