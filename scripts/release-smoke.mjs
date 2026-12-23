import { spawn, spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { verifyRuntime } from './verify-runtime.mjs';
import { releaseArtifactNames } from './release-version.mjs';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { freePort } from './test-http-port.mjs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const archivePath = path.resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('Usage: node scripts/release-smoke.mjs <archive.tar.gz>');

async function waitForHealth(origin, child, output) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Packaged server exited early (${child.exitCode})\n${output()}`);
    try {
      const response = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return response.json();
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Packaged server did not become healthy\n${output()}`);
}

async function stopChild(child) {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(resolve, 3_000)),
  ]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function checkPackagedRegistration(origin, password) {
  const account = { username: 'admin', password };
  const headers = { 'Content-Type': 'application/json', Origin: origin };
  async function call(route, data, expected = 200) {
    const response = await fetch(origin + '/api/' + route, {
      method: data ? 'POST' : 'GET', headers, body: JSON.stringify(data), signal: AbortSignal.timeout(5000),
    });
    if (response.status !== expected) throw new Error(`Packaged ${route} returned ${response.status}, expected ${expected}`);
    const cookie = response.headers.get('set-cookie');
    if (cookie) headers.Cookie = cookie.split(';', 1)[0];
    return response.json();
  }
  await call('login', account);
  const { material } = await call('materials', {
    name: 'Release test lot', category: 'test', unit: 'L', trackingMode: 'tracked',
  }, 201);
  const { statuses } = await call('inventory-units?materialId=' + material.id);
  const statusId = statuses.find(status => status.code === 'new').id;
  const { unit } = await call('inventory-units', {
    materialId: material.id, label: 'Batch A', unitType: 'lot',
    balances: [{ statusId, accessScope: 'shared', quantity: 0.3 }],
  }, 201);
  delete headers.Cookie;
  const { sessionId } = await call('warehouse/identify', account);
  headers['X-Warehouse-Session'] = sessionId;
  const lookup = 'warehouse/items?code=' + encodeURIComponent('https://old.example.test/?unit=' + unit.id);
  const { items } = await call(lookup);
  if (items.length !== 1 || items[0].id !== unit.id || items[0].choices[0]?.quantity !== 0.3) {
    throw new Error('Packaged warehouse label did not locate the expected balance');
  }
  const batch = { requestId: crypto.randomUUID(), type: 'out', counterparty: 'Release test',
    lines: [{ id: unit.id, kind: 'unit', quantity: 0.2, statusId, accessScope: 'shared', positionCode: '' }] };
  const receipt = await call('warehouse/register', batch, 201);
  const replay = await call('warehouse/register', batch);
  if (receipt.transactionIds?.length !== 1 || replay.transactionIds?.[0] !== receipt.transactionIds[0]
      || (await call(lookup)).items[0].choices[0]?.quantity !== 0.1) {
    throw new Error('Packaged warehouse replay changed the receipt or remaining quantity');
  }
  return material.id;
}

function startPackagedServer({ port, dataDir, password, warehouse = false }) {
  let logs = '';
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: temporaryRoot,
    env: {
      ...process.env,
      NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(port), DATA_DIR: dataDir,
      BACKUP_DIR: path.join(temporaryRoot, 'backups'), INITIAL_ADMIN_PASSWORD: password,
      SHARED_POSTGRES_API: '', TRUST_PROXY: '0', WAREHOUSE_SYNC_MODE: '',
      WAREHOUSE_TERMINAL: warehouse ? '1' : '0', OPENLABSTOCK_PORTABLE: '0',
      OPENLABSTOCK_SOURCE_COMMIT: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => { logs += chunk; });
  child.stderr.on('data', (chunk) => { logs += chunk; });
  return { child, output: () => logs };
}

