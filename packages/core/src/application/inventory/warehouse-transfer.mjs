import { planWarehouseTransfer } from '../../domain/inventory/quantity.mjs';

// The adapter authorizes the actor, scopes and locks the request key and reads
// balances in one transaction. Replays must not depend on today's catalog.
export function planWarehouseTransferRecord({ input, user, group, previous, material, rows, now }) {
  const { id, materialId, fromId, toId, quantity } = input ?? {};
  if (![id, materialId, fromId, toId, user?.id].every(value => typeof value === 'string' && value.trim())
      || !Number.isFinite(quantity) || quantity <= 0) {
    return { error: '请核对耗材、仓库和调拨数量。' };
  }
  if (previous) {
    if (previous.id !== id || previous.userId !== user.id || previous.materialId !== materialId
        || previous.quantity !== quantity || previous.fromId !== fromId || previous.toId !== toId) {
      return { error: '调拨编号已使用，请重新核对调拨单。' };
    }
    return { transfer: previous, replay: true };
  }
  if (material?.id !== materialId) return { error: '请选择使用中的数量型耗材。' };
  if (typeof now !== 'string' || !Number.isFinite(Date.parse(now))) return { error: '调拨时间无效。' };
  const plan = planWarehouseTransfer(material, rows, fromId, toId, quantity);
  if (plan.error) return plan;
  return { transfer: {
    id, materialId, materialName: material.name, unit: material.unit, fromId, toId, quantity, ...plan,
    userId: user.id, userName: user.name, groupId: group?.id ?? '', groupName: group?.name ?? '',
    occurredAt: now, sourceType: 'warehouse_transfer',
  } };
}
