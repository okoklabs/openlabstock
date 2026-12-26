import assert from 'node:assert/strict';
import test from 'node:test';
import { availableWindowsRelease, windowsUpdateChecker } from '../src/server/windows-update.mjs';

function release(tag) {
  const names = [`OpenLabStock-Setup-windows-x64-${tag}.exe`, `OpenLabStock-windows-x64-portable-${tag}.zip`];
  return { tag_name: tag, draft: false, published_at: '2026-12-23', prerelease: true,
    assets: names.flatMap(name => [name, name + '.sha256']).map(name => ({ name, state: 'uploaded', size: 123 })) };
}

test('Windows check compares numeric revisions and requires both complete distributions', () => {
  const releases = [release('20261223-r9'), release('20261223-r10'), release('bad'),
    { ...release('20261224-r1'), draft: true }];
  assert.deepEqual(availableWindowsRelease(releases, '2026.12.23-r9'), { tag: '20261223-r10', available: true, preview: true });
  assert.equal(availableWindowsRelease(releases, '2026.12.23-r10').available, false);
  assert.equal(availableWindowsRelease(releases, '2026.12.24-r1').available, false);
  assert.throws(() => availableWindowsRelease([], '2026.12.23-r1'));
  releases[1].assets.pop();
  assert.throws(() => availableWindowsRelease(releases, '2026.12.23-r1'), /Incomplete/);
});

test('from 20261227-r2 a compatibility ZIP cannot replace the standalone EXE or checksum', () => {
  const old = '20261227-r1';
  const current = release('20261227-r2');
  assert.equal(availableWindowsRelease([release(old)], old).available, false);
  assert.throws(() => availableWindowsRelease([current], old), /Incomplete/);
  const name = 'OpenLabStock-Portable-windows-x64-20261227-r2.exe';
  current.assets.push({ name, state: 'uploaded', size: 123 });
  assert.throws(() => availableWindowsRelease([current], old), /Incomplete/);
  current.assets.push({ name: name + '.sha256', state: 'uploaded', size: 64 });
  assert.equal(availableWindowsRelease([current], old).available, true);
  current.assets = current.assets.filter(a => !a.name.includes('.zip'));
  assert.equal(availableWindowsRelease([current], old).available, true);
});

test('checks are manual, coalesce, retry errors, and expire without sending local state', async () => {
  let calls = 0;
  let now = 0;
  const check = windowsUpdateChecker('2026.12.22-r5', async (url, options) => {
    assert.equal(url, 'https://api.github.com/repos/okoklabs/openlabstock/releases?per_page=20');
    assert.equal(options.body, undefined);
    assert.equal(options.redirect, 'error');
    if (++calls === 1) return { ok: false };
    return { ok: true, json: async () => [release('20261223-r2')] };
  }, () => now);
  assert.equal(calls, 0);
  await assert.rejects(check(), /failed/);
  const [a, b] = await Promise.all([check(), check()]);
  assert.deepEqual(a, b);
  await check();
  assert.equal(calls, 2);
  now += 300000;
  await check();
  assert.equal(calls, 3);
});
