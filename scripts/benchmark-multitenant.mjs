#!/usr/bin/env node

/**
 * Black-box shared-tenant benchmark harness.
 *
 * The fixture contains only short-lived test access tokens. This script never
 * accepts a Supabase service-role key and never creates or mutates fixtures.
 * It is deliberately separate from the production start command.
 */

import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import process from 'node:process';
import { performance } from 'node:perf_hooks';

const DEFAULT_TENANT_HEADER = 'X-OKK-Tenant-Id';
const DEFAULT_TIMEOUT_MS = 10_000;
const PRODUCTION_HOSTS = new Set([
  'okkpage.com', 'www.okkpage.com', 'okkgym.com', 'www.okkgym.com',
  'okkfine.com', 'www.okkfine.com', 'okk.contact', 'www.okk.contact',
]);

const OPERATION_WEIGHTS = [
  ['bootstrap', 35],
  ['materials', 25],
  ['transactionPage', 15],
  ['transactionWrite', 10],
  ['transactionExport', 5],
  ['inventoryUnit', 5],
  ['import', 5],
];

export function usage() {
  return `Usage: node scripts/benchmark-multitenant.mjs --fixture=fixture.json [options]

Required:
  --fixture=FILE              JSON fixture with test tenants and short-lived tokens

Options:
  --base-url=URL              Override fixture baseUrl
  --tenants=N                 Use the first N tenants from the fixture
  --users-per-tenant=N        Requested users per tenant, if fixture includes users
  --duration=10m              Run duration, for example 30s or 10m
  --concurrency=N             Maximum in-flight requests (default: tenants * 2)
  --timeout=10000              Per-request timeout in milliseconds
  --tenant-header=HEADER      Candidate tenant header (default: ${DEFAULT_TENANT_HEADER})
  --once                      Execute one pass of every operation per tenant
  --allow-public-test-url     Permit a non-loopback test URL
  --help                      Show this help

Fixture shape:
  {
    "baseUrl": "http://127.0.0.1:4388",
    "tenants": [
      {"tenantId": "team-a", "token": "short-lived-test-token", "materialIds": ["uuid"]}
    ]
  }

The fixture is for an isolated test environment. Never use a production URL or
Supabase service-role key. A tenant ID supplied by the fixture is a candidate
only and must still be resolved and authorized by the server.
`;
}

function positiveInteger(value, name, { minimum = 1, maximum = 100_000 } = {}) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return number;
}

function parseDuration(value) {
  const match = String(value).trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h)$/i);
  if (!match) throw new Error('duration must use ms, s, m, or h, for example 30s');
  const multiplier = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[match[2].toLowerCase()];
  const result = Number(match[1]) * multiplier;
  if (!Number.isFinite(result) || result < 1 || result > 86_400_000) {
    throw new Error('duration must be between 1ms and 24h');
  }
  return result;
}

export function parseArgs(argv) {
  const options = { durationMs: 600_000, timeoutMs: DEFAULT_TIMEOUT_MS };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') return { help: true };
    const match = argument.match(/^--([a-z-]+)(?:=(.*))?$/);
    if (!match) throw new Error(`unknown argument: ${argument}`);
    const name = match[1];
    let value = match[2];
    if (value === undefined) {
      if (name === 'once' || name === 'allow-public-test-url') value = 'true';
      else {
        value = argv[index + 1];
        index += 1;
      }
    }
    if (name === 'fixture') options.fixturePath = String(value);
    else if (name === 'base-url') options.baseUrl = String(value);
    else if (name === 'tenants') options.tenantCount = positiveInteger(value, 'tenants', { maximum: 10_000 });
    else if (name === 'users-per-tenant') options.usersPerTenant = positiveInteger(value, 'users-per-tenant', { maximum: 100 });
    else if (name === 'duration') options.durationMs = parseDuration(value);
    else if (name === 'concurrency') options.concurrency = positiveInteger(value, 'concurrency', { maximum: 10_000 });
    else if (name === 'timeout') options.timeoutMs = positiveInteger(value, 'timeout', { maximum: 120_000 });
    else if (name === 'tenant-header') options.tenantHeader = String(value);
    else if (name === 'once') options.once = String(value).toLowerCase() === 'true';
    else if (name === 'allow-public-test-url') options.allowPublicTestUrl = String(value).toLowerCase() === 'true';
    else throw new Error(`unknown option: --${name}`);
  }
  if (!options.fixturePath) throw new Error('--fixture is required');
  return options;
}

