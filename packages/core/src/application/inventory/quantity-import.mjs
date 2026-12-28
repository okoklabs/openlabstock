import { planMaterialDetails } from '../../domain/inventory/material-details.mjs';
import { addQuantity } from '../../domain/inventory/quantity.mjs';
import { DEFAULT_EXPIRY_WARNING_DAYS } from '../../domain/inventory/expiry.mjs';
import { normalizedMaterialName } from '../../domain/materials/name.mjs';

function failure(reason, error) {
  return { ok: false, reason, error };
}

const blank = value => value == null || (typeof value === 'string' && !value.trim());
function numeric(value) {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return NaN;
  const text = value.trim().normalize('NFKC');
  // Reject hexadecimal, units mixed into counts and ambiguous decimal commas.
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return NaN;
  const number = Number(text);
  return number === 0 && /[1-9]/.test(text.split(/[eE]/)[0]) ? NaN : number;
}

// Run the same checks before confirmation and inside the storage transaction.
// A missing expected snapshot keeps the existing programmatic API compatible.
export function reviewQuantityImport(rows, materials) {
  if (!Array.isArray(rows) || !rows.length) return failure('invalid', '文件中没有可导入的数据');
  if (rows.length > 500) return failure('invalid', '单次最多导入 500 行，请拆分文件后重试');
  const exact = new Map(materials.map(item => [item.name.toLowerCase(), item]));
  const normalized = new Map(materials.map(item => [normalizedMaterialName(item.name), item]));
  const names = new Map();
  const entries = [];
  const errors = [];
  for (const [index, row] of rows.entries()) {
    const number = Number.isSafeInteger(row?.sheetRow) && row.sheetRow > 0 ? row.sheetRow : index + 2;
    const name = String(row?.name ?? '').trim();
    const category = String(row?.category ?? '').trim();
    const quantity = numeric(row?.quantity);
    const unit = String(row?.unit ?? '').trim();
    const spec = String(row?.spec ?? '').trim();
    const key = normalizedMaterialName(name);
    const existing = exact.get(name.toLowerCase());
    const duplicate = existing ? null : normalized.get(key);
    const safetyStock = blank(row?.safetyStock) ? existing?.safetyStock ?? 0 : numeric(row.safetyStock);
    const delta = addQuantity(quantity, -(existing?.quantity ?? 0));
    const issue = (message, reason = 'invalid') => errors.push({ number, name, reason, message });
    if (!name || name.length > 120) issue('耗材名称需为 1-120 个字符');
    else if (names.has(key)) issue(`文件中存在重复耗材“${name}”，与第 ${names.get(key)} 行重复`);
    else names.set(key, number);
    if (blank(row?.quantity)) issue('请填写当前库存。确实没有库存时填 0');
    else if (!Number.isFinite(quantity) || quantity < 0) issue('当前库存必须是大于或等于 0 的数字');
    else if (delta === null) issue(`耗材“${name}”的库存差额无法精确记录，请检查数量和小数位数`);
    if (category.length > 80) issue('分类不能超过 80 个字符');
    if (!Number.isFinite(safetyStock) || safetyStock < 0) issue('安全库存必须是大于或等于 0 的数字');
    if (!existing && !duplicate && !unit) issue('新耗材请填写单位，例如盒、瓶或件');
    if (unit.length > 20) issue('单位不能超过 20 个字符');
    if (spec.length > 120) issue('规格、型号不能超过 120 个字符');
    if (duplicate) issue(`耗材“${name}”可能与已有耗材“${duplicate.name}”重复，请统一名称后再导入`, 'conflict');
    if (existing && !existing.active) issue(`耗材“${existing.name}”已归档，请先恢复后再导入`, 'conflict');
    if (existing && existing.trackingMode !== 'quantity') issue(`耗材“${existing.name}”启用了状态化库存，请使用库存单元导入，不能用普通库存表覆盖`, 'conflict');
    if (existing && unit && unit !== existing.unit && existing.quantity !== 0) {
      issue(`耗材“${existing.name}”当前仍有 ${existing.quantity} ${existing.unit} 库存，不能通过导入改为“${unit}”`, 'conflict');
    }
    const expected = row?.expected;
    if (expected !== undefined && (existing
      ? expected?.id !== existing.id || expected.quantity !== existing.quantity || expected.unit !== existing.unit || expected.updatedAt !== existing.updatedAt
      : expected !== null)) {
      issue(`“${name}”在预览后有变化，未导入任何行。请重新核对库存`, 'conflict');
    }
    const details = planMaterialDetails(row, existing, { importRow: true });
    if (details.error) issue(details.error);
    entries.push({ number, details: details.fields, existing, delta, name, quantity, safetyStock,
      category: category || existing?.category || '未分类', unit: unit || existing?.unit, spec: spec || existing?.spec || '' });
  }
  const first = errors[0];
  if (first) {
    // The API identifies a conflict by material. The preview has the full list of row numbers.
    const message = first.reason === 'conflict' ? first.message : `第 ${first.number} 行：${first.message}`;
    return { ...failure(first.reason, message), errors };
  }
  return { ok: true, entries };
}

export function planQuantityImport({ rows, materials, user, group, occurredAt = new Date().toISOString(), createId = () => globalThis.crypto.randomUUID() }) {
  const review = reviewQuantityImport(rows, materials);
  if (!review.ok) return failure(review.reason, review.error);
  const materialChanges = [];
  const transactions = [];
  for (const raw of review.entries) {
    const { existing, delta } = raw;
    const material = existing ? {
      ...existing,
      category: raw.category,
      quantity: raw.quantity,
      safetyStock: raw.safetyStock,
      unit: raw.unit,
      spec: raw.spec,
      updatedAt: occurredAt,
    } : {
      id: createId(), name: raw.name, category: raw.category, quantity: raw.quantity,
      safetyStock: raw.safetyStock, expiryWarningDays: DEFAULT_EXPIRY_WARNING_DAYS,
      unit: raw.unit, spec: raw.spec, trackingMode: 'quantity',
      positionCodeHelp: '', usageContextHelp: '', active: true, updatedAt: occurredAt,
    };
    Object.assign(material, raw.details);
    materialChanges.push(material);
    if (delta === 0) continue;
    transactions.push({
      id: createId(), type: delta > 0 ? 'in' : 'out', materialId: material.id, materialName: material.name,
      quantity: Math.abs(delta), unit: material.unit, userId: user.id, userName: user.name,
      groupId: group?.id ?? '', groupName: group?.name ?? '', sourceType: 'inventory_adjustment',
      counterparty: 'Excel 批量导入', note: existing ? 'Excel 导入库存调整' : 'Excel 导入期初库存', occurredAt,
      operation: 'stock', inventoryUnitId: '', inventoryUnitLabel: '', statusId: '', statusName: '',
      accessScope: '', ownerUserId: '', ownerName: '', positionCode: '', correctionOfId: '',
    });
  }

  return {
    ok: true,
    imported: materialChanges.length,
    adjustments: transactions.length,
    materials: materialChanges,
    transactions,
  };
}
