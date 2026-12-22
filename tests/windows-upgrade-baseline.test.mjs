import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { windowsUpgradeBaseline } from '../scripts/windows-upgrade-baseline.mjs';

const candidate = '20261222-r1';
const fixture = (tag, { draft = false, windows = true, checksum = true, uploaded = true } = {}) => ({
  tag_name: tag, draft, published_at: draft ? null : '2026-12-21T05:00:00Z', prerelease: true,
  assets: windows ? ['', ...(checksum ? ['.sha256'] : [])].map((extension) => ({
    name: `OpenLabStock-Setup-windows-x64-${tag}.exe${extension}`, state: uploaded ? 'uploaded' : 'new',
  })) : [],
});

test('Windows baseline picks the greatest older public version across pages, including previews', () => {
  const pages = [
    [fixture(candidate), fixture('20261223-r1'), fixture('20261221-r11', { draft: true }), fixture('20261221-r9')],
    [fixture('20261221-r10'), fixture('20261221-r12', { windows: false }), fixture('20261221-r09'), fixture('20261131-r1')],
  ];
  assert.equal(windowsUpgradeBaseline(pages, candidate), '20261221-r10');
  assert.equal(windowsUpgradeBaseline(pages, candidate, '20261221-r9'), '20261221-r9');
});

test('Windows baseline allows no older installer, but does not hide an incomplete or unpublished release', () => {
  assert.equal(windowsUpgradeBaseline([[], [fixture('20261221-r1', { windows: false })]], candidate), '');
  assert.throws(() => windowsUpgradeBaseline([[fixture('20261221-r2', { checksum: false }), fixture('20261221-r1')]], candidate), /missing for 20261221-r2/);
  assert.throws(() => windowsUpgradeBaseline([[fixture('20261221-r2', { uploaded: false })]], candidate), /missing for 20261221-r2/);
  assert.throws(() => windowsUpgradeBaseline([[fixture('20261221-r1', { windows: false })]], candidate, '20261221-r1'), /missing/);
  assert.throws(() => windowsUpgradeBaseline([[fixture('20261221-r1', { draft: true })]], candidate, '20261221-r1'), /No published release/);
  assert.throws(() => windowsUpgradeBaseline([[]], candidate, candidate), /older than the candidate/);
  assert.throws(() => windowsUpgradeBaseline([[]], candidate, '20261223-r1'), /older than the candidate/);
  assert.throws(() => windowsUpgradeBaseline([[]], '20261232-r1'), /canonical release tag/);
  assert.throws(() => windowsUpgradeBaseline({ message: 'rate limited' }, candidate), /Invalid GitHub release list/);
});

test('Windows baseline CLI emits only the tag and fails on an unreadable release list', () => {
  const script = fileURLToPath(new URL('../scripts/windows-upgrade-baseline.mjs', import.meta.url));
  const run = (input) => spawnSync(process.execPath, [script, candidate], {
    input, encoding: 'utf8', env: { ...process.env, PREVIOUS_WINDOWS_RELEASE: '' },
  });
  const valid = run(JSON.stringify([[fixture('20261221-r1')]]));
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stdout.trim(), '20261221-r1');
  assert.equal(run('[[]]').stdout, '');
  const invalid = run('not JSON');
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /parse the GitHub release list/);
});