function rejectProductionUrl(url) {
  const hostname = url.hostname.toLowerCase();
  if (PRODUCTION_HOSTS.has(hostname) || hostname.endsWith('.okkpage.com') || hostname.endsWith('.okkgym.com')) {
    throw new Error('refusing a production OKK URL; use an isolated test host');
  }
}

function validateBaseUrl(raw, { allowPublicTestUrl = false } = {}) {
  let url;
  try { url = new URL(raw); } catch { throw new Error('baseUrl must be a valid http(s) URL'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('baseUrl must use http or https');
  if (url.username || url.password) throw new Error('baseUrl must not contain credentials');
  rejectProductionUrl(url);
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(url.hostname);
  if (!loopback && !allowPublicTestUrl) {
    throw new Error('baseUrl is not loopback; add --allow-public-test-url only for an isolated test host');
  }
  return url.toString().replace(/\/$/, '');
}

function validateToken(value, label) {
  if (typeof value !== 'string' || value.length < 8 || value.length > 4096 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`${label} must be a non-empty test token`);
  }
  if (/service_role|supabase[_-]?key/i.test(value)) throw new Error(`${label} looks like a service-role key`);
  return value;
}

export function normalizeFixture(fixture, options = {}) {
  if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture)) throw new Error('fixture must be a JSON object');
  const baseUrl = validateBaseUrl(options.baseUrl ?? fixture.baseUrl, options);
  if (!Array.isArray(fixture.tenants) || fixture.tenants.length === 0) throw new Error('fixture.tenants must contain at least one tenant');
  const source = options.tenantCount ? fixture.tenants.slice(0, options.tenantCount) : fixture.tenants;
  if (!source.length) throw new Error('fixture has no tenants after applying --tenants');
  const seen = new Set();
  const tenants = source.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`tenants[${index}] must be an object`);
    const tenantId = String(raw.tenantId ?? '');
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(tenantId)) throw new Error(`tenants[${index}].tenantId is invalid`);
    if (seen.has(tenantId)) throw new Error(`duplicate tenantId: ${tenantId}`);
    seen.add(tenantId);
    const users = Array.isArray(raw.users) && raw.users.length
      ? raw.users.map((user, userIndex) => validateToken(user?.token, `tenants[${index}].users[${userIndex}].token`))
      : [validateToken(raw.token, `tenants[${index}].token`)];
    const materialIds = Array.isArray(raw.materialIds)
      ? raw.materialIds.filter((id) => typeof id === 'string' && id.length > 0).slice(0, 20)
      : [];
    return { tenantId, tokens: users, materialIds };
  });
  return { baseUrl, tenants, tenantHeader: options.tenantHeader ?? DEFAULT_TENANT_HEADER };
}

export async function loadFixture(filePath) {
  let payload;
  try { payload = JSON.parse(await readFile(filePath, 'utf8')); }
  catch (error) { throw new Error(`could not read fixture: ${error.message}`); }
  return payload;
}

function chooseWeighted(random) {
  const total = OPERATION_WEIGHTS.reduce((sum, [, weight]) => sum + weight, 0);
  let cursor = random() * total;
  for (const [operation, weight] of OPERATION_WEIGHTS) {
    cursor -= weight;
    if (cursor < 0) return operation;
  }
  return OPERATION_WEIGHTS[0][0];
}

function makeRandom(seed = 0x9e3779b9) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function percentile(values, ratio) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.max(0, Math.ceil(sorted.length * ratio) - 1)].toFixed(1));
}

export function summarize(samples) {
  const durations = samples.map((item) => item.durationMs).filter(Number.isFinite);
  const statuses = {};
  for (const item of samples) statuses[item.status] = (statuses[item.status] ?? 0) + 1;
  return {
    requests: samples.length,
    ok: samples.filter((item) => item.ok).length,
    errors: samples.filter((item) => !item.ok).length,
    p50Ms: percentile(durations, 0.5),
    p95Ms: percentile(durations, 0.95),
    p99Ms: percentile(durations, 0.99),
    statuses,
  };
}

