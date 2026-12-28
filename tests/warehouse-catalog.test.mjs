import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { warehouseCatalog, warehouseMembers } from '../src/storage/warehouse-catalog.mjs';
import { checkMaterialLabels, readMaterialLabels } from '../src/storage/material-labels.mjs';
import { randomUUID } from 'node:crypto';

test('warehouse lookups need no history, credentials or other members’ private balances', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY, name);
    INSERT INTO groups VALUES ('g', '测试组');
    CREATE TABLE users(id, name, username, role, active, group_id);
    CREATE TABLE warehouse_cards(user_id);
    INSERT INTO users VALUES ('u', 'A', 'a', 'member', 1, 'g'), ('v', 'B', 'b', 'member', 0, 'g');
    INSERT INTO warehouse_cards VALUES ('u');
    CREATE TABLE materials(id TEXT PRIMARY KEY, name, spec, unit, quantity, tracking_mode, active, category, storage_location, material_note);
    INSERT INTO materials(id,name,spec,unit,quantity,tracking_mode,active,category) VALUES ('a','普通','A%','盒',2,'quantity',1,'耗材'),
      ('b','追踪','','瓶',0,'tracked',1,'试剂'), ('c','归档','','瓶',0,'tracked',0,'隐藏');
    CREATE TABLE inventory_units(id TEXT PRIMARY KEY, material_id, unit_type, label, position_code, active);
    INSERT INTO inventory_units VALUES ('hidden','c','lot','隐藏','',1), ('inactive','b','lot','停用','',0);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5000)
      INSERT INTO inventory_units SELECT 'u'||i, 'b', 'lot', 'Lot'||i, 'A', 1 FROM n;
    CREATE TABLE inventory_statuses(id, material_id, name, sort_order, active, usable, terminal);
    INSERT INTO inventory_statuses VALUES ('s','b','新品',2,1,1,0), ('t','b','使用中',1,1,1,0),
      ('x','b','已用完',0,1,1,1), ('y','b','禁用',0,0,1,0), ('z','b','锁定',0,1,0,0);
    CREATE TABLE inventory_unit_balances(inventory_unit_id, status_id, access_scope, owner_user_id, position_code, quantity);
    CREATE INDEX by_unit ON inventory_unit_balances(inventory_unit_id);
    INSERT INTO inventory_unit_balances SELECT id,'s','shared','','',1 FROM inventory_units;
    INSERT INTO inventory_unit_balances VALUES ('u5000','t','user','u','A',2), ('u5000','t','user','v','B',3),
      ('u5000','x','shared','','',4), ('u5000','y','shared','','',5), ('u5000','z','shared','','',6);
  `);
  assert.deepEqual(warehouseMembers(db).map(row => [row.id, row.cardBound, row.groupName]), [['u', 1, '测试组']]);
  const lookup = (options = {}) => warehouseCatalog(db, { userId: 'u', ...options }).items;
  const scan = (id, type = 'unit') => lookup({ target: { type, id } });
  db.exec("UPDATE materials SET storage_location='302 室', material_note='整盒取用' WHERE id='a'");
  assert.equal(lookup({ query: '302 室' })[0].materialNote, '整盒取用');
  assert.equal(scan('a', 'material')[0].storageLocation, '302 室');
  assert.equal(lookup().length, 30);
  assert.deepEqual(warehouseCatalog(db, { categories: true }).categories, ['耗材', '试剂']);
  assert.deepEqual(warehouseCatalog(db, { categories: true, quantityOnly: true }).categories, ['耗材']);
  assert.equal(lookup({ offset: 30 })[0].id, 'u30');
  assert.equal(lookup({ category: '试剂', offset: 30 })[0].id, 'u31');
  assert.equal(warehouseCatalog(db, { userId: 'u', category: '试剂', offset: 4970 }).more, false);
  assert.equal(warehouseCatalog(db, { userId: 'u', target: { type: 'material', id: 'b' } }).more, true);
  assert.deepEqual(lookup({ category: '隐藏' }), []);
  assert.equal(lookup({ query: 'a%' })[0].id, 'a');
  assert.equal(scan('b', 'material').length, 30);
  assert.deepEqual(scan('hidden'), []);
  assert.deepEqual(scan('inactive'), []);
  const last = scan('u5000');
  assert.deepEqual(lookup({ query: 'lot5000-a' }), last);
  assert.deepEqual(last[0].statuses.map(s => s.id), ['t', 's']);
  assert.deepEqual(last[0].choices.map(c => c.quantity), [1, 2]);
  assert.deepEqual(lookup({ userId: 'v', target: { type: 'unit', id: 'u5000' } })[0].choices.map(c => c.quantity), [1, 3]);
  assert.deepEqual(lookup({ quantityOnly: true }), scan('a', 'material'));
});

test('旧耗材码只定位已核对的数量档案，不能重定向、匹配同名重建档案或覆盖库存单元', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE materials(id TEXT PRIMARY KEY, name, spec, unit, quantity, tracking_mode, active, storage_location, material_note);
    CREATE TABLE inventory_units(id TEXT PRIMARY KEY);`);
  const [id, other, old, unit] = Array.from({ length: 4 }, () => randomUUID());
  const insert = db.prepare("INSERT INTO materials(id,name,spec,unit,quantity,tracking_mode,active) VALUES (?, ?, '', '瓶', 0, 'quantity', 1)");
  insert.run(id, '试剂');
  insert.run(other, '其他');
  db.prepare('INSERT INTO inventory_units VALUES (?)').run(unit);
  const scan = () => warehouseCatalog(db, { target: { type: 'material', id: old } }).items;
  for (const labels of [[[id, other]], [[unit, id]], [[old, id], [old, other]], [[old, randomUUID()]], [['bad', id]]]) {
    assert.throws(() => checkMaterialLabels(db, labels), { statusCode: 409 });
  }
  checkMaterialLabels(db, [[old, id]], { merging: true, save: true });
  assert.throws(() => checkMaterialLabels(db, [[old, other]]), { statusCode: 409 });
  assert.equal(scan()[0].id, id);
  db.prepare('UPDATE materials SET active = 0 WHERE id = ?').run(id);
  assert.deepEqual(scan(), []);
  assert.throws(() => checkMaterialLabels(db, [[old, id]], { merging: true }), { statusCode: 409 });
  db.prepare('DELETE FROM materials WHERE id = ?').run(id);
  insert.run(randomUUID(), '试剂');
  assert.deepEqual(scan(), []);
  assert.deepEqual(readMaterialLabels(db), []);
});
