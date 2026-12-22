export function needsStockAlert(material) {
  return material.active && material.availableQuantity <= material.safetyStock;
}

// Only compare active alerts. Empty stock comes first even when its safety level is zero.
export function compareStockAlerts(left, right) {
  if (!left.availableQuantity || !right.availableQuantity) return left.availableQuantity - right.availableQuantity;
  return left.availableQuantity / left.safetyStock - right.availableQuantity / right.safetyStock;
}
