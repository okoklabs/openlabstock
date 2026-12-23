import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AUDIT_MAX_AGE_MS, assertStableInputs, documentationState, evidenceIsFresh } from '../scripts/verification-state.mjs';

test('verification credits only unchanged inputs and permits dist replacement only during build', () => {
  const state = entries => ({ entries, files: Object.keys(entries), fingerprint: JSON.stringify(entries) });
  const source = { 'src/app.mjs': 'a' };
  const before = state({ ...source, 'dist/old.js': 'old' });
  const built = state({ ...source, 'dist/new.js': 'new' });
  assertStableInputs(before, before);
  assertStableInputs(before, built, { allowBuild: true });
  assert.throws(() => assertStableInputs(before, built), /dist\/old/);
  for (const changed of [{}, { 'src/app.mjs': 'b' }, { ...source, 'dist-extra/app.mjs': 'b' }]) {
    assert.throws(() => assertStableInputs(before, state(changed), { allowBuild: true }), /input changed/);
  }
});

test('audit freshness is bounded by the original check time and matching inputs', (t) => {
  const now = Date.parse('2026-01-03T00:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const state = { fingerprint: 'lock' };
  const audit = { ...state, node: process.version, verifiedAt: new Date(now).toISOString() };
  const fresh = (item) => evidenceIsFresh(item, state, { maxAgeMs: AUDIT_MAX_AGE_MS, node: process.version });
  assert.equal(fresh({ ...audit, verifiedAt: new Date(now + 1).toISOString() }), false);
  assert.equal(fresh({ ...audit, verifiedAt: 'invalid' }), false);
  assert.equal(fresh({ ...audit, node: 'other' }), false);
  assert.equal(fresh({ ...audit, fingerprint: 'changed' }), false);
  t.mock.timers.tick(AUDIT_MAX_AGE_MS);
  assert.equal(fresh(audit), true);
  t.mock.timers.tick(1);
  assert.equal(fresh(audit), false);
});

test('documentation state ignores release, handoff and test artifact directories', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-doc-state-'));
  try {
    await writeFile(path.join(root, 'README.md'), '# public\n');
    for (const directory of ['.release-old', 'handoffs', 'test-results']) {
      await mkdir(path.join(root, directory), { recursive: true });
      await writeFile(path.join(root, directory, 'generated.md'), '# generated\n');
    }
    const state = documentationState(root);
    assert.deepEqual(state.files, ['README.md']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
