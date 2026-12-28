// Catalog details are independent of each movement's note and individual unit positions.
export const hasMaterialDetails = (input) =>
  input?.storageLocation !== undefined || input?.materialNote !== undefined;

export function planMaterialDetails(input, current = {}, { importRow = false } = {}) {
  const fields = {};
  for (const [key, label, limit] of [['storageLocation', '存放位置', 120], ['materialNote', '耗材备注', 400]]) {
    const raw = input?.[key];
    if (raw === undefined || (importRow && (raw === null || String(raw).trim() === ''))) continue;
    if (typeof raw !== 'string' || raw.includes('\0')) return { error: label + '请填写文本' };
    const value = raw.trim();
    if (value.length > limit) return { error: label + '不能超过 ' + limit + ' 个字符' };
    const expected = input.expectedDetails?.[key];
    if (!importRow && expected !== undefined && expected !== (current[key] ?? '') && value !== (current[key] ?? '')) {
      return { conflict: true, error: label + '已被其他人修改，请刷新后再试' };
    }
    fields[key] = value;
  }
  return { fields };
}
