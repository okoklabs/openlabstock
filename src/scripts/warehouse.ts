type Direction = 'in' | 'out';
type Choice = { statusId: string; statusName: string; accessScope: 'shared' | 'user'; positionCode: string; quantity: number };
type BaseItem = { id: string; name: string; spec: string; unit: string };
type Item = BaseItem & ({ kind: 'material'; quantity: number } | { kind: 'unit'; choices: Choice[]; statuses: { id: string; name: string }[] });
type Line = { item: Item; quantity: number; choice: string };
type Identity = { sessionId: string; name: string; group: string; expiresInMs: number };

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const form = (id: string) => element<HTMLFormElement>(id);
const input = (id: string) => element<HTMLInputElement>(id);
const button = (id: string) => element<HTMLButtonElement>(id);
const badge = input('badge');
const scan = input('scan-text');
const confirm = button('confirm');
const cart = element('cart');
const results = element('search-results');
const notice = element('notice');
const rows = new Map<string, Line>();
let direction: Direction = 'out';
let identity: Identity | null = null;
let expiry: number | undefined;
let lastTouch = 0;
let busy = false;
let pending: object | null = null;

class RequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function api<T>(path: string, body?: object, sessionId = identity?.sessionId): Promise<T> {
  const headers: Record<string, string> = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (sessionId) headers['X-Warehouse-Session'] = sessionId;
  const response = await fetch(`/api/warehouse/${path}`, {
    method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store', signal: AbortSignal.timeout(12_000),
  });
  const payload = await response.json();
  if (!response.ok) throw new RequestError(payload.error ?? '登记服务暂时不可用。', response.status);
  return payload as T;
}

function message(text = '', error = false) {
  notice.textContent = text;
  notice.toggleAttribute('data-error', error);
}

function focusScanner(field: HTMLInputElement) {
  if (window.matchMedia('(pointer: fine)').matches) field.focus();
}

function clearResults() {
  results.replaceChildren();
  results.hidden = true;
}

function waitForMember(text = '', error = false) {
  const previous = identity;
  identity = null;
  window.clearTimeout(expiry);
  pending = null;
  rows.clear();
  clearResults();
  element('member-name').textContent = '';
  element('member-group').textContent = '';
  for (const id of ['badge-form', 'login-form', 'scan-form', 'search-form', 'confirm-form']) form(id).reset();
  element<HTMLDetailsElement>('manual-login').open = false;
  element<HTMLDetailsElement>('manual-item').open = false;
  element('register').hidden = true;
  element('identify').hidden = false;
  direction = 'out';
  document.querySelector<HTMLInputElement>('[name="direction"][value="out"]')!.checked = true;
  drawCart();
  message(text, error);
  focusScanner(badge);
  if (previous) void api('end', {}, previous.sessionId).catch(() => undefined);
}

function trackExpiry(next: Identity) {
  identity = next;
  lastTouch = Date.now();
  window.clearTimeout(expiry);
  expiry = window.setTimeout(() => {
    if (busy) {
      expiry = window.setTimeout(() => {
        if (identity?.sessionId === next.sessionId && lastTouch + next.expiresInMs <= Date.now()) {
          waitForMember('登记超时。本机不会替你提交，请重新识别。');
        }
      }, 12_500);
      return;
    }
    waitForMember(pending ? '提交结果未知，请到工作台流水核对。' : '登记超时，未提交的清单已清空。');
  }, next.expiresInMs);
}

async function run(work: () => Promise<void>, trigger?: HTMLButtonElement) {
  if (busy) return;
  busy = true;
  if (trigger) trigger.disabled = true;
  try {
    await work();
  } catch (error) {
    const text = error instanceof RequestError ? error.message : '未收到本机服务响应，请检查启动窗口后重试。';
    if (error instanceof RequestError && error.status === 401 && identity) waitForMember(text, true);
    else message(text, true);
  } finally {
    busy = false;
    if (trigger) trigger.disabled = false;
    confirm.disabled = !rows.size;
  }
}

function updateControls() {
  const frozen = pending !== null;
  element('counterparty-label').textContent = direction === 'out' ? '去向' : '来源';
  confirm.textContent = frozen ? '重试提交' : direction === 'out' ? '确认出库' : '确认入库';
  for (const control of document.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
    '[name="direction"], #scan-form input, #scan-form button, #search-form input, #search-form button, #counterparty, #note, #search-results button',
  )) control.disabled = frozen;
  confirm.disabled = !rows.size || busy;
}

