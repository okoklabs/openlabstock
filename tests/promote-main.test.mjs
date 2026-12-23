import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { locate, verifyBytes } from '../scripts/promote-main.mjs';

const repo = { full_name: 'okoklabs/openlabstock' };
const sha = 'a'.repeat(40);
const run = { id: 19, event: 'push', head_branch: 'main', head_sha: sha, path: '.github/workflows/quality.yml',
  repository: repo, head_repository: repo, run_attempt: 2, status: 'completed', conclusion: 'success' };
const name = 'verified-main-' + sha + '-2';
const mock = (fields, artifact = { name }) => path => path.startsWith('runs/')
  ? { artifacts: [artifact] } : { workflow_runs: [{ ...run, ...fields }] };

test('only promote the exact trusted main push and successful run attempt', async () => {
  assert.deepEqual(await locate(sha, mock({})), { id: 19, name });
  for (const fields of [{ event: 'pull_request' }, { head_sha: 'b'.repeat(40) }, { head_branch: 'other' },
    { head_repository: null }, { path: 'another.yml' }, { run_attempt: 3 }]) {
    assert.equal(await locate(sha, mock(fields)), null);
  }
  assert.equal(await locate(sha, mock({}, { name, expired: true })), null);
  await assert.rejects(locate(sha, mock({ conclusion: 'failure' })), /did not pass/);
  let pending = true;
  assert.deepEqual(await locate(sha, path => mock(pending ? { status: 'queued' } : {})(path),
    async () => { pending = false; }), { id: 19, name });
});

test('promoted bytes must match the version, commit, source and archive digest', () => {
  const identity = { version: '2026.1.1-r1', commit: sha, source: 'B'.repeat(64) };
  const bytes = Buffer.from('archive');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const manifest = ['package: openlabstock', 'version: 2026.1.1-r1', 'release: 20260101-r1',
    'archive: OpenLabStock-production-20260101-r1.tar.gz', 'sha256: ' + hash, 'source-sha256: ' + identity.source,
    'source-commit: ' + sha, 'entries: 1', '', 'server.mjs'].join('\n');
  verifyBytes(manifest, bytes, identity);
  assert.throws(() => verifyBytes(manifest, Buffer.from('other'), identity));
  for (const field of ['version', 'commit', 'source']) {
    assert.throws(() => verifyBytes(manifest, bytes, { ...identity, [field]: 'other' }));
  }
});
