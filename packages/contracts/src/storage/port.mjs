/**
 * The asynchronous storage boundary shared by SQLite and hosted adapters.
 * This module has no database dependency and is safe to consume from an
 * application, request adapter, or test suite.
 */

const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class StorageContextError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StorageContextError';
    this.code = code;
    this.statusCode = code === 'TENANT_CONTEXT_MISMATCH' ? 403 : 400;
  }
}

function textField(value, field, { uuid = false } = {}) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new StorageContextError('INVALID_STORAGE_CONTEXT', `${field} is required`);
  }
  if (uuid && !REQUEST_ID.test(value)) {
    throw new StorageContextError('INVALID_STORAGE_CONTEXT', `${field} must be a UUID`);
  }
  return value;
}

/**
 * Resolve a tenant context once at the request boundary. A tenant supplied
 * by a URL, form, or host may be checked as a candidate, but it can never
 * replace the server-resolved context.
 */
export function validateStorageContext(context, { candidateTenantId } = {}) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) {
    throw new StorageContextError('INVALID_STORAGE_CONTEXT', 'storage context is required');
  }
  const resolved = Object.freeze({
    tenantId: textField(context.tenantId, 'tenantId'),
    actorUserId: textField(context.actorUserId, 'actorUserId'),
    requestId: textField(context.requestId, 'requestId', { uuid: true }),
    sourceIp: context.sourceIp == null || context.sourceIp === '' ? '' : textField(String(context.sourceIp), 'sourceIp'),
    supportGrantId: context.supportGrantId == null ? null : textField(String(context.supportGrantId), 'supportGrantId'),
    authMode: context.authMode == null ? 'fine' : textField(String(context.authMode), 'authMode'),
    actorRole: context.actorRole == null ? 'member' : textField(String(context.actorRole), 'actorRole'),
  });
  if (candidateTenantId != null && String(candidateTenantId) !== resolved.tenantId) {
    throw new StorageContextError('TENANT_CONTEXT_MISMATCH', 'tenant does not belong to this session');
  }
  return resolved;
}

export function assertStorageAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') throw new TypeError('Storage adapter is required');
  for (const method of ['withRead', 'withWrite', 'exportTenant', 'restoreTenant', 'healthCheck', 'close']) {
    if (typeof adapter[method] !== 'function') throw new TypeError(`Storage adapter is missing ${method}()`);
  }
  return adapter;
}
