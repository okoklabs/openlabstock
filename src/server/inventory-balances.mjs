import { addQuantity } from '../../packages/core/src/domain/inventory/quantity.mjs';
import { balancesForUnit, inventorySummary, inventoryUnitDisplayLabel } from '../../packages/core/src/domain/inventory/detail.mjs';

export function balanceIdentity({ inventoryUnitId, statusId, accessScope, ownerUserId = '', positionCode = '' }) {
  return `${inventoryUnitId}|${statusId}|${accessScope}|${ownerUserId}|${positionCode}`;
}

export function addUnitQuantity(current, delta) {
  const next = addQuantity(current, delta);
  if (next === null) throw Object.assign(new Error('库存单元数量无法精确记录，请检查数量和小数位数。'), { statusCode: 409 });
  return next;
}

export function upsertInventoryBalance(store, identity, delta) {
  const index = store.inventoryUnitBalances.findIndex((balance) => balanceIdentity(balance) === balanceIdentity(identity));
  const current = index >= 0 ? store.inventoryUnitBalances[index].quantity : 0;
  const next = addUnitQuantity(current, delta);
  if (next < 0) throw Object.assign(new Error(`库存单元数量不足，当前仅 ${current}`), { statusCode: 409 });
  if (next === 0) {
    if (index >= 0) store.inventoryUnitBalances.splice(index, 1);
    return 0;
  }
  if (index >= 0) store.inventoryUnitBalances[index].quantity = next;
  else store.inventoryUnitBalances.push({ ...identity, ownerUserId: identity.ownerUserId ?? '', positionCode: identity.positionCode ?? '', quantity: next });
  return next;
}

export function refreshTrackedMaterialQuantity(store, material) {
  const summary = inventorySummary(store, material.id);
  material.quantity = summary.total;
  material.updatedAt = new Date().toISOString();
  return summary;
}

export function normalizedPositionCode(value) {
  const positionCode = String(value ?? '').trim();
  if (positionCode.length > 40) throw Object.assign(new Error('位置编号不能超过 40 个字符'), { statusCode: 400 });
  return positionCode;
}

export function assertPositionBalance(store, identity, quantity, { ignoreIdentity = null } = {}) {
  const positionCode = String(identity.positionCode ?? '').trim();
  if (!positionCode) return;
  if (Number(quantity) !== 1) {
    throw Object.assign(new Error('填写位置编号时，每个位置的数量必须为 1'), { statusCode: 400 });
  }
  const conflict = store.inventoryUnitBalances.find((balance) => {
    if (balance.inventoryUnitId !== identity.inventoryUnitId || balance.positionCode !== positionCode || balance.quantity <= 0) return false;
    return !ignoreIdentity || balanceIdentity(balance) !== balanceIdentity(ignoreIdentity);
  });
  if (conflict) {
    throw Object.assign(new Error(`位置“${positionCode}”已经在该库存单元中占用，请先选择已有明细或调整原位置`), { statusCode: 409 });
  }
}

