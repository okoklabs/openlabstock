import { SupabaseContextError, resolveLabSessionStorageContext, resolveSupabaseStorageContext } from './supabase-context.mjs';
import { handlePostgresInventoryRequest } from './postgres-inventory-api.mjs';

function requestHeaders(request) {
  return request?.headers && typeof request.headers === 'object' ? request.headers : {};
}

function headerValue(headers, name) {
  const wanted = String(name).toLowerCase();
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === wanted);
  const value = key == null ? '' : headers[key];
  return Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '');
}

function sourceIp(request, headers, trustProxy) {
  if (trustProxy) {
    const forwarded = headerValue(headers, 'x-forwarded-for').split(',')[0].trim();
    if (forwarded) return forwarded;
  }
  return String(request?.socket?.remoteAddress ?? 'unknown');
}

function requestUrl(request) {
  const raw = String(request?.url ?? '/');
  try {
    return new URL(raw, 'http://openlabstock.local');
  } catch {
    const error = new Error('request URL is invalid');
    error.statusCode = 400;
    throw error;
  }
}

function bodyWithoutTenant(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const copy = { ...body };
  delete copy.teamId;
  delete copy.tenantId;
  return copy;
}

function safeError(error) {
  const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
  if (status >= 500) return { status: 500, body: { error: '共享库存服务暂时不可用' } };
  return { status, body: { error: String(error?.message ?? '请求无法处理') } };
}

/**
 * Compose Supabase bearer authentication, team access resolution, and the
 * shared PostgreSQL inventory controller for a Node HTTP request.
 *
 * `resolveTeamAccess` is supplied by the caller and should use the 0103
 * runtime resolver or an equivalent server-side query. The request body is
 * copied and its top-level tenant fields are removed before business code
 * receives it.
 */
export async function handleSharedPostgresRequest({
  request,
  teamId,
  teamSlug,
  storage,
  resolveTeamAccess,
  resolveTeamIdFromSlug,
  jwtOptions = {},
  localAuthMode = 'fine',
  localSessionCookieName = '__Host-okk-lab-session',
  resolveLabSession,
  resolveLabTeamId,
  body = {},
  trustProxy = false,
} = {}) {
  try {
    const headers = requestHeaders(request);
    const url = requestUrl(request);
    const localCookiePresent = headerValue(headers, 'cookie').split(';').some((part) => part.trimStart().startsWith(`${localSessionCookieName}=`));
    const useLocalSession = localAuthMode === 'lab' || (localAuthMode === 'either' && localCookiePresent);
    if (!useLocalSession && typeof resolveTeamAccess !== 'function') {
      const error = new SupabaseContextError('TEAM_ACCESS_RESOLVER_MISSING', 'team access resolver is required', 500);
      throw error;
    }
    if (teamSlug && useLocalSession && typeof resolveLabTeamId !== 'function') {
      const error = new SupabaseContextError('LAB_TEAM_RESOLVER_MISSING', 'Lab team resolver is required', 500);
      throw error;
    }
    if (teamSlug && !useLocalSession && typeof resolveTeamIdFromSlug !== 'function') {
      const error = new SupabaseContextError('TEAM_SLUG_RESOLVER_MISSING', 'team slug resolver is required', 500);
      throw error;
    }
    const contextResult = useLocalSession
      ? await resolveLabSessionStorageContext({
        headers,
        cookieName: localSessionCookieName,
        teamId,
        resolveTeamId: teamSlug
          ? () => {
            if (typeof resolveLabTeamId !== 'function') {
              throw new SupabaseContextError('LAB_TEAM_RESOLVER_MISSING', 'Lab team resolver is required', 500);
            }
            return resolveLabTeamId({ teamSlug });
          }
          : undefined,
        sourceIp: sourceIp(request, headers, trustProxy),
        requestId: headerValue(headers, 'x-request-id'),
        resolveSession: resolveLabSession
          ? ({ token, teamId: resolvedTeamId }) => resolveLabSession({ token, teamId: resolvedTeamId, teamSlug })
          : resolveLabSession,
      })
      : await resolveSupabaseStorageContext({
        ...jwtOptions,
        headers,
        teamId,
        resolveTeamId: teamSlug
          ? ({ actorUserId }) => resolveTeamIdFromSlug({ teamSlug, actorUserId })
          : undefined,
        sourceIp: sourceIp(request, headers, trustProxy),
        resolveTeamAccess,
      });
    return await handlePostgresInventoryRequest({
      method: String(request?.method ?? 'GET').toUpperCase(),
      path: url.pathname,
      query: url.searchParams,
      body: bodyWithoutTenant(body),
      context: {
        ...contextResult.context,
        // `either` deliberately marks the Fine fallback path so the shared
        // controller can restrict direct Fine access to the paid owner while
        // keeping the normal `fine` mode contract unchanged.
        authMode: !useLocalSession && localAuthMode === 'either' ? 'fine-owner' : contextResult.context.authMode,
        actorRole: contextResult.access.role,
      },
      storage,
    });
  } catch (error) {
    return safeError(error);
  }
}

