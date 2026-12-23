// Opt-in: node experiments/directory/directory.mjs. No production data or server required.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listenForTest } from '../../scripts/test-http-port.mjs';
import { openStorage } from '../../storage.mjs';
import { createWarehousePull, newWarehouseReceiver, serveWarehouseBaseline } from '../../src/server/warehouse-sync.mjs';
import { createSqliteMutations } from '../../src/server/sqlite-mutations.mjs';
import { makeStore } from '../../tests/contracts/warehouse-store.mjs';
import { openDirectoryReplica } from './rxdb-directory.mjs';
import { getRxStorageLocalstorage } from 'rxdb/plugins/storage-localstorage';

const durable = 'RxDB-webstorage';

const snapshot = (step) => {
  const { groups, users } = makeStore(true);
  const group = groups[0];
  const members = Array.from({ length: 1000 }, (_, i) => ({
    id: '10000000-0000-4000-8000-' + String(i).padStart(12, '0'),
    name: '成员' + i, group_id: group.id, active: 1, username: 'member' + i,
  }));
  assert.ok(!members.some(row => row.id === users[0].id));
  if (step >= 2) members[500].active = 0;
  // Atomic edits share a single revision. The protocol has no member clock.
  if (step >= 3) {
    members[0].name = '首位改名';
    members[999].active = 0;
  }
  if (step >= 5) members[500].active = 1;
  // During downtime a previously received member disappears as well as edits
  // on both sides of the interrupted page boundary.
  if (step === 6) members.splice(1, 1);
  return {
    groups: [{ id: group.id, name: group.name, is_default: 1 }], members,
    inventory: { materials: [], inventory_units: [], inventory_statuses: [], inventory_unit_balances: [] },
  };
};

async function measure({ engine, dataDir, receiver, steps, stopAfterFirstBatch }) {
  let baseline, bytes, requests, replica;
  const center = await openStorage({ dataDir: join(dataDir, 'receiver'), createDefaultStore: () => makeStore(true), normalizeStore: s => s });
  const { withStorageMutation } = createSqliteMutations(() => center);
  const view = { warehouseSync: { checkpoint: center.readView.warehouseSync.checkpoint, readBaseline: () => baseline } };
  const server = createServer(async (req, res) => {
    const query = new URL(req.url, 'http://127.0.0.1').searchParams;
    const body = JSON.stringify(await serveWarehouseBaseline(view, receiver, query, withStorageMutation));
    bytes += Buffer.byteLength(body);
    requests++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(body);
  });
  const port = await listenForTest(server);
  const config = { ...receiver, mode: 'terminal', destination: 'http://127.0.0.1:' + port };
  let storage;
  const pull = createWarehousePull(async (apply) => {
    storage.beginWrite();
    try {
      assert.ok(await apply(storage.writeView));
      storage.commitWrite();
      return true;
    } catch (error) {
      storage.rollbackWrite();
      throw error;
    }
  });
  const results = [];
  try {
    if (engine === 'SQLite') {
      storage = await openStorage({ dataDir, createDefaultStore: () => makeStore(true), normalizeStore: store => store });
    }
    for (const step of steps) {
      baseline = snapshot(step);
      requests = bytes = 0;
      const start = performance.now();
      if (storage) {
        assert.equal(await pull(storage.readView, config, () => true), 'online');
      } else if (!replica) {
        const persistent = engine === durable
          ? { name: 'directory', storage: getRxStorageLocalstorage({ localStorage: globalThis.localStorage }) } : {};
        replica = await openDirectoryReplica(config, { batchSize: 128, ...persistent, stopAfterFirstBatch });
        await replica.state.awaitInitialReplication();
      } else {
        replica.state.reSync();
        await replica.state.awaitInSync();
      }
      results.push({ engine, step, bytes, requests, ms: performance.now() - start });
      // Verify all identities after timing, including both ends of a sparse edit.
      const actual = storage
        ? storage.readView.warehouseSync.readBaseline(config.deviceId, '').members
          .filter(row => row.id !== 'owner-1').map(row => [row.id, row.name, row.group_id, Boolean(row.active)])
        : (await replica.members.find().exec()).map(doc => [doc.id, doc.name, doc.groupId, doc.active]);
      const expected = stopAfterFirstBatch ? baseline.members.slice(0, 128) : baseline.members;
      assert.equal(actual.length, expected.length, engine + ' step ' + step + ' member count');
      assert.deepEqual(actual.sort(), expected.map(row => [row.id, row.name, row.group_id, Boolean(row.active)]));
    }
    return results;
  } finally {
    await replica?.close();
    storage?.close();
    center.close();
    server.close();
    server.closeAllConnections();
  }
}

async function runChild(input) {
  const execArgv = input.engine === durable
    ? ['--experimental-webstorage', '--localstorage-file=' + join(input.dataDir, 'directory.sqlite')] : [];
  const child = fork(new URL(import.meta.url), [], { timeout: 30_000, execArgv });
  const exited = once(child, 'exit');
  let results;
  child.once('message', message => { results = message; });
  child.send(input);
  const [code, signal] = await exited;
  assert.equal(code, 0, 'Directory benchmark failed: ' + (signal ?? code));
  assert.equal(results.length, input.steps.length);
  return results;
}

async function resumePartialDirectory(restartStep) {
  const dataDir = await mkdtemp(join(tmpdir(), 'ols-directory-resume-'));
  const input = { engine: durable, dataDir, receiver: newWarehouseReceiver(), steps: [0] };
  try {
    await runChild({ ...input, stopAfterFirstBatch: true });
    await runChild({ ...input, steps: [restartStep] });
    console.log('RxDB: resumed after 128/1000 members, directory ' + (restartStep ? 'changed' : 'unchanged'));
  } finally {
    await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function compare() {
  const labels = ['initial', 'idle', 'disable', 'sparse pair', 'restart unchanged', 'restart changed'];
  const results = [];
  for (const engine of ['SQLite', 'RxDB-memory', durable]) {
    const samples = [];
    for (let trial = 0; trial < 3; trial++) {
      const dataDir = await mkdtemp(join(tmpdir(), 'ols-directory-bench-'));
      const receiver = newWarehouseReceiver();
      try {
        // Restart both ends, reusing only the durable state on disk.
        for (const steps of [[0, 1, 2, 3], [4], [5]]) {
          samples.push(...await runChild({ engine, dataDir, receiver, steps }));
        }
      } finally {
        await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
      }
    }
    for (const [step, scenario] of labels.entries()) {
      const rows = samples.filter(row => row.step === step).sort((a, b) => a.ms - b.ms);
      const { bytes, requests, ms } = rows[1];
      assert.ok(requests > 0);
      if (step === 2 || step === 3 || (step === 4 && engine !== 'RxDB-memory')) assert.ok(bytes < 1024);
      if (step === 5 && engine === 'SQLite') assert.ok(rows.every(row => row.bytes < 1024));
      results.push({ engine, scenario, requests, jsonBytes: bytes, medianMs: ms.toFixed(1) });
    }
  }
  console.table(results);
}

if (process.send) {
  const [input] = await once(process, 'message');
  process.send(await measure(input));
  process.disconnect();
} else {
  await resumePartialDirectory(0);
  await resumePartialDirectory(6);
  if (!process.argv.includes('--resume-only')) await compare();
}
