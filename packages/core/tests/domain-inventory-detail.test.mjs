import assert from 'node:assert/strict';
import test from 'node:test';
import {
  balancesForUnit,
  inventoryOverview,
  inventorySummary,
  inventoryUnitDisplayLabel,
  inventoryUnitPayload,
  inventoryUnitPayloads,
  statusesForMaterial,
} from '../src/domain/inventory/detail.mjs';

const emptyStore = () => ({
  materials: [],
  inventoryStatuses: [],
  inventoryUnits: [],
  inventoryUnitBalances: [],
  users: [],
});

test('inventory labels, status ordering, and unit balance selection are deterministic', () => {
  const store = emptyStore();
  store.inventoryStatuses = [
    { id: 'status-b', materialId: 'material-1', name: '可用', sortOrder: 2, active: true },
    { id: 'status-a', materialId: 'material-1', name: '待处理', sortOrder: 1, active: true },
    { id: 'status-inactive', materialId: 'material-1', name: '归档状态', sortOrder: 3, active: false },
  ];
  store.inventoryUnitBalances = [
    { inventoryUnitId: 'unit-1', statusId: 'status-a', quantity: 2 },
    { inventoryUnitId: 'unit-2', statusId: 'status-b', quantity: 4 },
  ];

  assert.equal(inventoryUnitDisplayLabel({ unitType: 'aggregate', label: 'box' }), '总库存');
  assert.equal(inventoryUnitDisplayLabel({ unitType: 'container', label: 'box-1', positionCode: 'A' }, 'B'), 'box-1-A-B');
  assert.equal(inventoryUnitDisplayLabel({ unitType: 'container', label: '' }), '未命名单元');
  assert.deepEqual(statusesForMaterial(store, 'material-1').map((status) => status.id), ['status-a', 'status-b']);
  assert.deepEqual(statusesForMaterial(store, 'material-1', { includeInactive: true }).map((status) => status.id), [
    'status-a', 'status-b', 'status-inactive',
  ]);
  assert.deepEqual(balancesForUnit(store, 'unit-1'), [store.inventoryUnitBalances[0]]);
});

test('overview matches individual summaries and only alerts for visible, active, nonempty units', () => {
  const store = emptyStore();
  const now = Date.UTC(2026, 0, 1, 12);
  store.materials = ['a', 'b', 'hidden', 'empty'].map((id) => ({ id, name: id, expiryWarningDays: 2, unit: '瓶' }));
  store.inventoryStatuses = store.materials.map(({ id }) => ({ id, materialId: id, active: true, usable: true }));
  const add = (id, materialId, expiryDate, active, quantities) => {
    store.inventoryUnits.push({ id, materialId, expiryDate, active, label: id });
    for (const quantity of quantities) {
      store.inventoryUnitBalances.push({ inventoryUnitId: id, statusId: materialId, quantity, accessScope: 'shared' });
    }
  };
  add('soon', 'a', '2026-01-03', true, [2, 3]);
  add('no-date', 'a', '', true, [4]);
  add('expired', 'b', '2025-12-31', true, [1]);
  add('inactive', 'b', '2025-12-31', false, [100]);
  add('hidden', 'hidden', '2025-12-31', true, [100]);
  add('zero', 'a', '2025-12-31', true, []);
  add('later', 'b', '2026-01-04', true, [2]);
  const visible = store.materials.filter(({ id }) => id !== 'hidden');
  const { summaries, expiryAlerts } = inventoryOverview(store, visible, now);
  assert.deepEqual(summaries, new Map(visible.map(({ id }) => [id, inventorySummary(store, id, now)])));
  assert.deepEqual(expiryAlerts.map(({ inventoryUnitId, quantity, status }) => [inventoryUnitId, quantity, status]),
    [['expired', 1, 'expired'], ['soon', 5, 'expiring']]);
});

