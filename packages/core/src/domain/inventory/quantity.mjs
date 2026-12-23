// Align the decimal values represented by JSON numbers, including scientific notation.
function decimalParts(value) {
  const [mantissa, exponent = '0'] = String(value).split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  return { coefficient: BigInt(whole + fraction), exponent: Number(exponent) - fraction.length };
}

function align(parts, exponent) {
  return parts.coefficient * 10n ** BigInt(parts.exponent - exponent);
}

// A rounded result could record a movement without changing the balance.
export function addQuantity(current, delta) {
  if (!Number.isFinite(current) || !Number.isFinite(delta)) return null;
  const left = decimalParts(current);
  const right = decimalParts(delta);
  const exponent = Math.min(left.exponent, right.exponent);
  const sum = align(left, exponent) + align(right, exponent);
  const result = Number(`${sum}e${exponent}`);
  if (!Number.isFinite(result)) return null;
  const stored = decimalParts(result);
  const scale = Math.min(stored.exponent, exponent);
  return align(stored, scale) === align({ coefficient: sum, exponent }, scale) ? result : null;
}

// A review must be reversible on the terminal without rounding the original movement.
export function reductionDifference(original, actual) {
  if (!Number.isFinite(actual) || actual <= 0 || actual >= original) return null;
  return addQuantity(original, -actual);
}

// Read-only totals can exceed exact Number precision. Never use this fallback to commit a movement.
export function addReportedQuantity(total, quantity) {
  if (total === 0 || quantity === 0 || (Number.isSafeInteger(total) && Number.isSafeInteger(quantity))) return total + quantity;
  return addQuantity(total, quantity) ?? total + quantity;
}

// Internal moves never change the catalog total or count as group consumption.
export function planWarehouseTransfer(material, rows, from, to, quantity) {
  if (!material?.active || material.trackingMode !== 'quantity') return { error: '请选择使用中的数量型耗材。' };
  if (from === to) return { error: '调出仓和调入仓不能相同。' };
  if (!Number.isFinite(material.quantity) || material.quantity < 0 || !Array.isArray(rows)
      || rows.some(row => !row?.id || !Number.isFinite(row.quantity) || row.quantity < 0)
      || new Set(rows.map(row => row.id)).size !== rows.length) {
    return { error: '分仓余额异常，请先核对各仓库存。' };
  }
  const source = rows.find(row => row.id === from);
  const target = rows.find(row => row.id === to);
  if (!source || !target) return { error: '请先为该耗材分配调出仓和调入仓。' };
  const debit = planQuantityMovement(source, 'out', quantity);
  const credit = planQuantityMovement(target, 'in', quantity);
  if (debit.reason === 'insufficient') return { error: '调出仓库存不足，请核对实际余量。' };
  if (!debit.ok || !credit.ok) return { error: '调拨数量无效或精度过高。' };
  const total = (after) => rows.reduce((sum, row) => addQuantity(sum,
    after && row === source ? debit.balance : after && row === target ? credit.balance : row.quantity), 0);
  if (total(false) !== material.quantity || total(true) !== material.quantity) {
    return { error: '无法核对分仓合计，请检查库存和数量精度。' };
  }
  return { fromBalance: debit.balance, toBalance: credit.balance, fromName: source.name, toName: target.name };
}

export function planQuantityMovement(material, type, quantity, unit = material.unit) {
  if (unit !== material.unit) return { ok: false, reason: 'unit' };
  if (!['in', 'out'].includes(type) || !Number.isFinite(quantity) || quantity <= 0) {
    return { ok: false, reason: 'invalid' };
  }
  if (type === 'out' && material.quantity < quantity) return { ok: false, reason: 'insufficient' };
  const balance = addQuantity(material.quantity, type === 'in' ? quantity : -quantity);
  if (balance === null || balance < 0) return { ok: false, reason: 'precision' };
  return { ok: true, balance };
}

