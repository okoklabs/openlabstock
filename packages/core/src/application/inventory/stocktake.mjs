import { addQuantity } from '../../domain/inventory/quantity.mjs';

export function stocktakeQuantitiesEqual(scopeType, left, right) {
  if (left == null || right == null) return false;
  if (left === right) return true;
  if (scopeType !== 'inventory_unit') return false;
  // Match SQLite's stocktake summary. Never round a nonzero balance down to zero.
  const tolerance = Math.min(1e-9, Number.EPSILON * Math.max(Math.abs(left), Math.abs(right)));
  return Math.abs(left - right) <= tolerance;
}

export function stocktakeDiffers(item, counted = item.countedQuantity) {
  return !stocktakeQuantitiesEqual(item.scopeType, counted, item.expectedQuantity);
}

// Plan the entire batch without mutating the transaction's inventory view.
export function planStocktakeCompletion({ stocktake, currentStore, user, group, completedAt, createId }) {
  if (stocktake.status !== 'open') return { ok: false, error: '该盘点任务已经完成' };
  const uncounted = stocktake.items.find((item) => item.countedQuantity == null);
  if (uncounted) return { ok: false, error: `请先登记“${uncounted.materialName}${uncounted.inventoryUnitLabel ? ` · ${uncounted.inventoryUnitLabel}` : ''}”的实盘数量` };

  const materials = new Map(currentStore.materials.map((item) => [item.id, item]));
  const units = new Map(currentStore.inventoryUnits.map((item) => [item.id, item]));
  const resolutions = [];
  for (const item of stocktake.items) {
    const currentMaterial = materials.get(item.materialId);
    if (!currentMaterial?.active) return { ok: false, error: `“${item.materialName}”已归档或删除，不能完成盘点` };
    if (currentMaterial.unit !== item.materialUnit) return { ok: false, error: `“${item.materialName}”盘点期间单位已变更，请重新建立盘点任务复核` };
    if (item.scopeType === 'inventory_unit') {
      const currentUnit = units.get(item.inventoryUnitId);
      if (!currentUnit?.active) return { ok: false, error: `“${item.materialName} · ${item.inventoryUnitLabel}”已归档或不存在，不能完成盘点` };
    }
    if (item.currentQuantity == null) return { ok: false, error: `“${item.materialName}”已被归档、删除或库存单元不存在，不能完成盘点` };
    const hasDifference = stocktakeDiffers(item);
    if (hasDifference && !item.reason) return { ok: false, error: `“${item.materialName}”存在差异，请先填写原因` };
    if (item.scopeType === 'inventory_unit') {
      if (!stocktakeQuantitiesEqual(item.scopeType, item.currentQuantity, item.countedQuantity)) {
        return { ok: false, error: `“${item.materialName} · ${item.inventoryUnitLabel}”当前仍为 ${item.currentQuantity} ${item.materialUnit}；请先在库存明细中逐根修正到实盘数量 ${item.countedQuantity}` };
      }
      if (hasDifference && !item.resolutionNote) return { ok: false, error: `“${item.materialName} · ${item.inventoryUnitLabel}”有差异，请填写处理说明` };
      resolutions.push({ itemId: item.id, material: null, transaction: null });
      continue;
    }
    if (!stocktakeQuantitiesEqual(item.scopeType, item.currentQuantity, item.expectedQuantity)) {
      return { ok: false, error: `“${item.materialName}”盘点期间库存已从 ${item.expectedQuantity} 变为 ${item.currentQuantity} ${item.materialUnit}，请重新建立盘点任务复核` };
    }
    const difference = addQuantity(item.countedQuantity, -item.currentQuantity);
    if (difference === null) return { ok: false, error: `“${item.materialName}”盘点差额无法精确记录，请检查数量和小数位数` };
    if (difference === 0) {
      resolutions.push({ itemId: item.id, material: null, transaction: null });
      continue;
    }
    if (currentMaterial.trackingMode !== 'quantity') return { ok: false, error: `“${item.materialName}”当前不能自动调整，请重新复核` };
    const material = { ...currentMaterial, quantity: item.countedQuantity, updatedAt: completedAt };
    const transaction = {
      id: createId(), type: difference > 0 ? 'in' : 'out', materialId: material.id, materialName: material.name,
      quantity: Math.abs(difference), unit: material.unit, userId: user.id, userName: user.name,
      groupId: group?.id ?? '', groupName: group?.name ?? '', sourceType: 'inventory_adjustment', counterparty: '盘点差异复核',
      note: `盘点“${stocktake.title}”：${item.reason}${item.resolutionNote ? `；处理：${item.resolutionNote}` : ''}`,
      occurredAt: completedAt, operation: 'stock', inventoryUnitId: '', inventoryUnitLabel: '', statusId: '', statusName: '',
      accessScope: '', ownerUserId: '', ownerName: '', positionCode: '', correctionOfId: '',
    };
    resolutions.push({ itemId: item.id, material, transaction });
  }
  return { ok: true, resolutions };
}
