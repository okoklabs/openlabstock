import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const updateScript = fileURLToPath(new URL('../deploy/systemd/update-openlabstock.sh', import.meta.url));

test('systemd status and first-install health check both require the installed release', { skip: process.platform !== 'linux' }, async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'openlabstock-health-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const bin = join(sandbox, 'bin');
  const app = join(sandbox, 'app');
  const provenance = join(app, 'src/server/release-provenance.json');
  await mkdir(bin);
  await mkdir(join(app, 'src/server'), { recursive: true });
  // These are read-only checks. Stub systemd and pass the updater's root guard without sudo.
  await writeFile(join(bin, 'id'), '#!/bin/sh\nprintf "0\\n"\n', { mode: 0o700 });
  await writeFile(join(bin, 'systemctl'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const version = '2026.12.22-r1';
  const sourceCommit = 'a'.repeat(40);
  await writeFile(join(app, 'package.json'), JSON.stringify({ version }));
  await writeFile(provenance, JSON.stringify({ sourceCommit }));
  const build = { format: 1, product: 'openlabstock', appVersion: version, sourceCommit };
  const current = JSON.stringify({ ok: true, version, build });
  let local = current;
  let publicBody = current;
  const server = createServer((request, response) => response.end(request.url === '/local' ? local : publicBody));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;

  async function run(publicUrl = `${origin}/public`, command = 'status') {
    return new Promise((resolve, reject) => {
      execFile('bash', [updateScript, command], {
        timeout: 20_000,
        env: {
          PATH: `${bin}:${process.env.PATH}`, OPENLABSTOCK_APP_DIR: app,
          OPENLABSTOCK_SERVICE_NAME: 'openlabstock-test', OPENLABSTOCK_LOCK_FILE: join(sandbox, 'lock'),
          OPENLABSTOCK_ENV_FILE: join(sandbox, 'absent.env'), OPENLABSTOCK_DATA_DIR: join(sandbox, 'data'),
          OPENLABSTOCK_NODE_BIN: process.execPath, OPENLABSTOCK_HEALTH_URL: `${origin}/local`,
          OPENLABSTOCK_PUBLIC_HEALTH_URL: publicUrl,
        },
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') return reject(error);
        resolve({ code: error?.code ?? 0, output: stdout + stderr });
      });
    });
  }

  assert.equal((await run()).code, 0);
  const checkInstall = (publicUrl) => run(publicUrl, 'check-health');
  assert.equal((await checkInstall()).code, 0);
  publicBody = JSON.stringify({ ok: true, version: '2026.12.21-r1' });
  let result = await run();
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /公网健康检查失败/);
  assert.equal((await checkInstall()).code, 1);
  publicBody = JSON.stringify({ ok: true, version, build: { ...build, sourceCommit: 'b'.repeat(40) } });
  assert.equal((await run()).code, 1);
  assert.equal((await checkInstall()).code, 1);
  publicBody = '<html>HTTP 200 from the wrong service</html>';
  assert.equal((await run()).code, 1);
  assert.equal((await checkInstall()).code, 1);
  assert.equal((await run('')).code, 0);
  assert.equal((await checkInstall('')).code, 0);
  local = JSON.stringify({ ok: true, version, build: { ...build, sourceCommit: 'b'.repeat(40) } });
  result = await run('');
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /本机健康检查失败/);
  assert.equal((await checkInstall('')).code, 1);
  await rm(provenance);
  local = JSON.stringify({ ok: true, version });
  publicBody = local;
  assert.equal((await run()).code, 0, 'a prior release with no bundled source commit can still be rolled back to');
});
