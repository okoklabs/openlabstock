import { planMaterialDetails } from '../../domain/inventory/material-details.mjs';
import { normalizeExpiryWarningDays } from '../../domain/inventory/expiry.mjs';
import { planQuantityMovement } from '../../domain/inventory/quantity.mjs';
import { normalizedMaterialName } from '../../domain/materials/name.mjs';

function failure(reason, error) {
  return { ok: false, reason, error };
}

/** The caller supplies one write transaction for all repository operations. */
export async function executeQuantityRegistration({ input = {}, repository, user, now, createId }) {
  const materials = hasSelection(input.materialId)
    ? [await repository.readMaterial(input.materialId)].filter(Boolean)
    : await repository.readMaterials();
  const plan = planQuantityRegistration({ input, materials, user,
    group: await repository.readGroup(user.groupId), now, createId });
  if (!plan.ok) return plan;
  const { material, transaction, createdMaterial } = plan;
  await repository.write({ operation: 'quantityTransaction', material, transaction, createdMaterial });
  return plan;
}

function hasSelection(id) {
  return id != null && id !== '';
}

function matchesWarehouse(warehouseId, input) {
  return typeof warehouseId === 'string' && warehouseId.trim().length > 0
    && (input.warehouseId === undefined || input.warehouseId === warehouseId);
}

// Caller owns the write transaction and tenant scope. Lock the balance before
// planning; append the movement and change that row in the same transaction.
export async function executeWarehouseQuantityRegistration({ warehouseId, input = {}, repository, user, now, createId }) {
  if (!matchesWarehouse(warehouseId, input)) {
    return failure('conflict', '仓库与登记范围不符，请检查登记机绑定。');
  }
  if (typeof input.materialId !== 'string' || !input.materialId.trim()) return failure('invalid', '请选择已有耗材');
  const material = await repository.readMaterial(input.materialId);
  if (!material) return failure('not_found', '所选耗材已不存在，请重新选择');
  const balance = await repository.readBalanceForUpdate(warehouseId, input.materialId);
  const plan = planWarehouseQuantityRegistration({ warehouseId, balance, material, input, user,
    group: await repository.readGroup(user.groupId), now, createId });
  if (plan.ok) await repository.writeWarehouseMovement({ balance: plan.balance, transaction: plan.transaction });
  return plan;
}

// The receiver supplies its authorized warehouse and a row read in the write
// transaction. Never fall back to the catalog total, even for a missing row.
export function planWarehouseQuantityRegistration({ warehouseId, balance, material, input = {}, user, group, now, createId }) {
  if (!matchesWarehouse(warehouseId, input) || balance?.warehouseId !== warehouseId) {
    return failure('conflict', '仓库与登记范围不符，请检查登记机绑定。');
  }
  if (typeof material?.id !== 'string' || !material.id.trim() || input.materialId !== material.id
      || balance.materialId !== material.id || !Number.isFinite(balance.quantity) || balance.quantity < 0) {
    return failure('conflict', '无法确认本仓耗材余额，请刷新库存后再登记。');
  }
  const plan = planQuantityRegistration({ input, materials: [{ ...material, quantity: balance.quantity }], user, group, now, createId });
  if (!plan.ok) return plan;
  return {
    ok: true,
    balance: { warehouseId, materialId: material.id, quantity: plan.material.quantity, updatedAt: plan.material.updatedAt },
    transaction: { ...plan.transaction, warehouseId },
  };
}

