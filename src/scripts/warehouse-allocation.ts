import { addQuantity } from '../../packages/core/src/domain/inventory/quantity.mjs';

export type AllocationMaterial = { id: string; name: string; quantity: number; unit: string };

export function allocationEditor(root: HTMLElement, materials: AllocationMaterial[]) {
  const fields = document.createElement('div');
  fields.className = 'allocation-fields';
  const rows = materials.map(material => {
    const row = document.createElement('div');
    row.className = 'allocation-row';
    const label = document.createElement('strong');
    label.textContent = material.name;
    const remaining = document.createElement('span');
    row.append(label, remaining);
    return { material, row, remaining, inputs: [] as HTMLInputElement[] };
  });
  const names: HTMLInputElement[] = [];
  function refresh(updated = rows) {
    for (const { material, remaining, inputs } of updated) {
      const left = inputs.reduce<number | null>((n, field) => n === null ? null :
        addQuantity(n, field.value === '' && !field.validity.badInput ? 0 : -field.valueAsNumber), material.quantity);
      remaining.textContent = '库存 ' + material.quantity + ' ' + material.unit +
        (left === null ? ' · 请检查数量' : left === 0 ? ' · 已分完' : left > 0 ? ' · 还差 ' + left : ' · 超出 ' + -left);
    }
  }
  function addWarehouse() {
    if (names.length >= 50) throw new Error('最多支持 50 个仓库。');
    const name = document.createElement('input');
    name.maxLength = 64;
    const number = names.length + 1;
    const label = document.createElement('label');
    label.className = 'field';
    label.append('仓库 ' + number + ' 名称', name);
    fields.append(label);
    names.push(name);
    for (const entry of rows) {
      const { material, inputs, row } = entry;
      const field = document.createElement('input');
      field.type = 'number';
      field.min = '0';
      field.step = 'any';
      field.inputMode = 'decimal';
      field.placeholder = '不存放';
      const cell = document.createElement('label');
      cell.className = 'field';
      const title = document.createElement('span');
      const syncLabel = () => {
        title.textContent = name.value.trim() || '仓库 ' + number;
        field.setAttribute('aria-label', material.name + ' · ' + title.textContent);
      };
      name.addEventListener('input', syncLabel);
      syncLabel();
      field.addEventListener('input', () => refresh([entry]));
      inputs.push(field);
      cell.append(title, field);
      row.append(cell);
    }
    refresh();
    return name;
  }
  function removeWarehouse() {
    if (names.length <= 1) return;
    names.pop()?.parentElement?.remove();
    for (const row of rows) row.inputs.pop()?.parentElement?.remove();
    refresh();
  }
  root.replaceChildren(fields, ...rows.map(r => r.row));
  root.hidden = false;
  addWarehouse();
  addWarehouse();
  function collect() {
    return names.map((field, index) => {
      if (!field.value.trim()) { field.focus(); throw new Error('请填写仓库名称。'); }
      const items = rows.flatMap(({ material, inputs }) => {
        const input = inputs[index];
        if (!input.checkValidity()) { input.focus(); throw new Error('请填写非负数量。'); }
        return input.value === '' ? [] : [{ materialId: material.id, quantity: input.valueAsNumber }];
      });
      return { id: 'store-' + (index + 1), name: field.value.trim(), items };
    });
  }
  return { addWarehouse, removeWarehouse, collect, count: () => names.length };
}
