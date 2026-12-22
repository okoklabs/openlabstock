import { randomUUID } from 'node:crypto';
import { addReportedQuantity } from '../../packages/core/src/domain/inventory/quantity.mjs';
import { inventoryUnitDisplayLabel } from '../../packages/core/src/domain/inventory/detail.mjs';
import { planStocktakeCompletion, stocktakeDiffers } from '../../packages/core/src/application/inventory/stocktake.mjs';
import { decodePathSegment } from './http-input.mjs';

function reply(statusCode, body) {
  return { statusCode, body };
}

// The caller supplies the current request/transaction view and commits after the response is assembled.
export async function stocktakeResponse({
  method, pathname, view, userId, canManageInventory, readInput, writeStocktake, auditStocktake,
}) {
  if (pathname === '/api/stocktakes' && method === 'GET') {
    const user = view.readActiveUser(userId);
    if (!user) return reply(401, { error: '账号已停用' });
    if (!canManageInventory(user)) return reply(403, { error: '只有库存管理员及以上身份可以查看盘点任务' });
    return reply(200, { stocktakes: view.queryStocktakes() });
  }

  if (pathname === '/api/stocktakes' && method === 'POST') {
    const user = view.readActiveUser(userId);
    if (!user) return reply(401, { error: '账号已停用' });
    if (!canManageInventory(user)) return reply(403, { error: '只有库存管理员及以上身份可以创建盘点任务' });
    const input = await readInput();
    const title = String(input.title ?? '').trim();
    const category = String(input.category ?? '').trim();
    const materialId = String(input.materialId ?? '').trim();
    if (!title || title.length > 80) return reply(400, { error: '盘点批次名称需为 1-80 个字符' });
    if (category.length > 80) return reply(400, { error: '盘点分类不能超过 80 个字符' });
    if (materialId.length > 120) return reply(400, { error: '盘点耗材编号无效' });
    if (category && materialId) return reply(400, { error: '盘点范围只能选择分类或单项耗材其中一种' });

    const store = view.readCurrentInventoryStore();
    const selectedMaterial = materialId ? store.materials.find((material) => material.id === materialId && material.active) : null;
    if (materialId && !selectedMaterial) return reply(404, { error: '所选耗材不存在或已归档，请重新选择' });
    const materials = selectedMaterial
      ? [selectedMaterial]
      : store.materials.filter((material) => material.active && (!category || material.category === category));
    const items = [];
    for (const material of materials) {
      if (material.trackingMode === 'quantity') {
        items.push({
          id: randomUUID(), scopeType: 'material', materialId: material.id, materialName: material.name,
          materialUnit: material.unit, trackingMode: material.trackingMode, inventoryUnitId: '', inventoryUnitLabel: '',
          expectedQuantity: material.quantity,
        });
        continue;
      }
      for (const unit of store.inventoryUnits.filter((candidate) => candidate.materialId === material.id && candidate.active)) {
        const expectedQuantity = store.inventoryUnitBalances
          .filter((balance) => balance.inventoryUnitId === unit.id)
          .reduce((total, balance) => addReportedQuantity(total, balance.quantity), 0);
        items.push({
          id: randomUUID(), scopeType: 'inventory_unit', materialId: material.id, materialName: material.name,
          materialUnit: material.unit, trackingMode: material.trackingMode, inventoryUnitId: unit.id,
          inventoryUnitLabel: inventoryUnitDisplayLabel(unit), expectedQuantity,
        });
      }
    }
    if (!items.length) return reply(409, {
      error: selectedMaterial
        ? `“${selectedMaterial.name}”当前没有可盘点的在用库存单元`
        : category ? '该分类没有可盘点的使用中耗材或库存单元' : '当前没有可盘点的使用中耗材或库存单元',
    });

    const requestedKeys = new Set(items.map((item) => `${item.scopeType}:${item.materialId}:${item.inventoryUnitId}`));
    for (const existing of view.queryStocktakes().filter((stocktake) => stocktake.status === 'open')) {
      const detail = view.readStocktake(existing.id);
      const overlap = detail?.items.find((item) => requestedKeys.has(`${item.scopeType}:${item.materialId}:${item.inventoryUnitId}`));
      if (overlap) return reply(409, { error: `“${overlap.materialName}${overlap.inventoryUnitLabel ? ` · ${overlap.inventoryUnitLabel}` : ''}”已在未完成盘点“${existing.title}”中` });
    }

    const stocktake = {
      id: randomUUID(), title, status: 'open', createdByUserId: user.id, createdByName: user.name,
      createdAt: new Date().toISOString(), completedByUserId: '', completedByName: '', completedAt: '',
    };
    await writeStocktake({ operation: 'stocktakeCreate', stocktake, items });
    await auditStocktake(user, {
      action: 'stocktake.create', targetType: 'stocktake', targetId: stocktake.id, targetName: stocktake.title,
      summary: `创建盘点任务：${stocktake.title}`,
      after: {
        status: 'open',
        scope: selectedMaterial ? `单项耗材 · ${selectedMaterial.name}` : category ? `分类 · ${category}` : '全部使用中耗材',
        materialId: selectedMaterial?.id ?? '',
        itemCount: items.length,
      },
    });
    return reply(201, { stocktake: view.readStocktake(stocktake.id) });
  }

  const stocktakeDetailMatch = pathname.match(/^\/api\/stocktakes\/([^/]+)$/);
  if (stocktakeDetailMatch && method === 'GET') {
    const user = view.readActiveUser(userId);
    if (!user) return reply(401, { error: '账号已停用' });
    if (!canManageInventory(user)) return reply(403, { error: '只有库存管理员及以上身份可以查看盘点任务' });
    const stocktake = view.readStocktake(decodePathSegment(stocktakeDetailMatch[1]));
    return stocktake ? reply(200, { stocktake }) : reply(404, { error: '盘点任务不存在' });
  }

  const stocktakeItemMatch = pathname.match(/^\/api\/stocktakes\/([^/]+)\/items\/([^/]+)$/);
  if (stocktakeItemMatch && method === 'PATCH') {
    const user = view.readActiveUser(userId);
    if (!user) return reply(401, { error: '账号已停用' });
    if (!canManageInventory(user)) return reply(403, { error: '只有库存管理员及以上身份可以登记盘点结果' });
    const stocktakeId = decodePathSegment(stocktakeItemMatch[1]);
    const itemId = decodePathSegment(stocktakeItemMatch[2]);
    const stocktake = view.readStocktake(stocktakeId);
    if (!stocktake) return reply(404, { error: '盘点任务不存在' });
    if (stocktake.status !== 'open') return reply(409, { error: '已完成的盘点不能修改' });
    const item = stocktake.items.find((candidate) => candidate.id === itemId);
    if (!item) return reply(404, { error: '盘点明细不存在' });
    const input = await readInput();
    if (input.countedQuantity === undefined || input.countedQuantity === null || input.countedQuantity === '') {
      return reply(400, { error: '请填写实盘数量' });
    }
    const countedQuantity = Number(input.countedQuantity);
    const reason = String(input.reason ?? '').trim();
    const resolutionNote = String(input.resolutionNote ?? '').trim();
    if (!Number.isFinite(countedQuantity) || countedQuantity < 0) return reply(400, { error: '实盘数量必须是大于或等于 0 的数字' });
    if (reason.length > 300) return reply(400, { error: '差异原因不能超过 300 个字符' });
    if (resolutionNote.length > 500) return reply(400, { error: '处理说明不能超过 500 个字符' });
    if (stocktakeDiffers(item, countedQuantity) && !reason) return reply(400, { error: '实盘数量与账面不一致，请填写差异原因' });
    const countedAt = new Date().toISOString();
    await writeStocktake({
      operation: 'stocktakeItemUpdate', stocktakeId, itemId, countedQuantity, reason, resolutionNote,
      countedByUserId: user.id, countedByName: user.name, countedAt,
    });
    await auditStocktake(user, {
      action: 'stocktake.count_update', targetType: 'stocktake', targetId: stocktake.id, targetName: stocktake.title,
      summary: `登记盘点数量：${item.materialName}${item.inventoryUnitLabel ? ` · ${item.inventoryUnitLabel}` : ''}`,
      before: { itemId, countedQuantity: item.countedQuantity, reason: item.reason, resolutionNote: item.resolutionNote },
      after: { itemId, expectedQuantity: item.expectedQuantity, countedQuantity, reason, resolutionNote },
    });
    return reply(200, { stocktake: view.readStocktake(stocktakeId) });
  }

  const stocktakeCompleteMatch = pathname.match(/^\/api\/stocktakes\/([^/]+)\/complete$/);
  if (stocktakeCompleteMatch && method === 'POST') {
    const user = view.readActiveUser(userId);
    if (!user) return reply(401, { error: '账号已停用' });
    if (!canManageInventory(user)) return reply(403, { error: '只有库存管理员及以上身份可以完成盘点任务' });
    const stocktakeId = decodePathSegment(stocktakeCompleteMatch[1]);
    const stocktake = view.readStocktake(stocktakeId);
    if (!stocktake) return reply(404, { error: '盘点任务不存在' });
    const completedAt = new Date().toISOString();
    const plan = planStocktakeCompletion({
      stocktake, currentStore: view.readCurrentInventoryStore(), user,
      group: view.readGroup(user.groupId), completedAt, createId: randomUUID,
    });
    if (!plan.ok) return reply(409, { error: plan.error });
    const { resolutions } = plan;
    await writeStocktake({
      operation: 'stocktakeComplete', stocktakeId, completedByUserId: user.id, completedByName: user.name,
      completedAt, resolutions,
    });
    const adjustmentTransactionIds = resolutions.flatMap((resolution) => resolution.transaction ? [resolution.transaction.id] : []);
    await auditStocktake(user, {
      action: 'stocktake.complete', targetType: 'stocktake', targetId: stocktake.id, targetName: stocktake.title,
      summary: `完成盘点任务：${stocktake.title}`, before: { status: 'open', itemCount: stocktake.items.length },
      after: { status: 'completed', differenceCount: stocktake.items.filter((item) => stocktakeDiffers(item)).length, adjustmentTransactionIds },
    });
    return reply(200, { stocktake: view.readStocktake(stocktakeId) });
  }

  const stocktakeCancelMatch = pathname.match(/^\/api\/stocktakes\/([^/]+)\/cancel$/);
  if (stocktakeCancelMatch && method === 'POST') {
    const user = view.readActiveUser(userId);
    if (!user) return reply(401, { error: '账号已停用' });
    if (!canManageInventory(user)) return reply(403, { error: '只有库存管理员及以上身份可以取消盘点任务' });
    const stocktakeId = decodePathSegment(stocktakeCancelMatch[1]);
    const stocktake = view.readStocktake(stocktakeId);
    if (!stocktake) return reply(404, { error: '盘点任务不存在' });
    if (stocktake.status !== 'open') return reply(409, { error: '只有未完成的盘点任务可以取消' });
    const input = await readInput();
    const cancellationReason = String(input.reason ?? '').trim();
    if (!cancellationReason || cancellationReason.length > 300) {
      return reply(400, { error: '取消原因需为 1-300 个字符' });
    }
    const cancelledAt = new Date().toISOString();
    await writeStocktake({
      operation: 'stocktakeCancel', stocktakeId, cancellationReason,
      cancelledByUserId: user.id, cancelledByName: user.name, cancelledAt,
    });
    await auditStocktake(user, {
      action: 'stocktake.cancel', targetType: 'stocktake', targetId: stocktake.id, targetName: stocktake.title,
      summary: `取消盘点任务：${stocktake.title}`, before: { status: 'open' },
      after: { status: 'cancelled', cancellationReason },
    });
    return reply(200, { stocktake: view.readStocktake(stocktakeId) });
  }

  return null;
}
