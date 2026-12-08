import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { openPostgresStorage } from '../storage/postgres.mjs';
import { handleSharedPostgresRequest } from './shared-postgres-handler.mjs';
import { resolveSupabaseTeamAccess, resolveSupabaseTeamAccessBySlug, TEAM_SLUG } from './supabase-team-access.mjs';
import { hashPassword, verifyPassword } from '../../password.mjs';

const ENABLED = new Set(['1', 'true', 'yes']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHARED_HOST_SUFFIX = '.okklab.com';
const RESERVED_HOST_SLUGS = new Set([
  'admin', 'api', 'auth', 'billing', 'dashboard', 'docs', 'fine', 'gym', 'health', 'login',
  'media', 'okklab', 'page', 'preview', 'ready', 'settings', 'static', 'status', 'support',
  'team', 'teams', 'test', 'www',
]);

export class SharedPostgresRuntimeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SharedPostgresRuntimeError';
    this.code = code;
    this.statusCode = 500;
  }
}

function envValue(environment, key) {
  return String(environment?.[key] ?? '').trim();
}

function boundedProvisionInterval(environment) {
  const raw = envValue(environment, 'SHARED_POSTGRES_PROVISION_INTERVAL_MS');
  const value = raw ? Number(raw) : 30_000;
  if (!Number.isInteger(value) || value < 5_000 || value > 3_600_000) {
    throw new SharedPostgresRuntimeError(
      'PROVISION_INTERVAL_INVALID',
      'SHARED_POSTGRES_PROVISION_INTERVAL_MS 必须是 5000-3600000 之间的整数',
    );
  }
  return value;
}

function isEnabled(environment) {
  return ENABLED.has(envValue(environment, 'SHARED_POSTGRES_API').toLowerCase());
}

function localAuthMode(environment) {
  const value = envValue(environment, 'OKKLAB_LOCAL_AUTH_MODE').toLowerCase() || 'fine';
  if (!['fine', 'lab', 'either'].includes(value)) {
    throw new SharedPostgresRuntimeError(
      'LOCAL_AUTH_MODE_INVALID',
      'OKKLAB_LOCAL_AUTH_MODE 必须是 fine、lab 或 either',
    );
  }
  return value;
}

function localAuthCookieName(environment) {
  const value = envValue(environment, 'OKKLAB_LOCAL_AUTH_COOKIE') || '__Host-okk-lab-session';
  if (!value || value.length > 128 || /[=;\s]/u.test(value)) {
    throw new SharedPostgresRuntimeError('LOCAL_AUTH_COOKIE_INVALID', 'OKKLAB_LOCAL_AUTH_COOKIE 格式无效');
  }
  return value;
}

function headerValue(headers, name) {
  const wanted = String(name).toLowerCase();
  const key = Object.keys(headers ?? {}).find((candidate) => candidate.toLowerCase() === wanted);
  if (!key) return '';
  const value = headers[key];
  return Array.isArray(value) ? String(value[0] ?? '').trim() : String(value ?? '').trim();
}

function requestCookie(headers, name) {
  const raw = headerValue(headers, 'cookie');
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return '';
}

function localUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    name: row.name,
    note: row.note ?? '',
    role: row.role === 'owner' || row.is_owner ? 'admin' : row.role,
    groupId: row.group_id ?? row.groupId ?? '',
    tagIds: row.tag_ids ?? row.tagIds ?? [],
    active: row.active !== false,
    lastLoginAt: row.last_login_at ?? row.lastLoginAt ?? null,
    isOwner: Boolean(row.is_owner ?? row.isOwner),
  };
}

function localAccess(row) {
  return {
    team_status: 'active',
    membership_status: 'active',
    role: row?.is_owner ? 'owner' : (row?.role ?? 'member'),
    plan_key: 'pro',
    entitlement_status: 'active',
  };
}

export function resolveSharedTeamId(request, url = null) {
  const headers = request?.headers ?? {};
  const headerTeamId = headerValue(headers, 'x-okk-team-id');
  const parsedUrl = url instanceof URL ? url : new URL(String(request?.url ?? '/'), 'http://openlabstock.local');
  const queryTeamId = String(parsedUrl.searchParams.get('teamId') ?? parsedUrl.searchParams.get('team_id') ?? '').trim();
  if (headerTeamId && queryTeamId && headerTeamId !== queryTeamId) {
    throw Object.assign(new Error('请求中的团队标识不一致'), { statusCode: 400, code: 'TEAM_ID_MISMATCH' });
  }
  const teamId = headerTeamId || queryTeamId;
  if (!teamId) throw Object.assign(new Error('缺少团队标识'), { statusCode: 400, code: 'TEAM_ID_REQUIRED' });
  if (!UUID.test(teamId)) {
    throw Object.assign(new Error('团队标识必须是规范 UUID'), { statusCode: 400, code: 'TEAM_ID_INVALID' });
  }
  return teamId;
}

