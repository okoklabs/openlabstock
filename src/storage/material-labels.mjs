import { materialIdPattern } from '../../packages/core/src/domain/inventory/qr.mjs';

// Labels are lookup keys, never alternate ids for writes. Use the existing
// indexed metadata store so no material, transaction or unit id is rewritten.
const prefix = 'warehouse_material_label:';
const conflict = () => Object.assign(new Error('旧标签与库存档案不一致，请重新核对耗材。'), { statusCode: 409 });

export function readMaterialLabels(db) {
  return db.prepare(`SELECT substr(k.key, ?) AS label, k.value AS materialId
    FROM metadata k JOIN materials m ON m.id = k.value
    WHERE k.key GLOB ? AND m.tracking_mode = 'quantity' ORDER BY k.key`)
    .all(prefix.length + 1, prefix + '*').map(({ label, materialId }) => [label, materialId]);
}

export function resolveMaterialLabel(db, id) {
  return db.prepare(`SELECT m.id FROM metadata k JOIN materials m ON m.id = k.value
    WHERE k.key = ? AND m.tracking_mode = 'quantity'`).get(prefix + id)?.id ?? id;
}

export function checkMaterialLabels(db, labels, { merging = false, save = false } = {}) {
  if (!Array.isArray(labels)) throw conflict();
  if (!labels.length) return [];
  const lookup = db.prepare(`SELECT m.id, m.name, m.spec, m.unit, m.active FROM materials m
    WHERE m.id = ? AND m.tracking_mode = 'quantity'
    AND NOT EXISTS (SELECT 1 FROM materials WHERE id = ?)
    AND NOT EXISTS (SELECT 1 FROM inventory_units WHERE id = ?)`);
  const existing = db.prepare('SELECT value FROM metadata WHERE key = ?');
  const insert = save && db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)');
  const seen = new Set();
  return labels.map(pair => {
    if (!Array.isArray(pair) || pair.length !== 2 || pair.some(id => typeof id !== 'string'
        || !materialIdPattern.test(id) || id !== id.toLowerCase())) throw conflict();
    const [label, materialId] = pair;
    const target = lookup.get(materialId, label, label);
    const previous = existing.get(prefix + label);
    if (seen.has(label) || !target || (merging && !target.active)
        || (previous && previous.value !== materialId)) throw conflict();
    seen.add(label);
    if (save && !previous) insert.run(prefix + label, materialId);
    return { label, materialId, name: target.name, spec: target.spec, unit: target.unit };
  });
}
