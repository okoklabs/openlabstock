import { inventoryExpiryInfo, normalizeExpiryWarningDays } from './expiry.mjs';
import { addReportedQuantity } from './quantity.mjs';

export function inventoryUnitDisplayLabel(unit, positionCode = '') {
  if (unit.unitType === 'aggregate') return '总库存';
  return [unit.label, unit.positionCode, positionCode].filter(Boolean).join('-') || '未命名单元';
}

export function statusesForMaterial(store, materialId, { includeInactive = false } = {}) {
  return store.inventoryStatuses
    .filter((status) => status.materialId === materialId && (includeInactive || status.active))
    .sort((left, right) => left.sortOrder - right.sortOrder || left.name.localeCompare(right.name, 'zh-CN'));
}

export function balancesForUnit(store, unitId) {
  return store.inventoryUnitBalances.filter((balance) => balance.inventoryUnitId === unitId);
}

export function inventorySummary(store, materialId, nowMs = Date.now()) {
  const material = store.materials.find((candidate) => candidate.id === materialId);
  const expiryWarningDays = normalizeExpiryWarningDays(material?.expiryWarningDays);
  const statuses = statusesForMaterial(store, materialId, { includeInactive: true });
  const statusById = new Map(statuses.map((status) => [status.id, status]));
  const unitIds = new Set(store.inventoryUnits.filter((unit) => unit.materialId === materialId && unit.active).map((unit) => unit.id));
  const byStatus = new Map(statuses.map((status) => [status.id, 0]));
  let total = 0;
  let usable = 0;
  let shared = 0;
  let reserved = 0;
  let sharedUsable = 0;
  let reservedUsable = 0;
  let expired = 0;
  let expiring = 0;
  const nonemptyUnitIds = new Set();
  const unitById = new Map(store.inventoryUnits.map((unit) => [unit.id, unit]));
  for (const balance of store.inventoryUnitBalances) {
    if (!unitIds.has(balance.inventoryUnitId)) continue;
    const status = statusById.get(balance.statusId);
    nonemptyUnitIds.add(balance.inventoryUnitId);
    const expiryStatus = inventoryExpiryInfo(unitById.get(balance.inventoryUnitId)?.expiryDate, nowMs, expiryWarningDays).status;
    const expiryUsable = expiryStatus !== 'expired';
    if (expiryStatus === 'expired') expired = addReportedQuantity(expired, balance.quantity);
    if (expiryStatus === 'expiring') expiring = addReportedQuantity(expiring, balance.quantity);
    total = addReportedQuantity(total, balance.quantity);
    if (status?.usable && expiryUsable) usable = addReportedQuantity(usable, balance.quantity);
    if (balance.accessScope === 'shared') {
      shared = addReportedQuantity(shared, balance.quantity);
      if (status?.usable && expiryUsable) sharedUsable = addReportedQuantity(sharedUsable, balance.quantity);
    } else {
      reserved = addReportedQuantity(reserved, balance.quantity);
      if (status?.usable && expiryUsable) reservedUsable = addReportedQuantity(reservedUsable, balance.quantity);
    }
    byStatus.set(balance.statusId, addReportedQuantity(byStatus.get(balance.statusId) ?? 0, balance.quantity));
  }
  return {
    materialId,
    total,
    usable,
    unavailable: Math.max(0, addReportedQuantity(total, -usable)),
    shared,
    reserved,
    sharedUsable,
    reservedUsable,
    expired,
    expiring,
    expiryWarningDays,
    unitCount: nonemptyUnitIds.size,
    activeUnitCount: unitIds.size,
    statuses: statuses.map((status) => ({ ...status, quantity: byStatus.get(status.id) ?? 0 })),
  };
}

