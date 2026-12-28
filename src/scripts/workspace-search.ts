import { $, $$ } from './ui';
import { materialSearch } from './material-search.mjs';
import type { Material, InventoryUnit } from './inventory-types';

type Device = { name: string; code: string; location: string };
type Result = { key: 'stock' | 'equipment' | 'units' | 'records'; name: string; detail?: string;
  rank: number; count: number; more?: boolean; select: () => void };
type SearchHost = {
  context: () => { materials: Material[]; archived: boolean; devices: boolean } | null;
  label: (query: string) => boolean;
  devices: (query: string, signal: AbortSignal) => Promise<{ items: Device[]; more: boolean }>;
  units: (query: string, signal: AbortSignal) => Promise<InventoryUnit[]>;
  records: (query: string, signal: AbortSignal) => Promise<number>;
  showStock: (query: string, active: boolean) => void;
  showDevices: (query: string) => void;
  showUnit: (query: string, unit: InventoryUnit, count: number) => void;
  showRecords: (query: string) => void;
  open: (dialog: HTMLElement) => void;
  close: () => void;
  notify: (text: string) => void;
};

const fold = (value: string) => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, '');
function best<T>(items: T[], query: string, fields: (item: T) => string[]) {
  const term = fold(query);
  let rank = 0;
  let item = items[0];
  for (const candidate of items) {
    for (const field of fields(candidate)) {
      if (!field) continue;
      const name = fold(field);
      if (name === term) return { item: candidate, rank: 3 };
      const score = name.startsWith(term) ? 2 : name.includes(term) ? 1 : 0;
      if (score > rank) { item = candidate; rank = score; }
    }
  }
  return { item, rank };
}

// Keep each category scoped to its own authorized endpoint. No results are persisted.
async function collect(host: SearchHost, context: NonNullable<ReturnType<SearchHost['context']>>, q: string, signal: AbortSignal) {
  const match = materialSearch(q);
  const found = context.materials.filter(m => (m.active || context.archived) && match(m.name, m.category, m.spec, m.storageLocation ?? '', m.materialNote ?? '', m.unit));
  const stock = found.some(m => m.active) ? found.filter(m => m.active) : found;
  const results: Result[] = [];
  if (stock.length) {
    const { item, rank } = best(stock, q, m => [m.name]);
    results.push({ key: 'stock', rank, count: stock.length, name: item.name,
      detail: [item.storageLocation, item.spec, !item.active ? '已归档' : '可用 ' + item.availableQuantity + ' ' + item.unit].filter(Boolean).join(' · '),
      select: () => host.showStock(q, item.active) });
  }
  const [devices, units, records] = await Promise.allSettled([
    context.devices && q.length <= 120 ? host.devices(q, signal) : null,
    host.units(q, signal), host.records(q, signal),
  ]);
  if (devices.status === 'fulfilled' && devices.value?.items.length) {
    const { items, more } = devices.value;
    const { item, rank } = best(items, q, d => [d.name, d.code]);
    results.push({ key: 'equipment', rank, count: items.length, more, name: item.name, detail: item.location,
      select: () => host.showDevices(q) });
  }
  if (units.status === 'fulfilled' && units.value.length) {
    const { item, rank } = best(units.value, q, u => [u.label, u.displayLabel, u.positionCode]);
    const count = units.value.length;
    results.push({ key: 'units', rank, count, name: item.displayLabel || item.label || q, detail: item.positionCode,
      select: () => host.showUnit(q, item, count) });
  }
  if (records.status === 'fulfilled' && records.value > 0) {
    results.push({ key: 'records', rank: -1, count: records.value, name: '查看相关记录', detail: q,
      select: () => host.showRecords(q) });
  }
  const unavailable = [devices, units, records].some(r => r.status === 'rejected');
  return { results: results.sort((a, b) => b.rank - a.rank), unavailable };
}

export function setupWorkspaceSearch(host: SearchHost) {
  const field = $<HTMLInputElement>('[data-global-search]')!;
  const dialog = $('[data-modal="search-results"]')!;
  const list = $('[data-results-list]', dialog)!;
  const rows = $$<HTMLButtonElement>('[data-result]', list);
  const warning = $('[data-result-warning]', dialog)!;
  let pending: AbortController | undefined;
  function cancel() {
    pending?.abort();
    pending = undefined;
    field.removeAttribute('aria-busy');
  }
  function clear() {
    cancel();
    for (const row of rows) {
      row.hidden = true;
      row.onclick = null;
      for (const label of $$('[data-name], [data-detail], [data-count]', row)) label.textContent = '';
    }
  }
  function follow(result: Result) {
    field.value = '';
    if (dialog.classList.contains('open')) host.close();
    result.select();
    const heading = $('.view.active h1');
    if (heading && !$('.modal-backdrop.open')) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
  }
  field.addEventListener('input', cancel);
  field.addEventListener('keydown', async event => {
    if (event.key === 'Escape') cancel();
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    clear();
    const q = field.value.trim();
    const context = host.context();
    if (!q || !context) return;
    if (host.label(q)) { field.value = ''; return; }
    const controller = new AbortController();
    pending = controller;
    // A disconnected paired terminal should still return its local matches.
    const deadline = window.setTimeout(() => controller.abort(), 4000);
    field.setAttribute('aria-busy', 'true');
    const { results, unavailable } = await collect(host, context, q, controller.signal)
      .finally(() => window.clearTimeout(deadline));
    if (pending !== controller) return;
    pending = undefined;
    field.removeAttribute('aria-busy');
    if (!results.length) {
      host.notify(unavailable ? '部分内容暂时无法查询，请稍后重试。' : '没有找到匹配的耗材、设备或记录');
      return;
    }
    if (results.length === 1) {
      follow(results[0]);
      if (unavailable) host.notify('已打开匹配项，其他类别暂时无法查询。');
      return;
    }
    warning.hidden = !unavailable;
    warning.textContent = unavailable ? '部分内容暂时无法查询，已显示可用结果。' : '';
    for (const result of results) {
      const row = rows.find(r => r.dataset.result === result.key)!;
      $('[data-name]', row)!.textContent = result.name;
      $('[data-detail]', row)!.textContent = result.detail || '';
      $('[data-count]', row)!.textContent = result.count > 1 || result.more ? ' · ' + result.count + (result.more ? '+' : '') + ' 项' : '';
      row.hidden = false;
      row.onclick = () => follow(result);
      list.append(row);
    }
    host.open(dialog);
  });
  return { cancel, clear };
}