export function inventoryAnomaliesForStore(store, { materialId = '' } = {}) {
  const materialById = new Map(store.materials.map((material) => [material.id, material]));
  const unitById = new Map(store.inventoryUnits
    .filter((unit) => !materialId || unit.materialId === materialId)
    .map((unit) => [unit.id, unit]));
  const statusById = new Map(store.inventoryStatuses.map((status) => [status.id, status]));
  const userById = new Map(store.users.map((candidate) => [candidate.id, candidate]));
  const groups = new Map();

  for (const balance of store.inventoryUnitBalances) {
    const unit = unitById.get(balance.inventoryUnitId);
    const positionCode = String(balance.positionCode ?? '').trim();
    if (!unit || !positionCode || balance.quantity <= 0) continue;
    const key = `${unit.id}|${positionCode}`;
    const group = groups.get(key) ?? { unit, positionCode, balances: [] };
    group.balances.push(balance);
    groups.set(key, group);
  }

  const positionAnomalies = [...groups.values()].flatMap(({ unit, positionCode, balances }) => {
    const duplicate = balances.length > 1;
    const invalidQuantities = balances.some((balance) => balance.quantity !== 1);
    if (!duplicate && !invalidQuantities) return [];
    const material = materialById.get(unit.materialId);
    return [{
      id: `${unit.id}|${positionCode}`,
      type: 'position_conflict',
      materialId: unit.materialId,
      materialName: material?.name ?? '未知耗材',
      materialUnit: material?.unit ?? '件',
      inventoryUnitId: unit.id,
      inventoryUnitLabel: inventoryUnitDisplayLabel(unit),
      positionCode,
      duplicate,
      invalidQuantities,
      totalQuantity: balances.reduce((sum, balance) => sum + balance.quantity, 0),
      entries: balances.map((balance) => {
        const status = statusById.get(balance.statusId);
        const owner = userById.get(balance.ownerUserId);
        return {
          statusId: balance.statusId,
          statusName: status?.name ?? '未知状态',
          accessScope: balance.accessScope,
          ownerUserId: balance.ownerUserId,
          ownerName: balance.accessScope === 'user' ? owner?.name ?? '成员已停用或删除' : '',
          positionCode,
          displayCode: inventoryUnitDisplayLabel(unit, positionCode),
          quantity: balance.quantity,
          repairable: balance.quantity >= 1 && Number.isSafeInteger(balance.quantity),
        };
      }).sort((left, right) => left.statusName.localeCompare(right.statusName, 'zh-CN')
        || left.ownerName.localeCompare(right.ownerName, 'zh-CN')),
    }];
  });

  const capacityAnomalies = [...unitById.values()].flatMap((unit) => {
    const totalQuantity = totalForUnit(store, unit.id);
    if (unit.capacity <= 0 || totalQuantity <= unit.capacity + 1e-9) return [];
    const material = materialById.get(unit.materialId);
    return [{
      id: `${unit.id}|capacity`,
      type: 'capacity_exceeded',
      materialId: unit.materialId,
      materialName: material?.name ?? '未知耗材',
      materialUnit: material?.unit ?? '件',
      inventoryUnitId: unit.id,
      inventoryUnitLabel: inventoryUnitDisplayLabel(unit),
      positionCode: '',
      duplicate: false,
      invalidQuantities: false,
      capacity: unit.capacity,
      totalQuantity,
      entries: [],
    }];
  });

  const quantityAnomalies = store.materials
    .filter((material) => !materialId || material.id === materialId)
    .flatMap((material) => {
    if (material.trackingMode === 'quantity') return [];
    const currentTotal = inventorySummary(store, material.id).total;
    if (Math.abs(material.quantity - currentTotal) <= 1e-9) return [];
    return [{
      id: `${material.id}|quantity`,
      type: 'material_quantity_mismatch',
      materialId: material.id,
      materialName: material.name,
      materialUnit: material.unit,
      inventoryUnitId: '',
      inventoryUnitLabel: '',
      positionCode: '',
      duplicate: false,
      invalidQuantities: false,
      storedQuantity: material.quantity,
      totalQuantity: currentTotal,
      entries: [],
    }];
  });

  return [...positionAnomalies, ...capacityAnomalies, ...quantityAnomalies]
    .sort((left, right) => left.materialName.localeCompare(right.materialName, 'zh-CN')
      || left.inventoryUnitLabel.localeCompare(right.inventoryUnitLabel, 'zh-CN', { numeric: true })
      || left.positionCode.localeCompare(right.positionCode, 'zh-CN', { numeric: true }));
}

export function totalForUnit(store, unitId) {
  return balancesForUnit(store, unitId).reduce((sum, balance) => addUnitQuantity(sum, balance.quantity), 0);
}

export function assertUnitCapacity(store, unit, delta) {
  if (unit.capacity > 0 && addUnitQuantity(totalForUnit(store, unit.id), delta) > unit.capacity) {
    throw Object.assign(new Error(`操作后数量将超过库存单元容量 ${unit.capacity}`), { statusCode: 409 });
  }
}
