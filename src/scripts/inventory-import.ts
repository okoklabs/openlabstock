import type { Material } from './inventory-types';
import { reviewQuantityImport } from '../../packages/core/src/application/inventory/quantity-import.mjs';

const headers = {
  name: ['耗材名称', '名称', '品名', '物料名称', 'name'], quantity: ['当前库存', '数量', '库存数量', '现有库存', '库存', 'quantity'],
  category: ['分类', '耗材分类', 'category'], safetyStock: ['安全库存', 'safetystock'],
  storageLocation: ['存放位置', '存放地点', '位置', 'storagelocation'], materialNote: ['耗材备注', '物料备注', 'materialnote'],
  unit: ['单位', '计量单位', '库存单位', 'unit'], spec: ['规格', '规格型号', '规格/型号', '规格、型号', '型号', 'spec'],
};

export function downloadImportTemplate(xlsx: typeof import('xlsx'), prefix: string) {
  const book = xlsx.utils.book_new();
  // Keep examples off the data sheet so an unedited template never adds stock.
  const inventory = xlsx.utils.aoa_to_sheet([[
    '耗材名称（必填）', '当前库存（必填）', '单位（新建必填）', '规格/型号（选填）', '分类（选填）', '安全库存（选填）', '存放位置（选填）', '耗材备注（选填）',
  ]]);
  inventory['!cols'] = [34, 23, 18, 28, 22, 24, 30, 40].map(wch => ({ wch }));
  const guide = xlsx.utils.aoa_to_sheet([
    ['填写说明', '在「可导入库存」从第 2 行填写，每行一种耗材，最多 500 行。', '示例'],
    ['耗材名称（必填）', '按名称匹配。不同规格请在名称中注明，避免重名。', '丁腈手套 M 号'],
    ['当前库存（必填）', '填盘点后的总量，不填本次新增量。清零填 0，不能留空。', 12],
    ['单位（新建必填）', '新耗材必须填。已有耗材留空沿用原单位，不自动换算。', '盒'],
    ['规格/型号（选填）', '填写尺寸、容量或包装说明，不参与数量换算。', 'M 号，100 只/盒'],
    ['分类（选填）', '同类耗材可填相同分类，新耗材默认为「未分类」。', '防护用品'],
    ['安全库存（选填）', '库存提醒的参考数量，新耗材默认 0。', 3],
    ['存放位置（选填）', '写明房间、柜号和层数。留空保留原位置。', '302 室 · B 柜 · 第 2 层'],
    ['耗材备注（选填）', '成员都能看到。留空保留原备注。', '整盒取用，拆封后放回原处'],
    ['更新已有耗材', '选填项留空保留原值。整行空白会跳过，缺必填项会提示行号。'],
    ['导入前核对', '只导入普通数量库存。请核对预览中的增减，再确认导入。'],
  ]);
  guide['!cols'] = [{ wch: 26 }, { wch: 84 }, { wch: 28 }];
  xlsx.utils.book_append_sheet(book, inventory, '可导入库存');
  xlsx.utils.book_append_sheet(book, guide, '填写说明');
  xlsx.writeFile(book, prefix + '-导入模板.xlsx');
}

// A formatted but empty sheet can extend to row 1,048,576. Visit populated
// cells only and keep their original row numbers for the preview.
function spreadsheetRows(sheet: import('xlsx').WorkSheet, utils: typeof import('xlsx').utils) {
  const rows = new Map<number, unknown[]>();
  for (const address of Object.keys(sheet)) {
    if (address.startsWith('!')) continue;
    const cell = sheet[address];
    if (cell.v == null && !cell.f) continue;
    const { r, c } = utils.decode_cell(address);
    const values = rows.get(r + 1) ?? [];
    if (cell.t === 'e' || cell.v == null) values[c] = new Error(`单元格 ${address} 的公式没有有效结果，请核对或粘贴数值。`);
    else if (cell.t === 'd') values[c] = new Error(`单元格 ${address} 被识别为日期。请改为文本或数字后重新填写。`);
    // Preserve zero-padded identifiers without rounding the underlying quantities.
    else values[c] = cell.t === 'n' && /^0\d+$/.test(cell.w ?? '') ? cell.w : cell.v;
    rows.set(r + 1, values);
  }
  const numbers = [...rows.keys()].sort((a, b) => a - b);
  return fields(numbers.map(n => rows.get(n)!), numbers);
}

