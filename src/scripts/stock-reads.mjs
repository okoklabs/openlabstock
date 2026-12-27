// Retain acknowledgements while a shortage improves. A further drop, a new
// threshold or a return to normal invalidates the old acknowledgement.
export function stockReads(materials, previous, markAll = false) {
  const entries = [];
  for (const { id, availableQuantity, safetyStock } of materials) {
    const read = previous?.[id];
    if (markAll || (Array.isArray(read) && Number.isFinite(read[0])
      && read[0] <= availableQuantity && read[1] === safetyStock)) {
      entries.push([id, [availableQuantity, safetyStock]]);
    }
  }
  return Object.fromEntries(entries);
}
