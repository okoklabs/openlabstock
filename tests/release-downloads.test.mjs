import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyDownloads } from '../scripts/verify-release-downloads.mjs';
import { readReleasePin } from '../scripts/release-manifest.mjs';

const build = { version: '2026.1.1-r1', commit: 'a'.repeat(40), source: 'B'.repeat(64) };
const hash = text => createHash('sha256').update(text).digest('hex');
const tag = '20260101-r1';
const archive = 'OpenLabStock-production-' + tag + '.tar.gz';
const manifest = archive.replace('.tar.gz', '.manifest.txt');
const installer = 'OpenLabStock-Setup-windows-x64-' + tag + '.exe';
const standalone = 'OpenLabStock-Portable-windows-x64-' + tag + '.exe';
const zip = 'OpenLabStock-windows-x64-portable-' + tag + '.zip';

function assets() {
  return {
    [archive]: 'server', [installer]: 'setup', [zip]: 'portable',
    [standalone]: 'exe', [standalone + '.sha256']: hash('exe') + '  ' + standalone + '\n',
    [manifest]: [
      'package: openlabstock', 'version: ' + build.version, 'release: ' + tag, 'archive: ' + archive,
      'sha256: ' + hash('server'), 'source-sha256: ' + build.source, 'source-commit: ' + build.commit,
      'entries: 1', '', 'server.mjs', '',
    ].join('\r\n'),
    [zip + '.sha256']: hash('portable') + '  ' + zip + '\n',
    [installer + '.sha256']: hash('setup') + '  ' + installer + '\n',
  };
}

test('deployment pins require a matching local tag, package version, manifest name and commit', t => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'ols-manifest-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ version: build.version }));
  git('add', 'package.json');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  const commit = git('rev-parse', 'HEAD');
  const read = (contents, name = manifest) => {
    const file = path.join(cwd, name);
    writeFileSync(file, contents);
    return readReleasePin(file, cwd);
  };
  const valid = assets()[manifest].replace(build.commit, commit);
  assert.throws(() => read(valid), /rev-parse|tag/);
  git('tag', tag);
  assert.deepEqual(read(valid), { tag, commit, digest: hash('server'), name: archive });
  assert.throws(() => read(valid, 'another.manifest.txt'), /matching versioned/);
  assert.throws(() => read(assets()[manifest]), /Manifest/);
  assert.throws(() => read(valid.replace(build.source, 'invalid')), /fingerprint/);
  assert.throws(() => read(valid.replace('entries:', 'entries: 1\nentries:')), /Manifest/);
  assert.throws(() => read(valid.replace(build.version, '2026.01.01-r1')), /package version/);
});

function check(files, expected = build) {
  return verifyDownloads(expected, async url => {
    const name = new URL(url).pathname.split('/').pop();
    assert.equal(url, 'https://github.com/okoklabs/openlabstock/releases/download/' + tag + '/' + name);
    return name in files ? new Response(files[name]) : new Response(null, { status: 404 });
  });
}

test('published downloads match the source checkout and all four checksum declarations', async () => {
  const results = await check(assets());
  assert.deepEqual(results.map(item => item.bytes), [6, 8, 3, 5]);
  for (const name of Object.keys(assets())) {
    const missing = assets();
    delete missing[name];
    await assert.rejects(check(missing), /HTTP 404/);
  }
  for (const name of [archive, installer, standalone, zip]) {
    await assert.rejects(check({ ...assets(), [name]: 'truncated' }), /Invalid download/);
  }
});

test('reject mismatched source, commit, file count and swapped checksum names', async () => {
  await assert.rejects(check(assets(), { ...build, source: 'C'.repeat(64) }), /Manifest/);
  await assert.rejects(check(assets(), { ...build, commit: 'f'.repeat(40) }), /Manifest/);
  await assert.rejects(check({ ...assets(), [manifest]: assets()[manifest] + 'extra.txt' }), /Manifest/);
  await assert.rejects(check({ ...assets(), [zip + '.sha256']: hash('portable') + '  ' + installer }), /Invalid checksum/);
});
