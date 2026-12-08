import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeFixture,
  parseArgs,
  runBenchmark,
  summarize,
} from '../scripts/benchmark-multitenant.mjs';

const fixture = {
  baseUrl: 'http://127.0.0.1:4388',
  tenants: [
    { tenantId: 'team-a', token: 'test-token-a', materialIds: ['material-a'] },
    { tenantId: 'team-b', token: 'test-token-b', materialIds: ['material-b'] },
  ],
};

test('multitenant benchmark validates safe defaults and parses duration', () => {
  const options = parseArgs(['--fixture', 'fixture.json', '--tenants=2', '--duration=30s', '--once']);
  assert.equal(options.fixturePath, 'fixture.json');
  assert.equal(options.tenantCount, 2);
  assert.equal(options.durationMs, 30_000);
  assert.equal(options.once, true);
  assert.throws(() => normalizeFixture({ ...fixture, baseUrl: 'https://okkpage.com' }), /production OKK URL/);
  assert.throws(() => normalizeFixture({ ...fixture, baseUrl: 'https://test.example' }), /allow-public-test-url/);
});

test('multitenant benchmark rejects service-role-shaped tokens and duplicate tenants', () => {
  assert.throws(() => normalizeFixture({ ...fixture, tenants: [{ tenantId: 'team-a', token: 'service_role_secret' }] }), /service-role/);
  assert.throws(() => normalizeFixture({ ...fixture, tenants: [fixture.tenants[0], fixture.tenants[0]] }), /duplicate tenantId/);
});

test('summarize reports percentiles and status counts', () => {
  const result = summarize([
    { ok: true, status: '200', durationMs: 10 },
    { ok: true, status: '200', durationMs: 20 },
    { ok: false, status: '500', durationMs: 100 },
  ]);
  assert.deepEqual(result.statuses, { '200': 2, '500': 1 });
  assert.equal(result.p50Ms, 20);
  assert.equal(result.p95Ms, 100);
  assert.equal(result.p99Ms, 100);
});

test('once mode exercises each tenant and rejects cross-tenant access', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers });
    return new Response('{}', { status: String(url).endsWith('/api/materials') && init.headers['X-OKK-Tenant-Id'] === 'team-b' ? 403 : 200 });
  };
  try {
    const report = await runBenchmark(normalizeFixture(fixture), { once: true, timeoutMs: 1_000 });
    assert.equal(report.tenants, 2);
    assert.equal(report.requests, 14);
    assert.equal(report.crossTenantProbe.accepted, true);
    assert.equal(calls.length, 15);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

