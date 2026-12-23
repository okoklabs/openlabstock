// Disposable GitHub-hosted Ubuntu VM only. Never run on an existing installation.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultReleasePaths, releaseArtifactNames } from '../scripts/release-version.mjs';
import { verifyRuntime, verifyPublicSettings } from '../scripts/verify-runtime.mjs';
import { createUpgradeScenario } from '../scripts/upgrade-scenario.mjs';

const env = process.env;
assert.equal(env.GITHUB_ACTIONS, 'true');
assert.equal(env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.equal(process.platform, 'linux');
assert.equal(readFileSync('/proc/1/comm', 'utf8').trim(), 'systemd');
const service = 'openlabstock-ci';
const app = '/opt/' + service;
const data = '/var/lib/' + service;
const updater = '/usr/local/sbin/' + service + '-update';
const config = '/etc/' + service + '/instance.env';
for (const dir of [app, data, updater, path.dirname(config), data + '-upgraded']) assert.ok(!existsSync(dir));
const sudo = (...args) => execFileSync('sudo', ['-n', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
const control = (...args) => sudo('systemctl', ...args);
const update = (...args) => sudo('env', 'OPENLABSTOCK_NODE_BIN=' + process.execPath, updater, ...args);
const old = { tag: '20261222-r5', commit: '60d6a012cbbbaeabb14829c3e0a7882bde9f5a9c' };
const oldNames = releaseArtifactNames(old.tag);
const download = name => {
  const file = path.join(env.RUNNER_TEMP, name);
  execFileSync('curl', ['-fsSL', '--retry', '3', '--max-time', '60', '-o', file,
    'https://github.com/okoklabs/openlabstock/releases/download/' + old.tag + '/' + name]);
  return file;
};
const archive = download(oldNames.archiveName);
const manifest = download(oldNames.manifestName);
assert.equal(createHash('sha256').update(readFileSync(archive)).digest('hex'),
  'b4d60cc2227ca843b2d8c317eda3278242fe4d86097185c2ffa13e80895958d7');
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const candidate = defaultReleasePaths(process.cwd(), version);
const next = { tag: candidate.releaseTag, commit: env.GITHUB_SHA };
const password = randomUUID();
const origin = 'http://127.0.0.1:4388';
const scenario = createUpgradeScenario(password);
const probe = (route, timeout = 5000) => fetch(origin + '/api/' + route, {
  headers: { Connection: 'close' }, redirect: 'error', signal: AbortSignal.timeout(timeout),
});
async function check(release, action) {
  control('is-active', '--quiet', service);
  assert.equal(control('show', '-p', 'User', '--value', service).trim(), service);
  const health = await (await probe('health')).json();
  verifyRuntime(health, { ...release, mode: 'self-hosted' });
  if (release === next) await verifyPublicSettings(health, await probe('public-settings'));
  await scenario(origin, action, 'https://127.0.0.1:4388');
  console.log(action, release.tag, 'verified service, owner login, balance and original ledger entry');
}

execFileSync('sudo', ['-n', '--preserve-env=OPENLABSTOCK_INITIAL_ADMIN_PASSWORD,OPENLABSTOCK_NODE_BIN',
  'bash', 'deploy/systemd/install-openlabstock.sh', '--package', archive, '--manifest', manifest,
  '--app-dir', app, '--data-dir', data, '--env-file', config, '--service-name', service,
  '--system-user', service, '--system-group', service], {
  env: { ...env, OPENLABSTOCK_INITIAL_ADMIN_PASSWORD: password, OPENLABSTOCK_NODE_BIN: process.execPath },
  stdio: ['ignore', 'ignore', 'inherit'],
});
try {
  await check(old, 'seed');
  update('update', candidate.archivePath, '--manifest', candidate.manifestPath);
  await check(next, 'withdraw');
  control('restart', service);
  for (let attempt = 0; attempt < 30; attempt++) {
    if (await probe('health', 1000).then(async r => { await r.body?.cancel(); return r.ok; }, () => false)) break;
    await delay(500);
  }
  update('check-health');
  await check(next, 'restart');

  const backups = sudo('find', data + '/backups', '-maxdepth', '1', '-name', '*.sqlite', '-printf', '%f\n').trim().split('\n');
  assert.equal(backups.length, 1);
  assert.match(backups[0], /^[a-zA-Z0-9_.-]+\.sqlite$/);
  const backup = data + '/backups/' + backups[0];
  const meta = JSON.parse(sudo('cat', backup + '.json'));
  assert.equal(sudo('sha256sum', backup).split(' ')[0], meta.sha256.toLowerCase());
  control('stop', service);
  sudo('mv', data, data + '-upgraded');
  sudo('install', '-d', '-o', service, '-g', service, '-m', '700', data, data + '/backups');
  sudo('install', '-o', service, '-g', service, '-m', '600',
    data + '-upgraded/backups/' + backups[0], data + '/labstock.sqlite');
  update('rollback');
  await check(old, 'rollback');
} finally {
  control('disable', '--now', service);
}
