import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { portableWorkspace } from '../src/server/portable-workspace.mjs';
import { pairingDifferences } from '../src/storage/warehouse-sync.mjs';

test('首次核对按标识区分同名耗材，零库存不等于没有档案', () => {
  const item = (id, quantity) => ({ id, name: '试纸', quantity, unit: '盒' });
  const baseline = materials => ({ groups: [], members: [], inventory: {
    materials, inventory_statuses: [], inventory_units: [], inventory_unit_balances: [],
  } });
  const diff = pairingDifferences(baseline([item('a', 0), item('b', 3)]),
    baseline([item('b', 4), item('c', 0)]), 'unverified');
  assert.equal(diff.onlyLocal, 1);
  assert.equal(diff.onlyRemote, 1);
  assert.equal(diff.quantities, 1);
  assert.deepEqual(diff.examples.map(row => [row.local, row.remote]), [['0 盒', null], ['3 盒', '4 盒'], [null, '0 盒']]);
});

test('旧版预约连接不会在重启时创建第二份库存', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ols-legacy-selection-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profile = portableWorkspace(dir);
  mkdirSync(profile.paths('local').dataDir);
  new DatabaseSync(profile.paths('local').databasePath).close();
  assert.throws(() => profile.schedule('local', 'connected'), /不需要切换/);
  writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify({ active: 'local', next: 'connected' }));
  assert.equal(profile.prepareStart().slot, 'local');
  assert.equal(profile.status().next, null);
  assert.equal(existsSync(profile.paths('connected').dataDir), false);
});

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ols-workspace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = portableWorkspace(dir);
  for (const slot of ['local', 'connected']) {
    const paths = workspace.paths(slot);
    mkdirSync(paths.dataDir, { recursive: true });
    const db = new DatabaseSync(paths.databasePath);
    db.exec('CREATE TABLE warehouse_sync_outbox (state TEXT)');
    db.close();
  }
  return workspace;
}

test('workspace switch is cancellable and not committed on interrupted setup', (t) => {
  const profile = fixture(t);
  assert.throws(() => profile.schedule('local', '../other'));
  assert.throws(() => profile.schedule('connected', 'local'));
  assert.notEqual(profile.paths('connected').backupDir, profile.paths('local').backupDir);
  profile.schedule('local', 'connected');
  profile.schedule('local', null);
  assert.equal(profile.prepareStart().slot, 'local');
  profile.schedule('local', 'connected');
  assert.equal(profile.prepareStart().slot, 'connected');
  assert.equal(profile.prepareStart().slot, 'local');
});

test('new unsent or conflicting records after scheduling prevent the switch on restart', (t) => {
  const profile = fixture(t);
  profile.schedule('local', 'connected');
  profile.prepareStart().commit();
  for (const state of ['pending', 'conflict', 'applied']) {
    profile.schedule('connected', 'local');
    const db = new DatabaseSync(profile.paths('connected').databasePath);
    db.exec('DELETE FROM warehouse_sync_outbox');
    db.prepare('INSERT INTO warehouse_sync_outbox VALUES (?)').run(state);
    db.close();
    const start = profile.prepareStart();
    assert.equal(start.slot, state === 'applied' ? 'local' : 'connected');
    start.commit();
    assert.equal(profile.status().next, null);
    assert.equal(profile.status().active, start.slot);
  }
});
