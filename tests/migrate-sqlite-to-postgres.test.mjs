import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { migrationPlan, parseArgs, readLegacyDatabase, createPlan, MigrationError } from '../scripts/migrate-sqlite-to-postgres.mjs';

const teamId = '11111111-1111-4111-8111-111111111111';
const ownerUserId = '22222222-2222-4222-8222-222222222222';
const memberUserId = '33333333-3333-4333-8333-333333333333';

async function makeDatabase() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-migration-'));
  const file = path.join(directory, 'labstock.sqlite');
  const database = new DatabaseSync(file);
  database.exec(`
    create table metadata (key text primary key, value text not null);
    insert into metadata values ('schema_version','17');
    create table settings (id integer primary key, app_name text not null, lab_name text not null, brand_icon text not null default '', show_out_of_stock_alerts integer not null default 1, show_low_stock_alerts integer not null default 1, show_expiry_alerts integer not null default 1);
    create table users (id text primary key, username text not null, name text not null, note text not null default '', role text not null, active integer not null, last_login_at text);
    create table materials (id text primary key, name text not null, category text not null, quantity real not null, safety_stock real not null, unit text not null, spec text not null, tracking_mode text not null, active integer not null, updated_at text);
    create table transactions (id text primary key, type text not null, material_id text not null, material_name text not null, quantity real not null, unit text not null, user_id text, source_type text not null, counterparty text not null, note text not null, occurred_at text, correction_of_id text);
  `);
  database.prepare('insert into settings values (1, ?, ?, ?, 1, 1, 1)').run('OpenLabStock', 'Migration Lab', '');
  database.prepare('insert into users values (?, ?, ?, ?, ?, 1, null)').run('legacy-owner', 'owner', 'Owner', '', 'owner');
  database.prepare('insert into users values (?, ?, ?, ?, ?, 1, null)').run('legacy-member', 'member', 'Member', '', 'inventory');
  database.prepare('insert into materials values (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)').run('44444444-4444-4444-8444-444444444444', 'Buffer', 'chemistry', 4, 1, 'mL', '10x', 'quantity', new Date().toISOString());
  database.prepare('insert into transactions values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('55555555-5555-4555-8555-555555555555', 'in', '44444444-4444-4444-8444-444444444444', 'Buffer', 4, 'mL', 'legacy-member', 'manual', 'supplier', 'opening balance', new Date().toISOString(), '');
  database.close();
  return { directory, file };
}

test('migration arguments require explicit source, tenant, owner and request ids', () => {
  assert.throws(() => parseArgs([]), (error) => error instanceof MigrationError && error.code === 'INVALID_ARGUMENT');
  const options = parseArgs([
    '--sqlite', 'db.sqlite', '--team-id', teamId, '--owner-user-id', ownerUserId,
    '--request-id', '66666666-6666-4666-8666-666666666666', '--json',
  ]);
  assert.equal(options.apply, false);
  assert.equal(options.json, true);
});

test('migration plan blocks active users without an Auth mapping', async () => {
  const fixture = await makeDatabase();
  try {
    const snapshot = readLegacyDatabase(fixture.file);
    const plan = migrationPlan(snapshot, {
      sqlitePath: fixture.file, teamId, ownerUserId,
      requestId: randomUUID(), userMap: {},
    });
    assert.equal(plan.status, 'blocked');
    assert.equal(plan.counts.materials, 1);
    assert.equal(plan.unmappedUsers.length, 2);
    assert(plan.errors.some((message) => message.includes('active SQLite users')));
  } finally {
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test('mapped migration plan contains no passwords and is ready', async () => {
  const fixture = await makeDatabase();
  try {
    const result = await createPlan({
      sqlitePath: fixture.file, teamId, ownerUserId,
      requestId: randomUUID(), userMap: {
        'legacy-owner': ownerUserId,
        'legacy-member': memberUserId,
      },
    });
    assert.equal(result.plan.status, 'ready');
    assert.equal(result.plan.counts.transactions, 1);
    assert.equal(result.plan.mappedUsers.length, 2);
    assert.equal(Object.hasOwn(result.plan.mappedUsers[0], 'passwordHash'), false);
  } finally {
    await rm(fixture.directory, { recursive: true, force: true });
  }
});