// Index one read snapshot only. Detail and dashboard keep the same stock rules.
export function inventoryOverview(store, materials, nowMs = Date.now()) {
  const byMaterial = new Map(materials.map((material) => [material.id, {
    materials: [material], inventoryStatuses: [], inventoryUnits: [], inventoryUnitBalances: [],
  }]));
  for (const status of store.inventoryStatuses) byMaterial.get(status.materialId)?.inventoryStatuses.push(status);
  const byUnit = new Map();
  for (const unit of store.inventoryUnits) {
    const group = byMaterial.get(unit.materialId);
    if (!group || !unit.active) continue;
    group.inventoryUnits.push(unit);
    byUnit.set(unit.id, group);
  }
  const totals = new Map();
  for (const balance of store.inventoryUnitBalances) {
    const id = balance.inventoryUnitId;
    const group = byUnit.get(id);
    if (!group) continue;
    group.inventoryUnitBalances.push(balance);
    totals.set(id, addReportedQuantity(totals.get(id) ?? 0, balance.quantity));
  }
  const summaries = new Map();
  for (const [id, group] of byMaterial) summaries.set(id, inventorySummary(group, id, nowMs));
  const expiryAlerts = [];
  for (const unit of store.inventoryUnits) {
    const quantity = totals.get(unit.id);
    if (!(quantity > 0) || !unit.expiryDate) continue;
    const [material] = byUnit.get(unit.id).materials;
    const expiry = inventoryExpiryInfo(unit.expiryDate, nowMs, material.expiryWarningDays);
    if (expiry.status !== 'expiring' && expiry.status !== 'expired') continue;
    expiryAlerts.push({
      materialId: material.id, materialName: material.name, inventoryUnitId: unit.id,
      inventoryUnitLabel: inventoryUnitDisplayLabel(unit), expiryDate: expiry.expiryDate,
      status: expiry.status, daysRemaining: expiry.daysRemaining, quantity, unit: material.unit,
    });
  }
  expiryAlerts.sort((left, right) => left.daysRemaining - right.daysRemaining);
  return { summaries, expiryAlerts };
}

export function inventoryUnitPayload(store, unit, nowMs = Date.now()) {
  const material = store.materials.find((candidate) => candidate.id === unit.materialId);
  const expiry = inventoryExpiryInfo(unit.expiryDate, nowMs, material?.expiryWarningDays);
  return unitPayload(unit, expiry, balancesForUnit(store, unit.id), unitLookups(store));
}

function unitLookups(store) {
  return {
    statusById: new Map(store.inventoryStatuses.map((status) => [status.id, status])),
    userById: new Map(store.users.map((user) => [user.id, user])),
  };
}

export function inventoryUnitPayloads(store, units, nowMs = Date.now()) {
  if (!units.length) return [];
  const materialById = new Map(store.materials.map((material) => [material.id, material]));
  const lookups = unitLookups(store);
  const byUnit = new Map(units.map(({ id }) => [id, []]));
  for (const balance of store.inventoryUnitBalances) byUnit.get(balance.inventoryUnitId)?.push(balance);
  return units.map((unit) => {
    const expiry = inventoryExpiryInfo(unit.expiryDate, nowMs, materialById.get(unit.materialId)?.expiryWarningDays);
    return unitPayload(unit, expiry, byUnit.get(unit.id), lookups);
  });
}

function unitPayload(unit, expiry, rows, { statusById, userById }) {
  const balances = rows.map((balance) => {
    const status = statusById.get(balance.statusId);
    const owner = userById.get(balance.ownerUserId);
    return {
      ...balance,
      statusName: status?.name ?? '未知状态',
      usable: status?.usable ?? false,
      terminal: status?.terminal ?? false,
      ownerName: balance.accessScope === 'user' ? owner?.name ?? '成员已停用或删除' : '',
      displayCode: inventoryUnitDisplayLabel(unit, balance.positionCode),
      expiry,
    };
  }).sort((left, right) => left.displayCode.localeCompare(right.displayCode, 'zh-CN', { numeric: true })
    || left.statusName.localeCompare(right.statusName, 'zh-CN'));
  return {
    ...unit,
    expiry,
    displayLabel: inventoryUnitDisplayLabel(unit),
    quantity: balances.reduce((sum, balance) => addReportedQuantity(sum, balance.quantity), 0),
    balances,
  };
}
