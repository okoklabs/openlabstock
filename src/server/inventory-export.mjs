import { effectiveMovements } from '../../packages/core/src/domain/inventory/activity.mjs';
export { materialTransactionStats } from '../../packages/core/src/domain/inventory/activity.mjs';

export function effectiveStockTransactions(transactions) {
  // Consumers read effectiveQuantity ?? quantity. Only partial corrections need an override.
  return Array.from(effectiveMovements(transactions), ({ record, remaining }) =>
    remaining === record.quantity ? record : { ...record, effectiveQuantity: remaining });
}
