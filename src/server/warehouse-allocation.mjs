import { createHash } from 'node:crypto';
import { addQuantity } from '../../packages/core/src/domain/inventory/quantity.mjs';
import { normalizeInstanceId } from './instance-health.mjs';

function reject(message, statusCode = 409) {
  throw Object.assign(new Error(message), { statusCode });
}

export function allocationCatalog(view) {
  if (view.hasWarehouseBalances()) reject('已完成分仓，请刷新设置。');
  if (view.warehouseAllocationBlocked()) reject('请先结束盘点，并核对原有配对、待传登记和接收回执。');
  const materials = view.readMaterials().filter(m => m.active || m.quantity !== 0);
  if (!materials.length) reject('请先在单机模式建立耗材档案。');
  if (materials.some(m => m.trackingMode !== 'quantity' || !m.active)) {
    reject('分仓试点仅支持按数量管理的在用耗材，请保留原库存。');
  }
  return materials.map(({ id, name, unit, quantity, updatedAt }) => ({ id, name, unit, quantity, updatedAt }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function planWarehouseAllocation(view, warehouses) {
  const catalog = allocationCatalog(view);
  if (!Array.isArray(warehouses) || !warehouses.length || warehouses.length > 50) reject('请设置 1 至 50 个仓库。', 400);
  const totals = new Map();
  const ids = new Set();
  const names = new Set();
  const materials = new Map(catalog.map(m => [m.id, m]));
  const plan = warehouses.map(entry => {
    const { id, name, items } = entry ?? {};
    let normalized;
    try { normalized = normalizeInstanceId(id); } catch { reject('仓库编号格式不正确。', 400); }
    if (!normalized || normalized !== id || ids.has(id)) reject('请填写不同的仓库编号。', 400);
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 64 || names.has(name.trim().toLowerCase())) {
      reject('请填写不重复的仓库名称，最多 64 个字。', 400);
    }
    names.add(name.trim().toLowerCase());
    ids.add(id);
    if (!Array.isArray(items) || !items.length) reject('每个仓库至少选择一种耗材，库存可以为零。', 400);
    const seen = new Set();
    return { id, name: name.trim(), items: items.map(row => {
      const { materialId, quantity } = row ?? {};
      if (!materials.has(materialId) || seen.has(materialId)) reject('耗材档案已变化或本仓重复分配了同一种耗材。');
      seen.add(materialId);
      if (!Number.isFinite(quantity) || quantity < 0) reject('请填写不小于零的分仓数量。', 400);
      const total = addQuantity(totals.get(materialId) ?? 0, quantity);
      if (total === null) reject('分仓合计无法精确记录，请检查小数位数。', 400);
      totals.set(materialId, total);
      return { materialId, quantity };
    }) };
  });
  for (const m of catalog) {
    if (totals.get(m.id) !== m.quantity) reject('请核对“' + m.name + '”：各仓合计必须等于当前库存 ' + m.quantity + ' ' + m.unit + '。');
  }
  const digest = createHash('sha256').update(JSON.stringify([catalog, plan])).digest('hex');
  return { digest, warehouses: plan, materialCount: catalog.length };
}
