const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TEAM_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ROLES = new Set(['owner', 'admin', 'inventory', 'member', 'viewer']);
const ACTIVE_STATUS = new Set(['active']);

export class SupabaseTeamAccessError extends Error {
  constructor(code, message, statusCode = 500) {
    super(message);
    this.name = 'SupabaseTeamAccessError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function requireUuid(value, field) {
  const result = String(value ?? '').trim();
  if (!UUID.test(result)) {
    throw new SupabaseTeamAccessError('TEAM_ACCESS_ARGUMENT_INVALID', `${field} is invalid`, 400);
  }
  return result;
}

function requireSlug(value, field = 'teamSlug') {
  const result = String(value ?? '').trim().toLowerCase();
  if (!TEAM_SLUG.test(result)) {
    throw new SupabaseTeamAccessError('TEAM_ACCESS_ARGUMENT_INVALID', `${field} is invalid`, 400);
  }
  return result;
}

function decodeAccess(value) {
  if (value == null) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      throw new SupabaseTeamAccessError('TEAM_ACCESS_RESPONSE_INVALID', 'team access response is invalid', 500);
    }
  }
  return value;
}

function normalizeAccess(value, teamId) {
  const access = decodeAccess(value);
  if (!access || typeof access !== 'object' || Array.isArray(access) || Object.keys(access).length === 0) return null;

  const returnedTeamId = String(access.team_id ?? access.teamId ?? '').trim();
  const role = String(access.role ?? '').trim().toLowerCase();
  const teamStatus = String(access.team_status ?? access.teamStatus ?? '').trim().toLowerCase();
  const membershipStatus = String(access.membership_status ?? access.membershipStatus ?? '').trim().toLowerCase();
  if (returnedTeamId !== teamId || !ROLES.has(role)
    || !ACTIVE_STATUS.has(teamStatus) || !ACTIVE_STATUS.has(membershipStatus)) {
    throw new SupabaseTeamAccessError('TEAM_ACCESS_RESPONSE_INVALID', 'team access response is inconsistent', 403);
  }
  return access;
}

/**
 * Resolve access through the 0103 runtime-only SECURITY DEFINER function.
 * The caller must pass a dedicated database client. Browser roles and
 * service_role never reach this function.
 */
export async function resolveSupabaseTeamAccess({ client, teamId, actorUserId } = {}) {
  if (!client || typeof client.query !== 'function') {
    throw new SupabaseTeamAccessError('TEAM_ACCESS_CLIENT_INVALID', 'team access database client is required', 500);
  }
  const resolvedTeamId = requireUuid(teamId, 'teamId');
  const resolvedActorUserId = requireUuid(actorUserId, 'actorUserId');
  let result;
  try {
    result = await client.query(
      'select private.okklab_runtime_team_access($1::uuid, $2::uuid) as access',
      [resolvedTeamId, resolvedActorUserId],
    );
  } catch {
    throw new SupabaseTeamAccessError('TEAM_ACCESS_LOOKUP_FAILED', 'team access lookup failed', 503);
  }
  try {
    return normalizeAccess(result?.rows?.[0]?.access, resolvedTeamId);
  } catch (error) {
    if (error instanceof SupabaseTeamAccessError) throw error;
    throw new SupabaseTeamAccessError('TEAM_ACCESS_RESPONSE_INVALID', 'team access response is invalid', 500);
  }
}

/**
 * Resolve access from a public team slug after the caller has authenticated
 * the actor. The database function performs the slug lookup and membership
 * check in one security-definer call, so a slug can never select a tenant
 * before the actor's access is known.
 */
export async function resolveSupabaseTeamAccessBySlug({ client, teamSlug, actorUserId } = {}) {
  if (!client || typeof client.query !== 'function') {
    throw new SupabaseTeamAccessError('TEAM_ACCESS_CLIENT_INVALID', 'team access database client is required', 500);
  }
  const resolvedSlug = requireSlug(teamSlug);
  const resolvedActorUserId = requireUuid(actorUserId, 'actorUserId');
  let result;
  try {
    result = await client.query(
      'select private.okklab_runtime_team_access_by_slug($1::text, $2::uuid) as access',
      [resolvedSlug, resolvedActorUserId],
    );
  } catch {
    throw new SupabaseTeamAccessError('TEAM_ACCESS_LOOKUP_FAILED', 'team access lookup failed', 503);
  }
  try {
    const access = decodeAccess(result?.rows?.[0]?.access);
    if (!access || typeof access !== 'object' || Array.isArray(access) || Object.keys(access).length === 0) return null;
    const returnedTeamId = requireUuid(access.team_id ?? access.teamId, 'team_id');
    return normalizeAccess(access, returnedTeamId);
  } catch (error) {
    if (error instanceof SupabaseTeamAccessError) throw error;
    throw new SupabaseTeamAccessError('TEAM_ACCESS_RESPONSE_INVALID', 'team access response is invalid', 500);
  }
}

export { UUID, TEAM_SLUG, requireSlug };
