import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createBuildInfo } from '../src/server/build-info.mjs';
import { verifyPublicSettings, verifyRuntime } from '../scripts/verify-runtime.mjs';

const pin = { tag: '20261223-r10', commit: 'a'.repeat(40), mode: 'self-hosted' };
const metadata = { sourceCommit: pin.commit, appVersion: '2026.12.23-r10', coreVersion: '0.1.0', contractsVersion: '0.2.0' };
const health = { ok: true, version: metadata.appVersion, build: createBuildInfo(metadata) };

test('runtime verification rejects partial, stale and contradictory build information', () => {
  assert.deepEqual(verifyRuntime(health, { ...pin, packages: health.build.packages }), pin);
  for (const change of [{ tag: 'latest' }, { tag: '20261223-r9' }, { commit: 'a'.repeat(7) },
    { commit: 'b'.repeat(40) }, { mode: 'hosted' }, { packages: { core: '0.1.0', contracts: '0.1.0' } }]) {
    assert.throws(() => verifyRuntime(health, { ...pin, ...change }));
  }
  for (const change of [{ ok: false }, { entitlement: 'expired' }, { version: '2026.12.23-r9' },
    { build: { ...health.build, sourceCommit: '' } }, { build: { ...health.build, packages: {} } }]) {
    assert.throws(() => verifyRuntime({ ...health, ...change }, pin));
  }
  const hosted = { ...metadata, deploymentMode: 'hosted', authMode: 'fine', storageMode: 'postgres' };
  const expected = { ...pin, mode: 'hosted' };
  assert.throws(() => verifyRuntime({ ...health, build: createBuildInfo(hosted) }, expected), /local-only/);
  const build = createBuildInfo({ ...hosted, capabilities: { backupRestore: false } });
  assert.deepEqual(verifyRuntime({ ...health, build }, expected), expected);
});

test('public settings must match the running build and stay out of persistent caches', async () => {
  const settings = { version: health.version, build: health.build };
  const response = (data, policy = 'private, No-Store') => Response.json(data, { headers: { 'Cache-Control': policy } });
  await verifyPublicSettings(health, response(settings));
  await assert.rejects(verifyPublicSettings(health, response(settings, 'public, no-cache')), /no-store/);
  await assert.rejects(verifyPublicSettings(health, response({ ...settings, version: 'old' })), /differs/);
  await assert.rejects(verifyPublicSettings(health, response({ ...settings, build: { ...health.build, sourceCommit: 'old' } })), /differs/);
  await assert.rejects(verifyPublicSettings(health, new Response(null, { status: 304 })), /request failed/);
});

test('runtime CLI prints only verified fields and never echoes malformed input', () => {
  const run = input => spawnSync(process.execPath, ['scripts/verify-runtime.mjs', pin.tag, pin.commit, pin.mode], { input, encoding: 'utf8' });
  const result = run(JSON.stringify({ ...health, instanceId: 'omit-this' }));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), pin);
  const invalid = run('omit-this');
  assert.equal(invalid.status, 1);
  assert.doesNotMatch(invalid.stdout + invalid.stderr, /omit-this/);
});
