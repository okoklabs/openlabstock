import { inventoryExpiryInfo, normalizeExpiryWarningDays } from './inventory-expiry.mjs';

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
    if (expiryStatus === 'expired') expired += balance.quantity;
    if (expiryStatus === 'expiring') expiring += balance.quantity;
    total += balance.quantity;
    if (status?.usable && expiryUsable) usable += balance.quantity;
    if (balance.accessScope === 'shared') {
      shared += balance.quantity;
      if (status?.usable && expiryUsable) sharedUsable += balance.quantity;
    } else {
      reserved += balance.quantity;
      if (status?.usable && expiryUsable) reservedUsable += balance.quantity;
    }
    byStatus.set(balance.statusId, (byStatus.get(balance.statusId) ?? 0) + balance.quantity);
  }
  return {
    materialId,
    total,
    usable,
    unavailable: Math.max(0, total - usable),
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

export function inventoryUnitPayload(store, unit, nowMs = Date.now()) {
  const material = store.materials.find((candidate) => candidate.id === unit.materialId);
  const expiryWarningDays = normalizeExpiryWarningDays(material?.expiryWarningDays);
  const statusById = new Map(store.inventoryStatuses.map((status) => [status.id, status]));
  const userById = new Map(store.users.map((candidate) => [candidate.id, candidate]));
  const balances = balancesForUnit(store, unit.id).map((balance) => {
    const status = statusById.get(balance.statusId);
    const owner = userById.get(balance.ownerUserId);
    return {
      ...balance,
      statusName: status?.name ?? '未知状态',
      usable: status?.usable ?? false,
      terminal: status?.terminal ?? false,
      ownerName: balance.accessScope === 'user' ? owner?.name ?? '成员已停用或删除' : '',
      displayCode: inventoryUnitDisplayLabel(unit, balance.positionCode),
      expiry: inventoryExpiryInfo(unit.expiryDate, nowMs, expiryWarningDays),
    };
  }).sort((left, right) => left.displayCode.localeCompare(right.displayCode, 'zh-CN', { numeric: true })
    || left.statusName.localeCompare(right.statusName, 'zh-CN'));
  return {
    ...unit,
    expiry: inventoryExpiryInfo(unit.expiryDate, nowMs, expiryWarningDays),
    displayLabel: inventoryUnitDisplayLabel(unit),
    quantity: balances.reduce((sum, balance) => sum + balance.quantity, 0),
    balances,
  };
}
