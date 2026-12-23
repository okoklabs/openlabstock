import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('offline upgrade rehearsal rejects invalid pins, reversed versions and damaged packages before extraction', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ols-test-pins-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = ['20261222-r5', 'a'.repeat(40), 'b'.repeat(64)];
  const next = ['20261223-r10', 'c'.repeat(40), 'd'.repeat(64)];
  const reject = (first, second, message) => {
    const run = spawnSync(process.execPath, ['scripts/rehearse-upgrade.mjs', ...first, ...second], {
      env: { ...process.env, OPENLABSTOCK_ARCHIVE_DIR: dir }, timeout: 5000, encoding: 'utf8',
    });
    assert.equal(run.status, 1);
    assert.match(run.stderr, message);
    assert.doesNotMatch(run.stderr, /retrying/);
  };
  reject(['latest', ...old.slice(1)], next, /canonical release tag/);
  reject(next, old, /older release first/);
  reject(old, next, /ENOENT/);
  writeFileSync(path.join(dir, 'OpenLabStock-production-' + old[0] + '.tar.gz'), 'not an archive');
  reject(old, next, /Archive SHA-256 mismatch/);
});
