import { createHash } from 'node:crypto';

export const managementPurpose = 'manage-members';
export const terminalMembersPath = '/api/warehouse/member-management';
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const named = ({ id, name }) => ({ id, name });

// This display-only projection is also applied on receipt. Never copy login
// fields into the offline directory or derive local permissions from it.
export function publicProfiles({ groups, tags, directory }) {
  return {
    groups: groups.map(group => ({ ...named(group), isDefault: Boolean(group.isDefault) })),
    tags: tags.map(named),
    directory: directory.filter(row => row.active !== false).map(row => ({
      ...named(row), role: row.role, isOwner: Boolean(row.isOwner), groupId: row.groupId,
      tagIds: row.tagIds ?? [], note: row.note ?? '',
    })),
  };
}

export function requireMemberAdmin(actor) {
  if (!actor || actor.active === false || !(actor.isOwner || actor.is_owner || actor.role === 'inventory')) throw fail(403, '请用系统管理员或库存管理员账号管理成员。');
}

// Keep the public directory intact. Account details are for the account
// holder and managers who may actually edit that account.
export function managementDirectory(members, actorId, role) {
  if (role === 'owner') return members;
  if (role !== 'inventory') return [];
  return members.flatMap(row => {
    if (row.id === actorId || row.role === 'member') return [row];
    const { username, lastLoginAt, ...profile } = row;
    return row.active ? [profile] : [];
  });
}

export function mayAssignRole(owner, role, target) {
  if (target?.isOwner || target?.is_owner) return owner && role === 'admin';
  if (role === 'viewer') return owner && target?.role === 'viewer';
  return role === 'member' || (owner && role === 'inventory');
}

export function memberCommand(input, { members, groups, tags }, viewerSupported = false, versions = []) {
  const ordered = rows => [...rows].sort((a, b) => a.id.localeCompare(b.id));
  const stable = ordered(members).map(({ lastLoginAt: _time, ...row }) => ({ ...row, tagIds: [...row.tagIds].sort() }));
  const revision = createHash('sha256').update(JSON.stringify([stable, ordered(groups), ordered(tags), versions])).digest('hex');
  const { method, path, body } = input ?? {};
  if (method === 'GET' && path === '/api/users') {
    return { list: { members, groups, tags, revision, viewerSupported } };
  }
  const allowed = typeof path === 'string' && (
    (method === 'POST' && (path === '/api/users' || /^\/api\/users\/[\w-]+\/reset-password$/.test(path)))
    || (method === 'PATCH' && /^\/api\/users\/[\w-]+(?:\/status)?$/.test(path))
    || (method === 'DELETE' && /^\/api\/users\/[\w-]+$/.test(path)));
  if (!allowed || (method !== 'DELETE' && (!body || typeof body !== 'object' || Array.isArray(body)))) {
    throw fail(400, '不支持该成员操作。');
  }
  if (input.revision !== revision) throw fail(409, '成员资料已变化，请刷新成员列表后再操作。');
  return { method, path, body: body ?? {} };
}
