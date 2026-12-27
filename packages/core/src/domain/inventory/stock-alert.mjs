export function needsStockAlert(material) {
  return material.active && material.availableQuantity <= material.safetyStock;
}

// Only compare active alerts. Empty stock comes first even when its safety level is zero.
export function compareStockAlerts(left, right) {
  if (!left.availableQuantity || !right.availableQuantity) return left.availableQuantity - right.availableQuantity;
  return left.availableQuantity / left.safetyStock - right.availableQuantity / right.safetyStock;
}

// Operational counts include hidden alerts. The dashboard counts materials once,
// while expiry counts individual batches, including multiple batches of one item.
export function stockAlertSummary(materials, expiryAlerts, preferences = {}) {
  const stock = [];
  const expiry = preferences.showExpiry === false ? [] : expiryAlerts;
  const ids = new Set(expiry.map((alert) => alert.materialId));
  let lowStock = 0;
  let outOfStock = 0;
  for (const material of materials) {
    if (!needsStockAlert(material)) continue;
    lowStock++;
    const empty = material.availableQuantity <= 0;
    if ((empty ? preferences.showOutOfStock : preferences.showLowStock) === false) continue;
    if (empty) outOfStock++;
    ids.add(material.id);
    stock.push(material);
  }
  const dashboard = { outOfStock, lowStock: stock.length - outOfStock, expiry: expiry.length, total: ids.size };
  return { stock, expiry, lowStock, dashboard };
}