function selectorValue(headers, parsedUrl, headerName, ...queryNames) {
  const header = headerValue(headers, headerName).toLowerCase();
  const query = queryNames
    .map((name) => String(parsedUrl.searchParams.get(name) ?? '').trim().toLowerCase())
    .find(Boolean) ?? '';
  if (header && query && header !== query) {
    throw Object.assign(new Error('请求中的团队标识不一致'), { statusCode: 400, code: 'TEAM_SELECTOR_MISMATCH' });
  }
  return header || query;
}

/**
 * Read a team slug as an untrusted selector. This function deliberately does
 * not turn the slug into a tenant id. The authenticated resolver must do that
 * after verifying the actor's membership through Supabase.
 */
export function resolveSharedTeamSlug(request, url = null) {
  const headers = request?.headers ?? {};
  const parsedUrl = url instanceof URL ? url : new URL(String(request?.url ?? '/'), 'http://openlabstock.local');
  const teamSlug = selectorValue(headers, parsedUrl, 'x-okk-team-slug', 'teamSlug', 'team_slug');
  if (!teamSlug) throw Object.assign(new Error('缺少团队标识'), { statusCode: 400, code: 'TEAM_SLUG_REQUIRED' });
  if (!TEAM_SLUG.test(teamSlug)) {
    throw Object.assign(new Error('团队标识格式无效'), { statusCode: 400, code: 'TEAM_SLUG_INVALID' });
  }
  return teamSlug;
}

/**
 * Resolve a team slug from the original Host header for the shared wildcard
 * entry. Only one label directly below okklab.com is accepted. The root host,
 * deeper subdomains, foreign hosts, and platform labels stay out of tenant
 * routing. Header/query selectors remain the preferred explicit form.
 */
export function resolveSharedTeamSlugFromHost(request) {
  const host = headerValue(request?.headers ?? {}, 'host');
  if (!host || host.length > 253 || /[\u0000-\u0020/\\@]/u.test(host)) return '';
  let hostname;
  try {
    hostname = new URL(`https://${host}`).hostname.toLowerCase().replace(/\.$/u, '');
  } catch {
    return '';
  }
  if (!hostname.endsWith(SHARED_HOST_SUFFIX)) return '';
  const slug = hostname.slice(0, -SHARED_HOST_SUFFIX.length);
  if (slug.length < 3 || slug.includes('.') || !TEAM_SLUG.test(slug) || RESERVED_HOST_SLUGS.has(slug)) return '';
  return slug;
}

function requireConfiguration(environment, { storageProvided = false } = {}) {
  const jwtSecret = envValue(environment, 'SUPABASE_JWT_SECRET');
  if (!jwtSecret) throw new SharedPostgresRuntimeError('SUPABASE_JWT_SECRET_MISSING', 'SHARED_POSTGRES_API 需要配置 SUPABASE_JWT_SECRET');
  const production = envValue(environment, 'NODE_ENV').toLowerCase() === 'production';
  const issuer = envValue(environment, 'SUPABASE_JWT_ISSUER');
  const audience = envValue(environment, 'SUPABASE_JWT_AUDIENCE');
  if (production && (!issuer || !audience)) {
    throw new SharedPostgresRuntimeError(
      'JWT_BINDING_CONFIG_MISSING',
      '生产共享 API 需要配置 SUPABASE_JWT_ISSUER 和 SUPABASE_JWT_AUDIENCE',
    );
  }
  const connectionString = envValue(environment, 'DATABASE_URL') || envValue(environment, 'SUPABASE_DB_URL');
  const hasPgParts = ['PGHOST', 'PGPORT', 'PGUSER', 'PGDATABASE'].every((key) => envValue(environment, key));
  if (!connectionString && !hasPgParts && !storageProvided) {
    throw new SharedPostgresRuntimeError('POSTGRES_CONFIG_MISSING', 'SHARED_POSTGRES_API 需要配置 DATABASE_URL 或 PGHOST/PGPORT/PGUSER/PGDATABASE');
  }
  return { jwtSecret, issuer: issuer || undefined, audience: audience || undefined };
}

