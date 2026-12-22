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

