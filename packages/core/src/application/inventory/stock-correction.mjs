import { planQuantityMovement } from '../../domain/inventory/quantity.mjs';

/** Read and write through the caller's transaction; original comes from that same view. */
export async function executeQuantityCorrection({ original, readInput, repository, user, now, createId }) {
  const fail = (reason, error) => ({ ok: false, reason, error });
  if (!original) return fail('not_found', '原始登记不存在');
  if (original.userId !== user.id && user.role !== 'admin') return fail('forbidden', '成员只能更正自己的登记；系统管理员可以更正全部登记');
  if (original.sourceType !== 'manual' || original.correctionOfId) return fail('conflict', '只有原始手工登记可以更正');
  if (original.inventoryUnitId) return fail('conflict', '原登记与当前库存管理方式不一致，不能自动更正');
  if (await repository.hasTransactionCorrection(original.id)) return fail('conflict', '这笔登记已经更正，不能重复操作');
  const input = parseStockCorrection(original, await readInput());
  if (!input.ok) return fail('invalid', input.error);
  const material = await repository.readMaterial(original.materialId);
  if (!material || !material.active) return fail('conflict', '原耗材已归档或删除，不能在线反向更正，请联系系统管理员');
  if (material.trackingMode !== 'quantity') return fail('conflict', '原登记与当前库存管理方式不一致，不能自动更正');
  const movement = planQuantityMovement(material, input.type, input.quantity, original.unit);
  if (!movement.ok) {
    const messages = {
      unit: '耗材单位与原登记不一致，不能自动更正，请核对实物和单位。',
      insufficient: `当前库存只有 ${material.quantity} ${material.unit}，不足以冲销原入库`,
      precision: '库存余额无法精确记录，请检查数量和小数位数。',
      invalid: '请填写有效的出入库数量。',
    };
    return fail(movement.reason === 'invalid' ? 'invalid' : 'conflict', messages[movement.reason]);
  }
  const occurredAt = now().toISOString();
  const group = await repository.readGroup(user.groupId);
  const transaction = createStockCorrection({ id: createId(), original, input, user, groupId: group?.id ?? '', groupName: group?.name ?? '', occurredAt });
  const updatedMaterial = { ...material, quantity: movement.balance, updatedAt: occurredAt };
  await repository.write({ operation: 'quantityTransaction', material: updatedMaterial, transaction, createdMaterial: false });
  return { ok: true, transaction, material: updatedMaterial };
}

export function parseStockCorrection(original, input) {
  const quantity = Number(input.quantity ?? original.quantity);
  const reason = String(input.reason ?? '').trim();
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > original.quantity) {
    return { ok: false, error: `更正数量应大于 0 且不超过原登记的 ${original.quantity} ${original.unit}` };
  }
  if (!reason || reason.length > 300) return { ok: false, error: '请填写 1-300 个字符的更正原因' };
  return { ok: true, quantity, reason, type: original.type === 'in' ? 'out' : 'in' };
}

export function createStockCorrection({ id, original, input, user, groupId, groupName, occurredAt }) {
  return {
    id, type: input.type, materialId: original.materialId, materialName: original.materialName, quantity: input.quantity, unit: original.unit,
    userId: user.id, userName: user.name, groupId, groupName, sourceType: 'manual', counterparty: '更正原登记',
    note: `更正 ${original.id.slice(0, 8)}：${input.reason}`, occurredAt, operation: 'stock',
    inventoryUnitId: original.inventoryUnitId ?? '', inventoryUnitLabel: original.inventoryUnitLabel ?? '',
    statusId: original.statusId ?? '', statusName: original.statusName ?? '', accessScope: original.accessScope ?? '',
    ownerUserId: original.ownerUserId ?? '', ownerName: original.ownerName ?? '', positionCode: original.positionCode ?? '',
    correctionOfId: original.id,
  };
}