function validateStorage(storage) {
  if (!storage || typeof storage.withRead !== 'function' || typeof storage.withWrite !== 'function') {
    throw new SharedPostgresRuntimeError('POSTGRES_STORAGE_INVALID', '共享 PostgreSQL 存储适配器不可用');
  }
  return storage;
}

async function verifySharedContract(storage) {
  if (typeof storage.verifySharedContract !== 'function') return;
  await storage.verifySharedContract();
}

/**
 * Open the opt-in shared PostgreSQL HTTP runtime. The existing SQLite server
 * remains the default when SHARED_POSTGRES_API is unset.
 */
export async function openSharedPostgresRuntime({ env = process.env, storage = null, labAuth = null, checkFineSession } = {}) {
  if (!isEnabled(env)) return null;
  const configuration = requireConfiguration(env, { storageProvided: Boolean(storage) });
  const configuredLocalAuthMode = localAuthMode(env);
  const configuredLocalAuthCookie = localAuthCookieName(env);
  const postgres = validateStorage(storage ?? await openPostgresStorage({ env }));
  const configuredLabAuth = labAuth;
  await verifySharedContract(postgres);
  const resolveTeamAccess = ({ teamId, actorUserId }) => postgres.withRead({
    tenantId: teamId,
    actorUserId,
    requestId: randomUUID(),
    sourceIp: 'shared-team-access',
  }, (client) => resolveSupabaseTeamAccess({ client, teamId, actorUserId }));
  const resolveTeamIdFromSlug = async ({ teamSlug, actorUserId } = {}) => {
    const access = await postgres.withRead({
      tenantId: 'team-slug-resolution',
      actorUserId,
      requestId: randomUUID(),
      sourceIp: 'shared-team-slug',
    }, (client) => resolveSupabaseTeamAccessBySlug({ client, teamSlug, actorUserId }));
    const resolvedTeamId = String(access?.team_id ?? access?.teamId ?? '').trim();
    if (!UUID.test(resolvedTeamId)) {
      throw Object.assign(new Error('团队访问不可用'), { statusCode: 403, code: 'TEAM_ACCESS_DENIED' });
    }
    return resolvedTeamId;
  };
  const resolveAvailableLabTeamId = async ({ teamSlug } = {}) => {
    const hasAvailabilityLookup = typeof postgres.resolveLabTeamId === 'function';
    if (!hasAvailabilityLookup && typeof postgres.resolveLocalTeamId !== 'function') {
      throw Object.assign(new Error('本地团队账号解析不可用'), { statusCode: 503, code: 'LOCAL_AUTH_UNAVAILABLE' });
    }
    const resolvedTeamId = hasAvailabilityLookup
      ? await postgres.resolveLabTeamId({ teamSlug })
      : await postgres.resolveLocalTeamId(teamSlug);
    if (!UUID.test(String(resolvedTeamId ?? ''))) {
      throw Object.assign(new Error('团队工作台暂不可用，请联系团队负责人'), { statusCode: 403, code: 'TEAM_ACCESS_DENIED' });
    }
    return resolvedTeamId;
  };
  const resolveLabSession = async ({ token, teamId, teamSlug } = {}) => {
    if (typeof postgres.resolveLabSession !== 'function' && typeof postgres.resolveLocalSession !== 'function') {
      throw Object.assign(new Error('本地团队账号会话不可用'), { statusCode: 503, code: 'LOCAL_AUTH_UNAVAILABLE' });
    }
    const tokenHash = createHash('sha256').update(String(token)).digest();
    const account = typeof postgres.resolveLabSession === 'function'
      ? await postgres.resolveLabSession({ teamId, token, teamSlug })
      : await postgres.resolveLocalSession(teamId, tokenHash);
    if (!account) throw Object.assign(new Error('登录会话已失效，请重新登录'), { statusCode: 401, code: 'LAB_SESSION_INVALID' });
    return {
      actorUserId: account.actor_user_id ?? account.actorUserId ?? account.id,
      expiresAt: account.expires_at ?? account.expiresAt ?? new Date(Date.now() + 60_000).toISOString(),
      access: account.team_status || account.plan_key || account.entitlement_status
        ? account
        : localAccess(account),
    };
  };
  const localTeamForRequest = async ({ teamSlug, teamId } = {}) => {
    const resolved = teamId || await resolveAvailableLabTeamId({ teamSlug });
    if (!UUID.test(String(resolved ?? ''))) throw Object.assign(new Error('团队访问不可用'), { statusCode: 403, code: 'TEAM_ACCESS_DENIED' });
    return resolved;
  };
  const localLogin = async ({ teamSlug, teamId, username, password, sourceIp = '', userAgent = '' } = {}) => {
    const resolvedTeamId = await localTeamForRequest({ teamSlug, teamId });
    const account = await postgres.resolveLocalAccountForLogin(resolvedTeamId, username);
    if (!account || account.active === false || !account.salt || !account.password_hash) return null;
    if (!verifyPassword(String(password ?? ''), { salt: account.salt, passwordHash: account.password_hash })) return null;

    const token = randomBytes(32).toString('base64url');
    const maxAgeDays = Number(envValue(env, 'OKKLAB_LOCAL_SESSION_MAX_AGE_DAYS') || 15);
    const expiresAt = new Date(Date.now() + maxAgeDays * 86_400_000);
    const tokenHash = createHash('sha256').update(token).digest();
    const loggedInAccount = await postgres.completeLocalLogin(resolvedTeamId, account, tokenHash, {
      requestId: randomUUID(),
      sourceIp,
      userAgent,
      expiresAt: expiresAt.toISOString(),
    });
    if (!loggedInAccount) return null;
    return { teamId: resolvedTeamId, token, expiresAt, user: localUser(loggedInAccount) };
  };
  const localLogout = async ({ teamSlug, token } = {}) => {
    if (!token) return;
    // Revocation remains available after a team loses access to inventory.
    const teamId = await postgres.resolveLocalTeamId(teamSlug);
    if (!teamId) return;
    await postgres.revokeLocalSession(teamId, createHash('sha256').update(String(token)).digest());
  };
  const localAuthStatus = async ({ teamSlug, teamId, token } = {}) => {
    if (!token) return { authenticated: false, user: null };
    const resolvedTeamId = await localTeamForRequest({ teamSlug, teamId });
    const account = await postgres.resolveLocalSession(
      resolvedTeamId,
      createHash('sha256').update(String(token)).digest(),
      { touch: false },
    );
    return { authenticated: Boolean(account), user: account ? localUser(account) : null, teamId: resolvedTeamId };
  };
  const jwtOptions = {
    secret: configuration.jwtSecret,
    issuer: configuration.issuer,
    audience: configuration.audience,
    checkSession: checkFineSession,
  };
  const provisionerDisabled = ['0', 'false', 'no'].includes(
    envValue(env, 'SHARED_POSTGRES_PROVISIONER').toLowerCase(),
  );
  let provisionTimer = null;
  let provisionRunning = false;
  const provisionSharedTeams = async () => {
    if (provisionRunning || typeof postgres.provisionSharedTeams !== 'function') return null;
    provisionRunning = true;
    try {
      return await postgres.provisionSharedTeams(10);
    } finally {
      provisionRunning = false;
    }
  };
  if (!provisionerDisabled && typeof postgres.provisionSharedTeams === 'function') {
    const interval = boundedProvisionInterval(env);
    // The first pass makes a paid team available without waiting for the
    // periodic tick. Errors leave the queue intact and are retried later.
    try {
      await provisionSharedTeams();
    } catch {
      // Keep the API available while the worker retries after the next tick.
    }
    provisionTimer = setInterval(() => {
      provisionSharedTeams().catch(() => undefined);
    }, interval);
    provisionTimer.unref?.();
  }

  return Object.freeze({
    storage: postgres,
    jwtOptions,
    localAuthMode: configuredLocalAuthMode,
    localAuthCookieName: configuredLocalAuthCookie,
    resolveLabSession,
    localLogin,
    localLogout,
    localAuthStatus,
    resolveTeamId: resolveSharedTeamId,
    resolveTeamSlug: resolveSharedTeamSlug,
    resolveTeamSlugFromHost: resolveSharedTeamSlugFromHost,
    provisionSharedTeams,
    resolveTeamIdFromSlug,
    handle(request, { teamId, teamSlug, body = {}, trustProxy = false, authMode = configuredLocalAuthMode } = {}) {
      return handleSharedPostgresRequest({
        request,
        teamId,
        teamSlug,
        storage: postgres,
        resolveTeamAccess,
        resolveTeamIdFromSlug,
        jwtOptions,
        localAuthMode: authMode,
        localSessionCookieName: configuredLocalAuthCookie,
        resolveLabSession: configuredLabAuth?.resolveSession ?? resolveLabSession,
        resolveLabTeamId: configuredLabAuth?.resolveTeamId ?? resolveAvailableLabTeamId,
        body,
        trustProxy,
      });
    },
    async close() {
      if (provisionTimer) clearInterval(provisionTimer);
      if (typeof postgres.close === 'function') await postgres.close();
    },
  });
}

export { isEnabled };
