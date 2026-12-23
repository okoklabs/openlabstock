import { planWarehouseTransfer, addQuantity } from '../../packages/core/src/domain/inventory/quantity.mjs';

type Item = { id: string; name: string; unit: string; active: boolean; trackingMode: string; quantity: number };
type Balance = { id: string; name: string; quantity: number };
type Transfer = { materialName: string; quantity: number; unit: string; fromName: string; toName: string; userName: string; occurredAt: string };
type Controls = {
  onTransfer(): void;
  api<T>(url: string, options?: RequestInit): Promise<T>;
  openModal(node: Element): void;
  askConfirmation(options: { title: string; message: string; confirmLabel: string; focusCancel: boolean }): Promise<boolean>;
  refreshM3Select(node: HTMLSelectElement): void;
  formatTime(time: string): string;
  formatNumber(n: number): string;
  toast(message: string): void;
  createStockRequestId(): string;
};

export function setupTransfers({ api, openModal, askConfirmation, refreshM3Select, formatTime, formatNumber, toast, createStockRequestId, onTransfer }: Controls) {
  const modal = document.querySelector<HTMLElement>('[data-modal="transfers"]')!;
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => modal.querySelector<T>(selector)!;
  const form = get<HTMLFormElement>('form');
  const create = get<HTMLButtonElement>('[data-create-transfer]');
  const history = get<HTMLButtonElement>('[data-transfer-history]');
  const list = get('[data-transfer-list]');
  const rows = get('[data-transfer-rows]');
  const status = get('[data-transfer-status]');
  const more = get<HTMLButtonElement>('[data-transfer-more]');
  const filter = get<HTMLSelectElement>('#transfer-filter');
  const item = get<HTMLInputElement>('#transfer-item');
  const from = get<HTMLSelectElement>('#transfer-from');
  const to = get<HTMLSelectElement>('#transfer-to');
  const quantity = get<HTMLInputElement>('#transfer-quantity');
  const hint = get('[data-transfer-hint]');
  const submit = get<HTMLButtonElement>('button[type="submit"]');
  const endpoint = '/api/warehouse-transfers';
  let material: Item | undefined;
  let catalog: Item[] = [];
  let balances: Balance[] = [];
  let revision = 0;
  let next: number | null = null;
  let actor = '';
  let manager = false;
  let saving = false;
  const pending = new Map<string, string>();
  const message = (error: unknown) => error instanceof Error ? error.message : '连接失败，请重试。';

  async function loadRecords() {
    const version = ++revision;
    more.hidden = true;
    status.textContent = '正在读取调拨记录…';
    try {
      const query = new URLSearchParams();
      if (next) query.set('before', String(next));
      if (filter.value) query.set('warehouseId', filter.value);
      const page = await api<{ items: Transfer[]; next: number | null; warehouseNames: Record<string, string> }>(
        endpoint + (query.size ? '?' + query.toString() : ''));
      if (version !== revision) return;
      if (!next) {
        const previous = filter.value;
        filter.replaceChildren(new Option('全部仓库', ''));
        for (const [id, name] of Object.entries(page.warehouseNames)) filter.add(new Option(name, id));
        filter.value = previous;
        refreshM3Select(filter);
      }
      for (const record of page.items) {
        const row = document.createElement('div');
        row.className = 'material-info-item';
        const title = document.createElement('strong');
        title.textContent = record.materialName + ' · ' + formatNumber(record.quantity) + ' ' + record.unit;
        const detail = document.createElement('span');
        detail.textContent = record.fromName + ' 调至 ' + record.toName + ' · ' + record.userName + ' · ' + formatTime(record.occurredAt);
        row.append(title, detail);
        rows.append(row);
      }
      next = page.next;
      status.textContent = rows.childElementCount ? (next ? '已显示 ' : '共 ') + rows.childElementCount + ' 笔' : '暂无调拨记录';
      more.textContent = '加载更多';
      more.hidden = !next;
    } catch (error) {
      if (version !== revision) return;
      status.textContent = message(error);
      more.textContent = '重新加载';
      more.hidden = false;
    }
  }

  function preview() {
    submit.disabled = true;
    if (!material || balances.length < 2) return;
    if (!from.value || !to.value) {
      hint.textContent = '请选择调出仓和调入仓。';
      return;
    }
    const total = balances.reduce<number | null>((sum, row) => addQuantity(sum, row.quantity), 0);
    const plan = planWarehouseTransfer({ ...material, quantity: total }, balances, from.value, to.value, quantity.valueAsNumber);
    hint.textContent = !quantity.value ? '请输入实际交接的数量。' : plan.error ??
      `预计调拨后：${plan.fromName} 余 ${formatNumber(plan.fromBalance)} ${material.unit}，${plan.toName} 余 ${formatNumber(plan.toBalance)} ${material.unit}。`;
    submit.disabled = saving || Boolean(plan.error);
  }

  function fill(select: HTMLSelectElement, options: Balance[], placeholder: string) {
    select.replaceChildren();
    if (options.length !== 1) select.add(new Option(placeholder, ''));
    for (const row of options) select.add(new Option(row.name + ' · 余 ' + formatNumber(row.quantity) + ' ' + material?.unit, row.id));
    select.disabled = !options.length;
    refreshM3Select(select);
  }

  function destinations() {
    fill(to, from.value ? balances.filter(row => row.id !== from.value) : [], '选择调入仓');
    preview();
  }

  async function selectItem() {
    const version = ++revision;
    submit.disabled = true;
    balances = [];
    fill(from, [], '选择调出仓');
    fill(to, [], '选择调入仓');
    material = catalog.find(m => m.active && m.trackingMode === 'quantity' && m.name === item.value.trim());
    quantity.placeholder = material ? '单位：' + material.unit : '';
    hint.textContent = '请选择至少分配到两个仓库的数量型耗材。';
    if (!material) return;
    hint.textContent = '正在查询各仓余量…';
    try {
      const result = await api<Balance[]>('/api/warehouse-balances?materialId=' + encodeURIComponent(material.id));
      if (version !== revision) return;
      balances = result;
      if (balances.length < 2) {
        hint.textContent = '该耗材未分配到两个仓库，暂时不能调拨。';
        return;
      }
      const sources = balances.filter(row => row.quantity > 0);
      fill(from, sources, '选择调出仓');
      destinations();
      if (!sources.length) hint.textContent = '各仓均无可调出的库存。';
    } catch (error) {
      if (version === revision) hint.textContent = message(error);
    }
  }

  function show(edit: boolean) {
    form.hidden = !edit;
    list.hidden = edit;
    for (const button of [create, history]) {
      const selected = (button === create) === edit;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-pressed', String(selected));
    }
    if (edit) void selectItem();
    else {
      next = null;
      rows.replaceChildren();
      void loadRecords();
    }
  }

  create.onclick = () => { if (form.hidden && manager) show(true); };
  history.onclick = () => { if (list.hidden) show(false); };
  more.onclick = loadRecords;
  filter.onchange = () => show(false);
  item.oninput = () => { quantity.value = ''; void selectItem(); };
  from.onchange = destinations;
  to.onchange = preview;
  quantity.oninput = preview;
  form.onsubmit = async event => {
    event.preventDefault();
    if (saving || !manager || submit.disabled || !material) return;
    const version = revision;
    const body = JSON.stringify({ materialId: material.id, fromId: from.value, toId: to.value, quantity: quantity.valueAsNumber });
    const key = actor + ':' + body;
    const description = material.name + ' ' + formatNumber(quantity.valueAsNumber) + ' ' + material.unit;
    if (!await askConfirmation({ title: '确认已完成交接？', message: description + '。' + hint.textContent, confirmLabel: '确认调拨', focusCancel: true })
        || version !== revision || saving) return;
    const id = pending.get(key) ?? createStockRequestId();
    pending.set(key, id);
    saving = true;
    form.inert = true;
    history.disabled = true;
    submit.disabled = true;
    hint.textContent = '正在保存调拨单…';
    try {
      await api(endpoint, { method: 'POST', body, headers: { 'x-request-id': id } });
      pending.delete(key);
      onTransfer();
      if (version !== revision || !modal.classList.contains('open')) return;
      form.reset();
      filter.value = '';
      toast('已登记调拨：' + description);
      show(false);
      history.disabled = false;
      history.focus();
    } catch (error) {
      if (version === revision) hint.textContent = message(error) + ' 请先核对调拨记录，再重试原单。';
    } finally {
      saving = false;
      form.inert = false;
      history.disabled = false;
      if (version === revision) submit.disabled = false;
      else if (!form.hidden) preview();
    }
  };

  return (userId: string, canManage: boolean, materials: Item[]) => {
    actor = userId;
    manager = canManage;
    catalog = materials;
    filter.replaceChildren(new Option('全部仓库', ''));
    refreshM3Select(filter);
    form.reset();
    get('[data-transfer-tabs]').hidden = !manager;
    show(manager);
    openModal(modal);
  };
}
