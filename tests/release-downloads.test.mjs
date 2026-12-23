import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyDownloads } from '../scripts/verify-release-downloads.mjs';

const build = { version: '2026.1.1-r1', commit: 'a'.repeat(40), source: 'B'.repeat(64) };
const hash = text => createHash('sha256').update(text).digest('hex');
const tag = '20260101-r1';
const archive = 'OpenLabStock-production-' + tag + '.tar.gz';
const manifest = archive.replace('.tar.gz', '.manifest.txt');
const installer = 'OpenLabStock-Setup-windows-x64-' + tag + '.exe';
const zip = 'OpenLabStock-windows-x64-portable-' + tag + '.zip';

function assets() {
  return {
    [archive]: 'server', [installer]: 'setup', [zip]: 'portable',
    [manifest]: [
      'package: openlabstock', 'version: ' + build.version, 'release: ' + tag, 'archive: ' + archive,
      'sha256: ' + hash('server'), 'source-sha256: ' + build.source, 'source-commit: ' + build.commit,
      'entries: 1', '', 'server.mjs', '',
    ].join('\r\n'),
    [zip + '.sha256']: hash('portable') + '  ' + zip + '\n',
    [installer + '.sha256']: hash('setup') + '  ' + installer + '\n',
  };
}

function check(files, expected = build) {
  return verifyDownloads(expected, async url => {
    const name = new URL(url).pathname.split('/').pop();
    assert.equal(url, 'https://github.com/okoklabs/openlabstock/releases/download/' + tag + '/' + name);
    return name in files ? new Response(files[name]) : new Response(null, { status: 404 });
  });
}

test('published downloads match the source checkout and all three checksum declarations', async () => {
  const results = await check(assets());
  assert.deepEqual(results.map(item => item.bytes), [6, 8, 5]);
  for (const name of Object.keys(assets())) {
    const missing = assets();
    delete missing[name];
    await assert.rejects(check(missing), /HTTP 404/);
  }
  for (const name of [archive, installer, zip]) {
    await assert.rejects(check({ ...assets(), [name]: 'truncated' }), /Invalid download/);
  }
});

test('reject mismatched source, commit, file count and swapped checksum names', async () => {
  await assert.rejects(check(assets(), { ...build, source: 'C'.repeat(64) }), /Manifest/);
  await assert.rejects(check(assets(), { ...build, commit: 'f'.repeat(40) }), /Manifest/);
  await assert.rejects(check({ ...assets(), [manifest]: assets()[manifest] + 'extra.txt' }), /Manifest/);
  await assert.rejects(check({ ...assets(), [zip + '.sha256']: hash('portable') + '  ' + installer }), /Invalid checksum/);
});
