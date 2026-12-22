const failure = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function canonicalTime(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

export function checkWarehouseEnvelope(config, input, resolving, isId) {
  const { operationId, warehouseId, deviceId, memberId, groupId, occurredAt } = input ?? {};
  if (warehouseId !== config.warehouseId || deviceId !== config.deviceId) throw failure(403, '登记机与接收端的仓库不匹配。');
  if (![operationId, memberId, groupId].every(isId) || !canonicalTime(occurredAt)) throw failure(400, '登记事件格式无效。');
  if (Boolean(input.batch) === Boolean(input.registration)) throw failure(400, '登记事件须包含一份登记内容。');
  const attempt = input.attempt ?? 0;
  if (!Number.isSafeInteger(attempt) || attempt < 0) throw failure(400, '登记复核次数无效。');
  if (resolving !== Boolean(input.review) || (resolving && attempt === 0)) throw failure(400, '复核请求格式无效。');
  return { operationId: operationId.toLowerCase(), warehouseId, deviceId, attempt };
}

export const sameReview = (first, second) => first == null || second == null ? first == null && second == null :
  ['action', 'quantity', 'note', 'reviewerId', 'reviewerName', 'reviewedAt'].every((key) => first[key] === second[key]);

export function operationLines({ batch, registration }) {
  return batch?.lines ?? [{
    id: registration.id,
    kind: registration.kind === 'quantity' ? 'material' : 'unit',
    quantity: registration.input.quantity,
  }];
}

export function validConflictBalances(balances, operation) {
  if (balances === undefined) return true;
  if (!Array.isArray(balances)) return false;
  const remaining = new Set(operationLines(operation).filter(({ kind }) => kind === 'material').map(({ id }) => id));
  return balances.every((entry) => Number.isFinite(entry?.quantity) && entry.quantity >= 0 && remaining.delete(entry.id));
}

export function matchesWarehouseReceipt(receipt, operation, isId) {
  const { operationId, warehouseId, deviceId, attempt, batch, review } = operation;
  if (receipt?.operationId !== operationId || receipt.warehouseId !== warehouseId || receipt.deviceId !== deviceId
    || (receipt.attempt ?? 0) !== attempt || !sameReview(receipt.review, review) || !canonicalTime(receipt.processedAt)) return false;
  if (receipt.state === 'conflict') {
    return typeof receipt.reason === 'string' && Boolean(receipt.reason.trim())
      && receipt.recordIds === undefined && receipt.transactionIds === undefined
      && validConflictBalances(receipt.balances, operation);
  }
  const ids = batch ? receipt.transactionIds : receipt.recordIds;
  const count = review?.action === 'void' ? 0 : batch?.lines.length ?? 1;
  return receipt.state === 'applied' && Array.isArray(ids) && ids.length === count && ids.every(isId)
    && new Set(ids.map((id) => id.toLowerCase())).size === count;
}