test('inventory summary counts only active units and separates usability, access, and expiry', () => {
  const store = emptyStore();
  store.materials = [{ id: 'material-1', expiryWarningDays: 30 }];
  store.inventoryStatuses = [
    { id: 'usable', materialId: 'material-1', name: '可用', sortOrder: 1, active: true, usable: true },
    { id: 'hold', materialId: 'material-1', name: '待处理', sortOrder: 2, active: true, usable: false },
    { id: 'retired', materialId: 'material-1', name: '旧状态', sortOrder: 3, active: false, usable: false },
  ];
  store.inventoryUnits = [
    { id: 'expiring', materialId: 'material-1', active: true, expiryDate: '2026-01-01' },
    { id: 'expired', materialId: 'material-1', active: true, expiryDate: '2025-12-31' },
    { id: 'undated', materialId: 'material-1', active: true, expiryDate: '' },
    { id: 'inactive', materialId: 'material-1', active: false, expiryDate: '' },
  ];
  store.inventoryUnitBalances = [
    { inventoryUnitId: 'expiring', statusId: 'usable', accessScope: 'shared', quantity: 3 },
    { inventoryUnitId: 'expired', statusId: 'usable', accessScope: 'user', quantity: 2 },
    { inventoryUnitId: 'undated', statusId: 'hold', accessScope: 'user', quantity: 1 },
    { inventoryUnitId: 'expiring', statusId: 'retired', accessScope: 'shared', quantity: 4 },
    { inventoryUnitId: 'inactive', statusId: 'usable', accessScope: 'shared', quantity: 100 },
  ];

  assert.deepEqual(inventorySummary(store, 'material-1', Date.UTC(2026, 0, 1, 12)), {
    materialId: 'material-1',
    total: 10,
    usable: 3,
    unavailable: 7,
    shared: 7,
    reserved: 3,
    sharedUsable: 3,
    reservedUsable: 0,
    expired: 2,
    expiring: 7,
    expiryWarningDays: 30,
    unitCount: 3,
    activeUnitCount: 3,
    statuses: [
      { id: 'usable', materialId: 'material-1', name: '可用', sortOrder: 1, active: true, usable: true, quantity: 5 },
      { id: 'hold', materialId: 'material-1', name: '待处理', sortOrder: 2, active: true, usable: false, quantity: 1 },
      { id: 'retired', materialId: 'material-1', name: '旧状态', sortOrder: 3, active: false, usable: false, quantity: 4 },
    ],
  });
});

test('batch unit payloads isolate balances and preserve the snapshot time at expiry', () => {
  const store = emptyStore();
  store.materials = [{ id: 'a', expiryWarningDays: 0 }, { id: 'b', expiryWarningDays: 30 }];
  const units = ['b', 'a'].map((id) => ({ id, materialId: id, expiryDate: '2026-01-31' }));
  store.inventoryUnitBalances = [
    { inventoryUnitId: 'a', quantity: 2 }, { inventoryUnitId: 'hidden', quantity: 99 },
  ];
  const before = Date.UTC(2026, 0, 30, 23, 59, 59, 999);
  const batch = inventoryUnitPayloads(store, units, before);
  assert.deepEqual(batch, units.map((unit) => inventoryUnitPayload(store, unit, before)));
  assert.deepEqual(batch.map(({ quantity, expiry }) => [quantity, expiry.status]), [[0, 'expiring'], [2, 'normal']]);
  const after = inventoryUnitPayloads(store, units, Date.UTC(2026, 1, 1));
  assert.equal(after[1].balances[0].expiry.status, 'expired');
  assert.equal(batch[1].balances[0].expiry.status, 'normal');
});

test('inventory unit payload includes status, owner, and expiry projections in display order', () => {
  const store = emptyStore();
  store.materials = [{ id: 'material-1', expiryWarningDays: 30 }];
  store.inventoryStatuses = [{ id: 'usable', name: '可用', usable: true, terminal: false }];
  store.users = [{ id: 'owner-1', name: '李明' }];
  store.inventoryUnitBalances = [
    { inventoryUnitId: 'unit-1', statusId: 'usable', ownerUserId: 'owner-1', accessScope: 'user', positionCode: 'A-10', quantity: 1 },
    { inventoryUnitId: 'unit-1', statusId: 'usable', ownerUserId: '', accessScope: 'shared', positionCode: 'A-2', quantity: 2 },
  ];
  const unit = { id: 'unit-1', materialId: 'material-1', unitType: 'container', label: 'box', positionCode: '', expiryDate: '2026-01-31' };
  const payload = inventoryUnitPayload(store, unit, Date.UTC(2026, 0, 1, 12));

  assert.equal(payload.quantity, 3);
  assert.equal(payload.displayLabel, 'box');
  assert.equal(payload.expiry.status, 'expiring');
  assert.deepEqual(payload.balances.map((balance) => balance.displayCode), ['box-A-2', 'box-A-10']);
  assert.equal(payload.balances[0].ownerName, '');
  assert.equal(payload.balances[1].ownerName, '李明');
  assert.ok(payload.balances.every((balance) => balance.usable && !balance.terminal && balance.expiry.status === 'expiring'));
});