async function request(baseUrl, tenant, operation, options) {
  const token = tenant.tokens[Math.floor(options.random() * tenant.tokens.length)];
  const materialId = tenant.materialIds[0];
  const headers = {
    Authorization: `Bearer ${token}`,
    [options.tenantHeader]: tenant.tenantId,
  };
  let path = '/api/bootstrap';
  let method = 'GET';
  let body;
  if (operation === 'materials') path = '/api/materials';
  else if (operation === 'transactionPage') path = '/api/transactions?mode=page&pageSize=60';
  else if (operation === 'transactionExport') path = '/api/transactions?mode=export';
  else if (operation === 'transactionWrite') {
    path = '/api/transactions'; method = 'POST';
    body = { type: 'in', materialId, quantity: 1, counterparty: 'shared benchmark', note: 'isolated test request' };
  } else if (operation === 'inventoryUnit') {
    path = '/api/inventory-units'; method = 'POST';
    body = { materialId, unitType: 'container', label: `BENCH-${Date.now()}`, capacity: 1, counterparty: 'shared benchmark', note: 'isolated test request', balances: [] };
  } else if (operation === 'import') {
    path = '/api/import'; method = 'POST';
    body = { rows: [{ name: `benchmark-${Date.now()}`, category: 'benchmark', quantity: 1, safetyStock: 0, unit: 'unit', spec: 'shared' }] };
  }
  if (!materialId && ['transactionWrite', 'inventoryUnit'].includes(operation)) {
    return { ok: false, status: 'fixture', durationMs: 0, operation, error: 'no materialIds in fixture' };
  }
  const started = performance.now();
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    await response.arrayBuffer();
    return { ok: response.ok, status: String(response.status), durationMs: performance.now() - started, operation };
  } catch (error) {
    return { ok: false, status: 'network_error', durationMs: performance.now() - started, operation, error: error.name === 'TimeoutError' ? 'timeout' : 'network' };
  }
}

async function crossTenantProbe(baseUrl, tenants, options) {
  if (tenants.length < 2) return { skipped: true, reason: 'at least two tenants are required' };
  const source = tenants[0];
  const target = tenants[1];
  const token = source.tokens[0];
  const started = performance.now();
  try {
    const response = await fetch(`${baseUrl}/api/materials`, {
      headers: { Authorization: `Bearer ${token}`, [options.tenantHeader]: target.tenantId },
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    await response.arrayBuffer();
    const accepted = response.status === 403 || response.status === 404;
    return { skipped: false, status: response.status, accepted, durationMs: performance.now() - started };
  } catch (error) {
    return { skipped: false, status: 'network_error', accepted: false, error: error.name === 'TimeoutError' ? 'timeout' : 'network', durationMs: performance.now() - started };
  }
}

export async function runBenchmark(config, options = {}) {
  const random = makeRandom(0x9e3779b9);
  const requestOptions = {
    random, timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    tenantHeader: config.tenantHeader,
  };
  const samples = [];
  const started = performance.now();
  const deadline = started + (options.once ? 0 : (options.durationMs ?? 600_000));
  const runOne = async (tenant, operation) => samples.push(await request(config.baseUrl, tenant, operation, requestOptions));
  if (options.once) {
    for (const tenant of config.tenants) for (const [operation] of OPERATION_WEIGHTS) await runOne(tenant, operation);
  } else {
    const concurrency = options.concurrency ?? config.tenants.length * 2;
    let active = 0;
    await new Promise((resolve) => {
      const schedule = () => {
        while (active < concurrency && performance.now() < deadline) {
          active += 1;
          const tenant = config.tenants[Math.floor(random() * config.tenants.length)];
          const operation = chooseWeighted(random);
          runOne(tenant, operation).finally(() => { active -= 1; schedule(); });
        }
        if (active === 0 || performance.now() >= deadline) {
          if (active === 0) resolve();
        }
      };
      schedule();
    });
  }
  const byOperation = Object.fromEntries([...new Set(samples.map((item) => item.operation))]
    .map((operation) => [operation, summarize(samples.filter((item) => item.operation === operation))]));
  const probe = await crossTenantProbe(config.baseUrl, config.tenants, requestOptions);
  return {
    generatedAt: new Date().toISOString(),
    baseUrl: config.baseUrl,
    tenants: config.tenants.length,
    requests: samples.length,
    durationMs: Number((performance.now() - started).toFixed(1)),
    overall: summarize(samples),
    byOperation,
    crossTenantProbe: probe,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { process.stdout.write(usage()); return; }
  const fixture = await loadFixture(options.fixturePath);
  const config = normalizeFixture(fixture, options);
  const report = await runBenchmark(config, options);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.crossTenantProbe.skipped && !report.crossTenantProbe.accepted) process.exitCode = 2;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { process.stderr.write(`benchmark-multitenant: ${error.message}\n`); process.exitCode = 1; });
}

