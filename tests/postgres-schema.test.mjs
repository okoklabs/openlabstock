import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const schemaPath = path.join(root, 'deploy', 'postgres', 'schema.sql');

test('shared PostgreSQL prototype keeps the tenant boundary in every business table', async () => {
  const sql = await readFile(schemaPath, 'utf8');
  for (const table of ['settings', 'materials', 'inventory_statuses', 'inventory_units', 'inventory_unit_balances', 'inventory_events', 'transactions', 'stocktakes', 'stocktake_items', 'audit_logs']) {
    const tableMatch = sql.match(new RegExp(`create table okklab_shared\\.${table} \\(([\\s\\S]*?)\\n\\);`, 'i'));
    assert.ok(tableMatch, `${table} table definition is missing`);
    assert.match(tableMatch[1], /team_id uuid not null/i);
    assert.match(sql, new RegExp(`alter table okklab_shared\\.${table} enable row level security`, 'i'));
    assert.match(sql, new RegExp(`alter table okklab_shared\\.${table} force row level security`, 'i'));
  }
  assert.match(sql, /foreign key \(team_id, material_id\)[\s\S]*references okklab_shared\.materials\(team_id, id\)/i);
  assert.match(sql, /foreign key \(team_id, correction_of_id\)[\s\S]*references okklab_shared\.transactions\(team_id, id\)/i);
  assert.match(sql, /foreign key \(team_id, inventory_unit_id\)[\s\S]*references okklab_shared\.inventory_units\(team_id, id\)/i);
  assert.match(sql, /foreign key \(team_id, from_status_id\)[\s\S]*references okklab_shared\.inventory_statuses\(team_id, id\)/i);
  assert.match(sql, /foreign key \(team_id, to_status_id\)[\s\S]*references okklab_shared\.inventory_statuses\(team_id, id\)/i);
  assert.match(sql, /foreign key \(team_id, stocktake_id\)[\s\S]*references okklab_shared\.stocktakes\(team_id, id\)/i);
  assert.match(sql, /current_setting\('app\.tenant_id', true\)/i);
  assert.match(sql, /current_setting\('app\.actor_user_id', true\)/i);
  assert.match(sql, /join auth\.users account/i);
  assert.match(sql, /account\.email_confirmed_at is not null/i);
  assert.match(sql, /tracking_mode text not null default 'quantity'/i);
  assert.match(sql, /expiry_warning_days integer not null default 30/i);
  assert.match(sql, /source_type text not null default 'manual'/i);
  assert.match(sql, /operation text not null default 'stock'/i);
  assert.match(sql, /inventory_unit_id uuid/i);
});

test('shared schema is explicitly opt-in and does not contain production startup commands', async () => {
  const sql = await readFile(schemaPath, 'utf8');
  assert.match(sql, /not an automatic production migration/i);
  assert.doesNotMatch(sql, /docker compose|systemctl|curl\s+-/i);
});