function fields(grid: unknown[][], numbers?: number[]) {
  const nonempty = (v: unknown) => String(v ?? '').trim() !== '';
  const heading = grid.findIndex(row => row.some(nonempty));
  if (heading < 0) throw new Error('表格是空的。请从表头开始选择数据。');
  const titles = grid[heading].map(value => String(value ?? '').normalize('NFKC').trim()
    .replace(/[\s*]+/g, '').replace(/\((?:必填|选填|新建必填)\)$/, '').toLowerCase());
  const columns = Object.entries(headers).map(([field, names]) => {
    const indexes = titles.flatMap((title, i) => names.includes(title) ? [i] : []);
    if (indexes.length > 1) throw new Error(`有多个“${names[0]}”列，请只保留一列。`);
    return [field, indexes[0]] as const;
  });
  const recognized = new Set(columns.map(([, index]) => index));
  const unknown = titles.find((title, index) => !recognized.has(index) && /单位|规格|型号|安全库存/.test(title));
  if (unknown) throw new Error(`无法识别列“${unknown}”，请使用模板表头。`);
  if (columns.slice(0, 2).some(([, index]) => index === undefined)) {
    throw new Error('第一行需要“耗材名称”和“当前库存”两列表头。也可以用“名称”和“数量”。');
  }
  return grid.flatMap((values, index) => {
    if (index <= heading || !values.some(nonempty)) return [];
    const record = Object.fromEntries(columns.map(([field, i]) => {
      const value = i === undefined ? '' : values[i] ?? '';
      if (value instanceof Error) throw value;
      return [field, value];
    }));
    return [{ ...record, sheetRow: numbers?.[index] ?? index + 1 }];
  });
}

type Options = {
  modal: HTMLElement;
  materials: () => Material[];
  loadXlsx: () => Promise<typeof import('xlsx')>;
  number: (n: number) => string;
  submit: (body: string, requestId: string) => Promise<{ imported: number; adjustments: number }>;
  createId: () => string;
  refresh: () => Promise<unknown>;
  close: () => void;
  toast: (message: string, detail?: string) => void;
};