const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'openlabstock-release-smoke-'));
const dataDir = path.join(temporaryRoot, 'data');
const password = `smoke-${crypto.randomUUID()}`;
let child = null;
try {
  const extraction = spawnSync('tar', ['-xzf', archivePath, '-C', temporaryRoot], { encoding: 'utf8' });
  if (extraction.error) throw extraction.error;
  if (extraction.status !== 0) throw new Error(`tar extraction failed: ${extraction.stderr.trim()}`);
  // The native installer starts the unpacked application with Node alone.
  const packageMetadata = JSON.parse(readFileSync(path.join(temporaryRoot, 'package.json'), 'utf8'));
  const provenance = JSON.parse(readFileSync(path.join(temporaryRoot, 'src/server/release-provenance.json'), 'utf8'));
  const { CURRENT_SCHEMA_VERSION } = await import(pathToFileURL(path.join(temporaryRoot, 'storage.mjs')).href);
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  let started = startPackagedServer({ port, dataDir, password });
  child = started.child;
  const health = await waitForHealth(origin, child, started.output);
  if (health.version !== packageMetadata.version) throw new Error('Health version does not match package.json');
  if (provenance.appVersion !== packageMetadata.version || health.build?.appVersion !== packageMetadata.version
    || health.build?.sourceCommit !== provenance.sourceCommit) {
    throw new Error('Packaged runtime provenance does not match the release metadata.');
  }

  const expectedCommit = process.env.GITHUB_SHA || process.env.OPENLABSTOCK_SOURCE_COMMIT || provenance.sourceCommit;
  if (expectedCommit || process.env.GITHUB_ACTIONS === 'true') {
    const versionOf = (name) => JSON.parse(readFileSync(path.join(temporaryRoot, 'packages', name, 'package.json'), 'utf8')).version;
    verifyRuntime(health, {
      tag: releaseArtifactNames(packageMetadata.version).releaseTag,
      commit: expectedCommit?.toLowerCase(),
      mode: 'self-hosted', packages: { core: versionOf('core'), contracts: versionOf('contracts') },
    });
  }
  const publicSettings = await fetch(`${origin}/api/public-settings`).then((response) => response.json());
  if (publicSettings.version !== packageMetadata.version) throw new Error('Public settings version does not match package.json');
  const loginResponse = await fetch(`${origin}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ username: 'admin', password }),
  });
  if (!loginResponse.ok) throw new Error(`Packaged owner login failed (${loginResponse.status})`);
  const cookie = loginResponse.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
  const bootstrapResponse = await fetch(`${origin}/api/bootstrap`, { headers: { Cookie: cookie } });
  const bootstrap = await bootstrapResponse.json();
  if (bootstrap.version !== health.version || !isDeepStrictEqual(publicSettings.build, health.build)
      || !isDeepStrictEqual(bootstrap.build, health.build)) {
    throw new Error('Packaged build differs across health, public settings and bootstrap');
  }
  if (!bootstrapResponse.ok || bootstrap.user?.role !== 'admin' || !bootstrap.user?.isOwner) throw new Error('Packaged bootstrap owner check failed');
  if (bootstrap.materials?.length !== 0 || bootstrap.transactionTotal !== 0) throw new Error('Production smoke database is not empty');

  await stopChild(child);
  child = null;
  const database = new DatabaseSync(path.join(dataDir, 'labstock.sqlite'), { readOnly: true });
  const scalar = (sql) => Object.values(database.prepare(sql).get())[0];
  const integrity = scalar('PRAGMA integrity_check');
  const foreignKeyViolation = database.prepare('PRAGMA foreign_key_check').get();
  const schemaVersion = Number(scalar("SELECT value FROM metadata WHERE key='schema_version'"));
  const owners = Number(scalar("SELECT COUNT(*) FROM users u JOIN metadata m ON m.key='owner_user_id' AND m.value=u.id WHERE u.role='admin' AND u.active=1"));
  const materials = Number(scalar('SELECT COUNT(*) FROM materials'));
  const transactions = Number(scalar('SELECT COUNT(*) FROM transactions'));
  database.close();
  if (integrity !== 'ok' || foreignKeyViolation || schemaVersion !== CURRENT_SCHEMA_VERSION || owners !== 1 || materials !== 0 || transactions !== 0) {
    throw new Error(`Packaged database check failed: ${JSON.stringify({ integrity, foreignKeyViolation, schemaVersion, owners, materials, transactions })}`);
  }

  // Build a synthetic pre-expiry-warning database from the clean smoke
  // database. The packaged server must migrate it in place and preserve data.
  const legacyDatabase = new DatabaseSync(path.join(dataDir, 'labstock.sqlite'));
  legacyDatabase.prepare(`
    INSERT INTO materials (
      id, name, category, quantity, safety_stock, unit, spec, tracking_mode,
      position_code_help, usage_context_help, active, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'release-smoke-legacy-material', 'Release smoke legacy material', 'test',
    4, 1, 'piece', '', 'quantity', '', '', 1, new Date().toISOString(),
  );
  legacyDatabase.exec('DROP INDEX IF EXISTS inventory_units_expiry_date');
  legacyDatabase.exec('ALTER TABLE inventory_units DROP COLUMN expiry_date');
  legacyDatabase.exec('ALTER TABLE materials DROP COLUMN expiry_warning_days');
  legacyDatabase.prepare("UPDATE metadata SET value = '14' WHERE key = 'schema_version'").run();
  legacyDatabase.close();

  started = startPackagedServer({ port, dataDir, password, warehouse: true });
  child = started.child;
  const upgradedHealth = await waitForHealth(origin, child, started.output);
  if (upgradedHealth.version !== packageMetadata.version) throw new Error('Migrated packaged server health version mismatch');
  const testedMaterial = await checkPackagedRegistration(origin, password);
  await stopChild(child);
  child = null;

  const upgradedDatabase = new DatabaseSync(path.join(dataDir, 'labstock.sqlite'), { readOnly: true });
  const upgradedSchemaVersion = Number(upgradedDatabase.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get()?.value);
  const upgradedExpiryColumn = upgradedDatabase.prepare('PRAGMA table_info(inventory_units)').all().some((column) => column.name === 'expiry_date');
  const upgradedWarningColumn = upgradedDatabase.prepare('PRAGMA table_info(materials)').all().some((column) => column.name === 'expiry_warning_days');
  const preservedMaterial = upgradedDatabase.prepare("SELECT quantity, expiry_warning_days FROM materials WHERE id = 'release-smoke-legacy-material'").get();
  const upgradedIntegrity = upgradedDatabase.prepare('PRAGMA integrity_check').get()?.integrity_check;
  const movement = upgradedDatabase.prepare(`SELECT quantity,
    (SELECT COUNT(*) FROM transactions WHERE material_id = materials.id AND type = 'out') AS withdrawals
    FROM materials WHERE id = ?`).get(testedMaterial);
  const violation = upgradedDatabase.prepare('PRAGMA foreign_key_check').get();
  upgradedDatabase.close();
  if (movement?.quantity !== 0.1 || movement.withdrawals !== 1 || violation) {
    throw new Error('Packaged warehouse movement did not persist correctly');
  }
  console.log('Verified packaged warehouse: migrated database, old label, decimal withdrawal and duplicate receipt');
  if (upgradedSchemaVersion !== CURRENT_SCHEMA_VERSION || !upgradedExpiryColumn || !upgradedWarningColumn
    || preservedMaterial?.quantity !== 4 || preservedMaterial?.expiry_warning_days !== 30 || upgradedIntegrity !== 'ok') {
    throw new Error(`Packaged migration check failed: ${JSON.stringify({ upgradedSchemaVersion, upgradedExpiryColumn, upgradedWarningColumn, preservedMaterial, upgradedIntegrity })}`);
  }
  console.log(`Release smoke: ${packageMetadata.version}, empty schema ${schemaVersion}, migrated schema ${upgradedSchemaVersion}, integrity ${upgradedIntegrity}`);
} finally {
  if (child) await stopChild(child);
  rmSync(temporaryRoot, { recursive: true, force: true });
}
