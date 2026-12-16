import { planQuantityImport } from './quantity-import.mjs';

/**
 * Application use case for importing a target quantity snapshot.
 * The repository adapter exposes the transactional write port.
 */
export async function executeQuantityImport({ rows, repository, user, occurredAt, createId }) {
  if (!repository || typeof repository.readMaterials !== 'function'
    || typeof repository.readGroup !== 'function' || typeof repository.write !== 'function') {
    throw new TypeError('Quantity import requires readMaterials, readGroup and write repository methods');
  }

  const plan = planQuantityImport({
    rows,
    materials: await repository.readMaterials(),
    user,
    group: await repository.readGroup(user.groupId),
    occurredAt,
    createId,
  });
  if (!plan.ok) return plan;

  await repository.write({
    operation: 'quantityImport',
    materials: plan.materials,
    transactions: plan.transactions,
  });

  return { ok: true, imported: plan.imported, adjustments: plan.adjustments };
}
