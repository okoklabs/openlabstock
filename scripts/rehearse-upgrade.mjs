import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freePort } from './test-http-port.mjs';
import { compareReleaseVersions, releaseArtifactNames } from './release-version.mjs';
import { startPackagedServer, stopChild, waitForHealth } from './packaged-server.mjs';
import { verifyRuntime } from './verify-runtime.mjs';
import { readReleasePin } from './release-manifest.mjs';

const args = process.argv.slice(2);
const manifests = args[0] === '--manifests';
if (args.length !== (manifests ? 3 : 6)) {
  throw new Error('Expected --manifests OLD_FILE NEW_FILE or OLD_TAG OLD_COMMIT OLD_SHA256 NEW_TAG NEW_COMMIT NEW_SHA256');
}
function pin(tag, commit, digest) {
  const names = releaseArtifactNames(tag);
  if (!names || names.releaseTag !== tag || !/^[a-f0-9]{40}$/.test(commit) || !/^[a-f0-9]{64}$/i.test(digest)) {
    throw new Error('Expected a canonical release tag, full commit and archive SHA-256');
  }
  return { tag, commit, digest: digest.toLowerCase(), name: names.archiveName, mode: 'self-hosted' };
}
const [previous, next] = manifests
  ? args.slice(1).map(file => ({ ...readReleasePin(file), mode: 'self-hosted' }))
  : [pin(...args.slice(0, 3)), pin(...args.slice(3))];
assert.equal(compareReleaseVersions(previous.tag, next.tag), -1, 'Expected an older release first');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function download(release) {
  const url = 'https://github.com/okoklabs/openlabstock/releases/download/' + release.tag + '/' + release.name;
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (response.ok) return Buffer.from(await response.arrayBuffer());
      await response.body?.cancel();
      throw Object.assign(new Error('Download failed: ' + response.status), { status: response.status });
    } catch (error) {
      if (attempt >= 3 || (error.status && error.status < 500)) throw error;
      console.warn(release.tag + ': temporary download failure, retrying');
      await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
    }
  }
}

async function unpack(root, release) {
  const offline = process.env.OPENLABSTOCK_ARCHIVE_DIR;
  const bytes = offline ? readFileSync(path.join(offline, release.name)) : await download(release);
  assert.equal(sha(bytes), release.digest, 'Archive SHA-256 mismatch');
  const cwd = path.join(root, release.tag);
  mkdirSync(cwd);
  const tar = flags => execFileSync('tar', [flags, '-'], { cwd, input: bytes, encoding: 'utf8' });
  for (const line of tar('-tvzf').trimEnd().split(/\r?\n/)) assert.match(line, /^[-d]/, 'Unexpected archive entry');
  for (const name of tar('-tzf').trimEnd().split(/\r?\n/)) {
    assert.doesNotMatch(name, /^(?:\/|[A-Za-z]:)|\\|(?:^|\/)\.\.(?:\/|$)|\.sqlite(?:-|$)/i);
  }
  tar('-xzf');
  return cwd;
}

async function runServer(temporaryRoot, dataDir, release, check) {
  const port = await freePort();
  const origin = 'http://127.0.0.1:' + port;
  const { child, output } = startPackagedServer({ temporaryRoot, port, dataDir, password });
  try {
    const health = await waitForHealth(origin, child, output);
    verifyRuntime(health, release);
    const headers = { Origin: origin, 'Content-Type': 'application/json' };
    const api = async (route, data) => {
      const response = await fetch(origin + '/api/' + route, {
        method: data ? 'POST' : 'GET', headers, body: JSON.stringify(data), signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(route + ' returned ' + response.status);
      if (route === 'login') headers.Cookie = response.headers.get('set-cookie').split(';')[0];
      return response.json();
    };
    await api('login', { username: 'admin', password });
    await check(api);
  } finally { await stopChild(child); }
}

const root = mkdtempSync(path.join(os.tmpdir(), 'openlabstock-upgrade-'));
const password = randomUUID();
const dataDir = path.join(root, 'data');
const backupDir = path.join(root, 'snapshots');
const recovery = path.join(root, 'recovery');
try {
  const oldRoot = await unpack(root, previous);
  const newRoot = await unpack(root, next);
  let materialId, original;
  const stock = async (api, quantity, count) => {
    const state = await api('bootstrap');
    assert.equal(state.user.isOwner, true);
    assert.equal(state.materials.find(item => item.id === materialId)?.quantity, quantity);
    assert.equal(state.transactionTotal, count);
    assert.deepEqual(state.transactions.find(item => item.id === original.id), original);
  };
  await runServer(oldRoot, dataDir, previous, async api => {
    const { material } = await api('materials', { name: 'Upgrade test', category: 'Test', unit: 'pcs', trackingMode: 'quantity' });
    materialId = material.id;
    const { transaction } = await api('transactions', { materialId, type: 'in', quantity: 7, counterparty: 'Supplier' });
    original = (await api('bootstrap')).transactions.find(item => item.id === transaction.id);
    assert.ok(original);
    await stock(api, 7, 1);
    execFileSync(process.execPath, ['scripts/backup.mjs', '--keep-existing'], {
      cwd: oldRoot, env: { DATA_DIR: dataDir, BACKUP_DIR: backupDir }, timeout: 30000,
    });
  });
  const backups = readdirSync(backupDir).filter(name => name.endsWith('.sqlite'));
  assert.equal(backups.length, 1);
  const backup = path.join(backupDir, backups[0]);
  const manifest = JSON.parse(readFileSync(backup + '.json', 'utf8'));
  assert.equal(sha(readFileSync(backup)), manifest.sha256.toLowerCase());
  console.log(previous.tag, 'verified original transaction and consistent backup');
  await runServer(newRoot, dataDir, next, async api => {
    await stock(api, 7, 1);
    await api('transactions', { materialId, type: 'out', quantity: 2, counterparty: 'Project' });
    await stock(api, 5, 2);
  });
  await runServer(newRoot, dataDir, next, api => stock(api, 5, 2));
  console.log(next.tag, 'verified upgrade, withdrawal and restart');
  mkdirSync(recovery);
  copyFileSync(backup, path.join(recovery, 'labstock.sqlite'));
  await runServer(oldRoot, recovery, previous, api => stock(api, 7, 1));
  console.log(previous.tag, 'verified rollback from original backup');
} finally {
  rmSync(root, { recursive: true, force: true });
}