function buildChoices(line: Line) {
  if (line.item.kind !== 'unit') return null;
  const label = document.createElement('label');
  label.className = 'input-label';
  label.textContent = direction === 'out' ? '库存明细' : '入库状态与归属';
  const select = document.createElement('select');
  select.required = true;
  select.add(new Option('请选择', ''));
  if (direction === 'out') {
    line.item.choices.forEach((option, index) => {
      const position = option.positionCode ? ` · ${option.positionCode}` : '';
      select.add(new Option(`${option.statusName} · ${option.accessScope === 'user' ? '本人自用' : '开放'}${position} · ${option.quantity} ${line.item.unit}`, String(index)));
    });
  } else {
    for (const status of line.item.statuses) {
      select.add(new Option(`${status.name} · 开放`, `${status.id}:shared`));
      select.add(new Option(`${status.name} · 本人自用`, `${status.id}:user`));
    }
  }
  if (select.options.length === 2 && !line.choice) line.choice = select.options[1].value;
  select.value = line.choice;
  select.disabled = pending !== null;
  select.addEventListener('change', () => { line.choice = select.value; });
  label.append(select);
  return label;
}

function drawCart() {
  cart.replaceChildren();
  for (const line of rows.values()) {
    const item = line.item;
    const row = document.createElement('li');
    row.className = item.kind === 'unit' ? 'cart-line unit-line' : 'cart-line';
    const title = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = item.name;
    const spec = document.createElement('small');
    spec.textContent = [item.spec, item.kind === 'material' ? `现有 ${item.quantity} ${item.unit}` : item.unit].filter(Boolean).join(' · ');
    title.append(name, spec);
    const label = document.createElement('label');
    label.className = 'input-label';
    label.textContent = '数量';
    const quantity = document.createElement('input');
    quantity.type = 'number';
    quantity.min = '0';
    quantity.step = 'any';
    quantity.required = true;
    quantity.value = String(line.quantity);
    quantity.disabled = pending !== null;
    quantity.setAttribute('aria-label', `${item.name}数量`);
    quantity.addEventListener('input', () => { line.quantity = quantity.valueAsNumber; });
    label.append(quantity);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '移除';
    remove.setAttribute('aria-label', `移除${item.name}`);
    remove.disabled = pending !== null;
    remove.addEventListener('click', () => { rows.delete(item.id); drawCart(); focusScanner(scan); });
    row.append(title);
    const choices = buildChoices(line);
    if (choices) row.append(choices);
    row.append(label, remove);
    cart.append(row);
  }
  element('cart-count').textContent = `${rows.size} 项`;
  element('cart-empty').hidden = rows.size > 0;
  updateControls();
}

function addItem(item: Item) {
  if (pending) return;
  if (rows.has(item.id)) {
    message(`${item.name}已在清单里。需要更多时，请修改该行数量。`);
  } else if (rows.size >= 50) {
    message('一张清单最多 50 项，请先完成当前登记。', true);
  } else {
    rows.set(item.id, { item, quantity: 1, choice: '' });
    drawCart();
    message(`已添加 ${item.name}。`);
  }
  scan.value = '';
  focusScanner(scan);
}

function showResults(items: Item[]) {
  clearResults();
  if (!items.length) return message('未找到可添加的物品，请换个名称或检查标签。', true);
  for (const item of items) {
    const row = document.createElement('li');
    const add = document.createElement('button');
    add.type = 'button';
    add.textContent = `添加 ${[item.name, item.spec].filter(Boolean).join(' · ')}`;
    add.addEventListener('click', () => addItem(item));
    row.append(add);
    results.append(row);
  }
  results.hidden = false;
  message(`找到 ${items.length} 项，请选择物品。`);
}

async function identify(payload: object) {
  const next = await api<Identity>('identify', payload);
  trackExpiry(next);
  element('member-name').textContent = next.name;
  element('member-group').textContent = next.group;
  element('identify').hidden = true;
  element('register').hidden = false;
  message();
  focusScanner(scan);
}

function onSubmit(id: string, action: (event: SubmitEvent) => Promise<void>) {
  form(id).addEventListener('submit', (event) => {
    event.preventDefault();
    void run(() => action(event), event.submitter instanceof HTMLButtonElement ? event.submitter : undefined);
  });
}