export function planQuantityRegistration({ input = {}, materials, user, group, now, createId }) {
  const { type, materialId } = input;
  const quantity = Number(input.quantity);
  const requestedName = String(input.materialName ?? '').trim();
  const counterparty = String(input.counterparty ?? '').trim();
  const note = String(input.note ?? '').trim();
  if (!['in', 'out'].includes(type) || !Number.isFinite(quantity) || quantity <= 0) return failure('invalid', '耗材、类型或数量无效');
  if (counterparty.length > 120) return failure('invalid', '来源或去向不能超过 120 个字符');
  if (note.length > 500) return failure('invalid', '备注不能超过 500 个字符');

  let material;
  if (hasSelection(materialId)) {
    material = materials.find((item) => item.id === materialId);
    if (!material) return failure('not_found', '所选耗材已不存在，请重新选择');
  } else if (requestedName) {
    material = materials.find((item) => item.name.toLowerCase() === requestedName.toLowerCase());
  }

  // Legacy clients may omit the unit. A supplied unit is a precondition, never a conversion.
  const requestedUnit = typeof input.unit === 'string' ? input.unit.trim() : '';
  if (input.unit !== undefined && !requestedUnit) return failure('invalid', '请填写有效的单位');
  if (material && requestedUnit && requestedUnit !== material.unit) {
    return failure('conflict', '耗材单位已变更，请刷新后再登记');
  }
  const createdMaterial = !material;
  if (createdMaterial) {
    if (type === 'out' || !requestedName) return failure('invalid', type === 'out' ? '出库必须选择已有耗材' : '请填写或选择耗材');
    const safetyStock = Number(input.safetyStock ?? 0);
    let expiryWarningDays;
    try {
      expiryWarningDays = normalizeExpiryWarningDays(input.expiryWarningDays);
    } catch (error) {
      return failure('invalid', error.message);
    }
    const spec = String(input.spec ?? '').trim();
    const category = String(input.category ?? '未分类').trim() || '未分类';
    const unit = requestedUnit || '件';
    if (requestedName.length > 120) return failure('invalid', '耗材名称不能超过 120 个字符');
    if (category.length > 80) return failure('invalid', '分类不能超过 80 个字符');
    if (spec.length > 120) return failure('invalid', '规格、型号不能超过 120 个字符');
    if (unit.length > 20) return failure('invalid', '单位不能超过 20 个字符');
    if (!Number.isFinite(safetyStock) || safetyStock < 0) return failure('invalid', '安全库存必须是大于或等于 0 的数字');
    const normalized = normalizedMaterialName(requestedName);
    const duplicate = normalized && materials.find((item) => normalizedMaterialName(item.name) === normalized);
    if (duplicate) return failure('conflict', `可能与已有耗材“${duplicate.name}”重复，请从候选项中选择；不同规格请在名称中写明`);
    material = {
      id: createId(), name: requestedName, category, quantity: 0, safetyStock, expiryWarningDays,
      unit, spec, trackingMode: 'quantity', positionCodeHelp: '', usageContextHelp: '', active: true,
    };
  }

  if (!material.active) return failure('conflict', `耗材“${material.name}”已归档，请先由管理员恢复`);
  if (material.trackingMode !== 'quantity') return failure('conflict', `耗材“${material.name}”启用了状态化库存，请在库存单元登记中选择状态和使用范围`);
  const details = planMaterialDetails(input, material);
  if (details.error) return failure(details.conflict ? 'conflict' : 'invalid', details.error);
  const movement = planQuantityMovement(material, type, quantity);
  if (!movement.ok) {
    return failure('conflict', movement.reason === 'insufficient'
      ? `${material.name} 库存不足，当前仅 ${material.quantity} ${material.unit}`
      : '库存余额无法精确记录，请检查数量和小数位数。');
  }
  const occurredAt = input.occurredAt ? new Date(input.occurredAt) : now;
  if (!Number.isFinite(occurredAt.valueOf())) return failure('invalid', '发生时间无效');
  if (occurredAt.valueOf() > now.valueOf() + 10 * 60_000) return failure('invalid', '发生时间不能晚于当前时间');
  const transaction = {
    id: createId(), type, materialId: material.id, materialName: material.name, quantity, unit: material.unit,
    userId: user.id, userName: user.name, groupId: group?.id ?? '', groupName: group?.name ?? '', sourceType: 'manual', counterparty,
    note, occurredAt: occurredAt.toISOString(), operation: 'stock', inventoryUnitId: '', inventoryUnitLabel: '', statusId: '', statusName: '', accessScope: '', ownerUserId: '', ownerName: '', positionCode: '',
  };
  return { ok: true, material: { ...material, ...details.fields, quantity: movement.balance, updatedAt: now.toISOString() }, transaction, createdMaterial };
}
