/**
 * Small HTTP boundary helpers shared by the server and regression tests.
 * They deliberately avoid throwing from malformed client-controlled headers.
 */

export function parseCookies(cookieHeader = '') {
  if (typeof cookieHeader !== 'string' || !cookieHeader) return {};
  const cookies = {};
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const rawKey = part.slice(0, separator).trim();
    const rawValue = part.slice(separator + 1).trim();
    const key = safeDecode(rawKey);
    const value = safeDecode(rawValue);
    if (!key || value == null) continue;
    cookies[key] = value;
  }
  return cookies;
}

export function declaredContentLength(request) {
  const raw = request?.headers?.['content-length'];
  if (raw == null || raw === '') return null;
  const value = String(raw).trim();
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

export function bodyByteLength(chunk) {
  return Buffer.isBuffer(chunk) || chunk instanceof Uint8Array
    ? chunk.byteLength
    : Buffer.byteLength(String(chunk));
}

/**
 * Check whether a Node HTTP response can still receive headers and a body.
 * The properties are intentionally optional so the helper also works with
 * small buffered-response fakes used by the API tests.
 */
export function responseCanWrite(response) {
  return Boolean(response)
    && response.headersSent !== true
    && response.writableEnded !== true
    && response.destroyed !== true
    && response.closed !== true
    && response.writable !== false;
}

/**
 * Decode one client-controlled URL path segment without allowing malformed
 * encodings or decoded control/path separators into route lookups.
 */
export function decodePathSegment(value) {
  try {
    const decoded = decodeURIComponent(String(value ?? ''));
    if (!decoded || /[\u0000-\u001f\u007f]/.test(decoded) || decoded.includes('/') || decoded.includes('\\')) {
      throw new Error('invalid path segment');
    }
    return decoded;
  } catch {
    throw Object.assign(new Error('请求路径无效'), { statusCode: 400 });
  }
}

/**
 * Parse the request target with an internal origin. The Host header is
 * client-controlled and must not be used as the URL parser's base.
 */
export function parseRequestUrl(request) {
  const rawTarget = typeof request?.url === 'string' && request.url ? request.url : '/';
  try {
    return new URL(rawTarget, 'http://openlabstock.invalid');
  } catch {
    throw Object.assign(new Error('请求路径无效'), { statusCode: 400 });
  }
}

export function rejectOversizedBody(request, maxBytes, message) {
  if (declaredContentLength(request) > maxBytes) {
    // Drain the request after replying so the keep-alive connection cannot be
    // left with unread bytes that belong to the rejected request.
    request.resume?.();
    throw Object.assign(new Error(message), { statusCode: 413 });
  }
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}