export function setupInventoryImport(options: Options) {
  const find = <T extends HTMLElement = HTMLElement>(selector: string) => options.modal.querySelector<T>(selector)!;
  const file = find<HTMLInputElement>('[data-import-file]');
  const pick = find<HTMLButtonElement>('[data-choose-import-file]');
  const drop = find('.import-drop');
  const paste = find<HTMLTextAreaElement>('[data-import-paste]');
  const filename = find('[data-import-file-name]');
  const summary = find('[data-import-summary]');
  const table = find('[data-import-review]');
  const result = find('[data-import-result]');
  const confirm = find<HTMLButtonElement>('[data-confirm-import]');
  const refresh = find<HTMLButtonElement>('[data-import-refresh]');
  let serial = 0;
  let current: File | string | null = null;
  let prepared: { body: string; id: string; count: number } | undefined;
  let writing = false;

  function reset() {
    serial++;
    current = null;
    prepared = undefined;
    paste.value = file.value = '';
    find<HTMLDetailsElement>('[data-import-clipboard]').open = false;
    filename.textContent = '尚未选择文件';
    result.hidden = refresh.hidden = true;
    table.replaceChildren();
    confirm.disabled = true;
    confirm.textContent = '确认导入';
  }
  function message(text: string, error = false) {
    result.hidden = false;
    summary.classList.toggle('import-problem', error);
    summary.textContent = text;
  }
  function line(...values: string[]) {
    const row = document.createElement('tr');
    for (const value of values) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.append(cell);
    }
    return row;
  }
  function render(source: string, rows: ReturnType<typeof fields>) {
    const review = reviewQuantityImport(rows, options.materials());
    const body = document.createElement('tbody');
    if (!review.ok) {
      const errors = 'errors' in review && Array.isArray(review.errors) ? review.errors : null;
      message(errors ? `有 ${errors.length} 处需要修改。请改好后重新选择文件或粘贴。` : review.error, true);
      for (const issue of errors ?? []) {
        body.append(line(`第 ${issue.number} 行`, issue.name || '未填名称', issue.message));
      }
      table.replaceChildren(body);
      return;
    }
    const entries = review.entries!;
    let added = 0, reduced = 0, changes = 0;
    const payload = entries.map((item, index) => {
      const { existing, name, unit, quantity, category, spec, safetyStock, delta } = item;
      const fields = item.details as { storageLocation?: string; materialNote?: string };
      const updates = (['storageLocation', 'materialNote'] as const).flatMap(key => {
        const value = fields[key];
        const old = existing?.[key];
        return value && value !== old ? [(key === 'storageLocation' ? '位置 ' : '备注 ') + (old ? old + ' → ' : '') + value] : [];
      });
      const changed = !existing || updates.length > 0 || delta !== 0 || category !== existing.category || spec !== existing.spec
        || safetyStock !== existing.safetyStock || unit !== existing.unit;
      if (!existing) added++;
      if (delta < 0) reduced++;
      if (changed) changes++;
      const action = !existing ? '新增' : delta < 0 ? '减少' : delta > 0 ? '增加' : changed ? '更新资料' : '不变';
      const before = existing ? `${options.number(existing.quantity)} ${existing.unit} → ` : '';
      const details = spec && spec !== existing?.spec ? name + ' · ' + (existing?.spec ? existing.spec + ' → ' : '') + spec : name;
      const row = line(`第 ${item.number} 行`, [details, ...updates].join(' · '), action + '  ' + before + options.number(quantity) + ' ' + unit);
      row.classList.toggle('import-reduction', delta < 0);
      body.append(row);
      const expected = existing ? { id: existing.id, quantity: existing.quantity, unit: existing.unit, updatedAt: existing.updatedAt } : null;
      return { name, unit, quantity, category, spec, safetyStock, ...fields, expected, sheetRow: rows[index].sheetRow };
    });
    table.replaceChildren(body);
    message(`${source} · 共 ${entries.length} 行，新增 ${added} 种，更新 ${changes - added} 种`
      + (reduced ? `，其中 ${reduced} 种库存会减少` : '') + (changes ? '。' : '。与当前库存一致，无需导入。'));
    if (changes) {
      prepared = { body: JSON.stringify({ rows: payload }), id: options.createId(), count: payload.length };
      confirm.textContent = `确认导入 ${payload.length} 行`;
      confirm.disabled = false;
    }
  }
  async function preview(input: File | string) {
    if (writing) return;
    if (typeof input === 'string' && !input.trim()) { reset(); return; }
    const version = ++serial;
    current = input;
    prepared = undefined;
    confirm.disabled = true;
    confirm.textContent = '确认导入';
    refresh.hidden = true;
    filename.textContent = typeof input === 'string' ? '已粘贴表格' : input.name;
    table.replaceChildren();
    message('正在核对库存…');
    try {
      if (typeof input === 'string') {
        file.value = '';
        render('粘贴内容', fields(input.split(/\r?\n/).map(row => row.split('\t'))));
        return;
      }
      paste.value = '';
      find<HTMLDetailsElement>('[data-import-clipboard]').open = false;
      if (!/\.(xlsx?|csv)$/i.test(input.name)) throw new Error('请选择 Excel 或 CSV 文件。');
      const [xlsx, data] = await Promise.all([options.loadXlsx(), input.arrayBuffer()]);
      if (serial !== version) return;
      let content = data;
      const csv = /\.csv$/i.test(input.name);
      if (csv) {
        // Excel on Chinese Windows may export legacy CSV without a UTF-8 BOM.
        const bytes = new Uint8Array(data);
        const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
          : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
        let text: string;
        try { text = new TextDecoder(encoding, { fatal: true }).decode(data); }
        catch { text = new TextDecoder('gb18030', { fatal: true }).decode(data); }
        content = new TextEncoder().encode(text).buffer;
      }
      const book = xlsx.read(content, { type: 'array', raw: true, cellDates: true, ...(csv ? { codepage: 65001 } : {}) });
      const sheetName = ['可导入库存', '逐耗材统计'].find(name => book.SheetNames.includes(name)) ?? book.SheetNames[0];
      const sheet = book.Sheets[sheetName];
      if (!sheet?.['!ref']) throw new Error('没有找到数据。请选择包含库存表的文件。');
      render(sheetName, spreadsheetRows(sheet, xlsx.utils));
    } catch (error) {
      if (serial === version) message(`无法导入。${(error as Error).message} 请检查表格后重试。`, true);
    }
  }
  pick.addEventListener('click', () => { file.value = ''; file.click(); });
  file.addEventListener('change', () => { if (file.files?.[0]) void preview(file.files[0]); });
  paste.addEventListener('input', () => void preview(paste.value));
  drop.addEventListener('dragover', event => { event.preventDefault(); if (!writing) drop.classList.add('dragging'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('dragging'));
  drop.addEventListener('drop', event => {
    event.preventDefault();
    drop.classList.remove('dragging');
    if (writing) return;
    const files = event.dataTransfer?.files;
    if (files?.length === 1) void preview(files[0]);
    else { reset(); message('请一次拖入一个文件。', true); }
  });
  refresh.addEventListener('click', async () => {
    const version = serial;
    refresh.disabled = true;
    try {
      await options.refresh();
      if (serial === version && current) await preview(current);
    } catch { if (serial === version) message('未能获取最新库存。请重新核对。', true); }
    finally { refresh.disabled = false; }
  });
  confirm.addEventListener('click', async () => {
    if (writing || !prepared || confirm.disabled) return;
    const request = prepared;
    writing = true;
    pick.disabled = paste.disabled = confirm.disabled = true;
    confirm.textContent = '正在导入…';
    try {
      const saved = await options.submit(request.body, request.id);
      if (prepared !== request) return;
      reset();
      options.close();
      const success = `已导入 ${saved.imported} 行，生成 ${saved.adjustments} 笔库存流水`;
      try { await options.refresh(); options.toast(success); }
      catch { options.toast(success, '请刷新查看，勿重复导入'); }
    } catch (error) {
      if (prepared !== request) return;
      const status = (error as { status?: number }).status;
      if (!status || status >= 500 || status === 408 || status === 409) {
        prepared = undefined;
        refresh.hidden = false;
        message(status === 409 ? (error as Error).message : '未收到导入结果。请先核对最新库存，避免重复导入。', true);
      } else message((error as Error).message, true);
      confirm.textContent = `确认导入 ${request.count} 行`;
      confirm.disabled = !prepared;
    } finally {
      writing = false;
      pick.disabled = paste.disabled = false;
    }
  });
  return { reset, busy: () => writing };
}