onSubmit('badge-form', async () => {
  const code = badge.value;
  badge.value = '';
  await identify({ code });
});
onSubmit('login-form', async () => {
  const fields = new FormData(form('login-form'));
  form('login-form').reset();
  await identify({ username: fields.get('username'), password: fields.get('password') });
});
onSubmit('scan-form', async () => {
  if (pending) return;
  const value = scan.value.trim();
  if (!value) return;
  if (/^OLS1[A-F0-9]{32}$/i.test(value)) {
    message('这是个人码。请先点击「结束 / 换人」，再为下一位成员识别。', true);
    scan.select();
    return;
  }
  try {
    const { items } = await api<{ items: Item[] }>(`items?code=${encodeURIComponent(value)}`);
    if (items.length === 1) { clearResults(); addItem(items[0]); }
    else { showResults(items); scan.select(); }
  } catch (error) {
    scan.select();
    throw error;
  }
});
onSubmit('search-form', async () => {
  if (pending) return;
  const { items } = await api<{ items: Item[] }>(`items?q=${encodeURIComponent(input('search-text').value)}`);
  showResults(items);
});

button('end-session').addEventListener('click', () => {
  if (!busy) waitForMember(pending ? '上一次提交结果未知，请在工作台流水中核对。' : '已结束，下一位成员可以开始。');
});
for (const radio of document.querySelectorAll<HTMLInputElement>('[name="direction"]')) {
  radio.addEventListener('change', () => {
    direction = radio.value as Direction;
    rows.forEach((line) => { line.choice = ''; });
    drawCart();
  });
}

onSubmit('confirm-form', async () => {
  if (!pending) {
    if ([...rows.values()].some((row) => !(row.quantity > 0) || (row.item.kind === 'unit' && !row.choice))) {
      message('请填写大于零的数量，并为库存单元选择明细。', true);
      return;
    }
    pending = {
      requestId: crypto.randomUUID(), type: direction, counterparty: input('counterparty').value, note: input('note').value,
      lines: [...rows.values()].map(({ item, quantity, choice }) => {
        const base = { id: item.id, kind: item.kind, quantity };
        if (item.kind === 'material') return base;
        if (direction === 'out') {
          const { statusId, accessScope, positionCode } = item.choices[Number(choice)];
          return { ...base, statusId, accessScope, positionCode };
        }
        const [statusId, accessScope] = choice.split(':');
        return { ...base, statusId, accessScope, positionCode: '' };
      }),
    };
    drawCart();
  }
  try {
    const receipt = await api<{ count: number }>('register', pending);
    waitForMember(`已保存 ${receipt.count} 项${direction === 'out' ? '出库' : '入库'}登记。`);
  } catch (error) {
    if (error instanceof RequestError && error.status < 500) {
      pending = null;
      drawCart();
      throw error;
    }
    message('还未收到本次提交结果。请点「重试提交」，系统会按原登记编号确认。', true);
  }
});

// Typing and operating the page extend the idle timer, background tabs do not.
function touchSession() {
  if (!identity || busy || Date.now() - lastTouch < 20_000) return;
  lastTouch = Date.now();
  const key = identity.sessionId;
  void api<Identity>('touch', {}, key).then((next) => {
    if (identity?.sessionId === key) trackExpiry(next);
  }).catch((error: unknown) => {
    if (identity?.sessionId === key && error instanceof RequestError && error.status === 401) waitForMember(error.message, true);
  });
}
element('register').addEventListener('input', touchSession);
element('register').addEventListener('pointerdown', touchSession);

function hideBadge() {
  const canvas = element<HTMLCanvasElement>('badge-qr');
  canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
  element('issued-code').textContent = '';
  element('issued').hidden = true;
}
button('hide-badge').addEventListener('click', hideBadge);
element('member-select').addEventListener('change', hideBadge);
onSubmit('issue-form', async (event) => {
  hideBadge();
  const action = (event.submitter as HTMLButtonElement).value;
  const userId = element<HTMLSelectElement>('member-select').value;
  const { code } = await api<{ code: string }>('badge', { action, userId });
  if (!code) return message('已吊销个人码。');
  element('issued-code').textContent = code;
  element('issued').hidden = false;
  message('新个人码已发放。');
  const qr = await import('qrcode');
  await qr.toCanvas(element<HTMLCanvasElement>('badge-qr'), code, { width: 192 });
});

void run(async () => {
  await api('status');
  if (new URLSearchParams(location.search).has('setup')) {
    const { members } = await api<{ members: { id: string; name: string; username: string }[] }>('members');
    element<HTMLSelectElement>('member-select').replaceChildren(new Option('请选择成员', ''), ...members.map((member) => new Option(`${member.name} · ${member.username}`, member.id)));
    element('setup').hidden = false;
    return;
  }
  waitForMember();
  void api('members').then(() => { element('badge-settings').hidden = false; }).catch(() => undefined);
});
