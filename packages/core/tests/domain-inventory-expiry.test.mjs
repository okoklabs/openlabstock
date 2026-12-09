import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_EXPIRY_WARNING_DAYS,
  inventoryExpiryInfo,
  normalizeExpiryDate,
  normalizeExpiryWarningDays,
} from '../src/domain/inventory/expiry.mjs';

test('expiry warning days apply the default and accept the configured bounds', () => {
  assert.equal(normalizeExpiryWarningDays(undefined), DEFAULT_EXPIRY_WARNING_DAYS);
  assert.equal(normalizeExpiryWarningDays(''), DEFAULT_EXPIRY_WARNING_DAYS);
  assert.equal(normalizeExpiryWarningDays(0), 0);
  assert.equal(normalizeExpiryWarningDays('3650'), 3650);
});

test('expiry warning days reject values outside the integer range', () => {
  for (const value of [-1, 3651, 1.5, 'not-a-number']) {
    assert.throws(() => normalizeExpiryWarningDays(value));
  }
});

test('expiry dates accept valid leap days and treat blank input as no date', () => {
  assert.equal(normalizeExpiryDate(' 2028-02-29 '), '2028-02-29');
  assert.equal(normalizeExpiryDate(''), '');
  assert.equal(normalizeExpiryDate(null), '');
});

test('expiry dates reject impossible dates and unsupported years', () => {
  for (const value of ['2027-02-29', '2026-13-01', '2026-04-31', '1999-12-31', '2026/01/01']) {
    assert.throws(() => normalizeExpiryDate(value));
  }
});

test('expiry status uses the configured threshold and the end of the expiry day', () => {
  const now = Date.UTC(2026, 0, 1, 12);
  assert.deepEqual(inventoryExpiryInfo('2026-01-31', now), {
    status: 'expiring', daysRemaining: 30, expiryDate: '2026-01-31',
  });
  assert.equal(inventoryExpiryInfo('2026-02-01', now).status, 'normal');
  assert.equal(inventoryExpiryInfo('2026-01-01', Date.UTC(2026, 0, 1, 12), 0).status, 'expiring');
  assert.equal(inventoryExpiryInfo('2026-01-01', Date.UTC(2026, 0, 1, 23, 59, 59, 999), 0).status, 'expiring');
  assert.equal(inventoryExpiryInfo('2026-01-01', Date.UTC(2026, 0, 2), 0).status, 'expired');
});

test('missing expiry dates remain explicitly untracked', () => {
  assert.deepEqual(inventoryExpiryInfo('', Date.UTC(2026, 0, 1)), {
    status: 'none', daysRemaining: null, expiryDate: '',
  });
});
