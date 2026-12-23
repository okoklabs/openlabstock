import { addQuantity } from './quantity.mjs';
import { materialIdPattern } from './qr.mjs';

const migrationError = message => Object.assign(new Error(message), { statusCode: 409 });

function uniqueRows(rows, key = row => row.id) {
  const ids = new Set();
  for (const row of rows) {
    const id = key(row);
    if (ids.has(id)) throw migrationError('迁入数据含有重复记录，未迁入。');
    ids.add(id);
  }
  return ids;
}

export function checkMigrationBalances({ inventory, members, groups }, history) {
  for (const rows of [groups, members, inventory.materials, inventory.inventory_units,
    inventory.inventory_statuses, history.transactions, history.inventory_events]) {
    if (rows.some(row => !materialIdPattern.test(row.id))) throw migrationError('迁入记录编号无效。');
    uniqueRows(rows, row => row.id.toLowerCase());
  }
  const groupIds = new Set(groups.map(group => group.id));
  const memberIds = new Set(members.map(member => member.id));
  uniqueRows(members, member => member.username.toLowerCase());
  if (groups.some(group => !group.name.trim()) || members.some(member => !member.name.trim() || !groupIds.has(member.group_id))) {
    throw migrationError('请核对成员姓名和所属分组。');
  }
  const materials = new Map(inventory.materials.map(item => [item.id, item]));
  if (inventory.materials.some(item => !item.name.trim() || !item.unit.trim() || !['quantity', 'tracked', 'stateful'].includes(item.tracking_mode)
      || (!item.active && item.quantity !== 0))
    || inventory.inventory_units.some(unit => !materials.has(unit.material_id) || !['aggregate', 'lot', 'container', 'position'].includes(unit.unit_type))
    || inventory.inventory_statuses.some(status => !materials.has(status.material_id))) {
    throw migrationError('请核对耗材档案、库存单元与状态。');
  }
  uniqueRows(inventory.inventory_unit_balances, row => JSON.stringify([
    row.inventory_unit_id, row.status_id, row.access_scope, row.owner_user_id, row.position_code,
  ]));
  const totals = new Map();
  const units = new Map(inventory.inventory_units.map(unit => [unit.id, unit.material_id]));
  const statuses = new Map(inventory.inventory_statuses.map(status => [status.id, status.material_id]));
  const unitTotals = new Map();
  const add = (map, id, delta) => {
    const sum = addQuantity(map.get(id) ?? 0, delta);
    if (sum === null) throw migrationError('迁入数量无法精确核对。');
    map.set(id, sum);
  };
  // Historical references can outlive the associated user, group, material or unit.
  for (const rows of [history.transactions, history.inventory_events]) {
    for (const row of rows) {
      if (!materialIdPattern.test(row.material_id) || !materialIdPattern.test(row.user_id)
        || row.quantity <= 0 || !Number.isFinite(Date.parse(row.occurred_at))
        || (row.inventory_unit_id && units.has(row.inventory_unit_id) && units.get(row.inventory_unit_id) !== row.material_id)) {
        throw migrationError('请核对历史流水中的耗材、成员、数量和时间。');
      }
    }
  }
  for (const row of history.transactions) {
    if (!['in', 'out'].includes(row.type) || !['manual', 'inventory_adjustment'].includes(row.source_type)
      || !['stock', 'dispose'].includes(row.operation)) throw migrationError('出入库流水类型无效。');
    add(totals, row.material_id, row.type === 'in' ? row.quantity : -row.quantity);
  }
  for (const row of history.inventory_events) {
    if (!['use', 'use_correction', 'state_change', 'access_change', 'transfer', 'dispose', 'adjustment'].includes(row.event_type)) {
      throw migrationError('库存事件类型无效。');
    }
  }
  for (const row of inventory.inventory_unit_balances) {
    const id = units.get(row.inventory_unit_id);
    if (!id || statuses.get(row.status_id) !== id || materials.get(id).tracking_mode === 'quantity') {
      throw migrationError('库存单元和状态不匹配。');
    }
    if (row.quantity <= 0 || !(row.access_scope === 'shared' && row.owner_user_id === ''
      || row.access_scope === 'user' && memberIds.has(row.owner_user_id))) throw migrationError('库存单元数量或归属无效。');
    add(unitTotals, id, row.quantity);
  }
  for (const item of inventory.materials) {
    const balance = item.tracking_mode === 'quantity' ? totals : unitTotals;
    if (item.quantity !== (balance.get(item.id) ?? 0)) throw migrationError('库存与流水或库存单元余额不一致，未迁入。');
  }
}
