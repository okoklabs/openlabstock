// Pure inventory policy shared by application and persistence adapters.
export const DEFAULT_EXPIRY_WARNING_DAYS = 30;
export const MAX_EXPIRY_WARNING_DAYS = 3650;
const DAY_MS = 86_400_000;

export function normalizeExpiryWarningDays(value, fallback = DEFAULT_EXPIRY_WARNING_DAYS) {
  const candidate = value === undefined || value === null || value === '' ? fallback : Number(value);
  if (!Number.isInteger(candidate) || candidate < 0 || candidate > MAX_EXPIRY_WARNING_DAYS) {
    throw new Error(`临期提醒天数必须是 0-${MAX_EXPIRY_WARNING_DAYS} 的整数`);
  }
  return candidate;
}

export function normalizeExpiryDate(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) throw new Error('有效期必须使用 YYYY-MM-DD 格式');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2000 || year > 9999) throw new Error('有效期年份应为 2000-9999');
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new Error('有效期日期无效');
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

export function inventoryExpiryInfo(expiryDate, nowMs = Date.now(), warningDays = DEFAULT_EXPIRY_WARNING_DAYS) {
  const normalized = normalizeExpiryDate(expiryDate);
  if (!normalized) return { status: 'none', daysRemaining: null, expiryDate: '' };
  const normalizedWarningDays = normalizeExpiryWarningDays(warningDays);
  const [year, month, day] = normalized.split('-').map(Number);
  const expiryEnd = Date.UTC(year, month - 1, day, 23, 59, 59, 999);
  const today = new Date(nowMs);
  const todayStart = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const expiryStart = Date.UTC(year, month - 1, day);
  const daysRemaining = Math.round((expiryStart - todayStart) / DAY_MS);
  const status = nowMs > expiryEnd
    ? 'expired'
    : daysRemaining <= normalizedWarningDays
      ? 'expiring'
      : 'normal';
  return { status, daysRemaining, expiryDate: normalized };
}
