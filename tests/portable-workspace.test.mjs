import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { portableWorkspace } from '../src/server/portable-workspace.mjs';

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
