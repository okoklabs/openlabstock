import { inventoryTargetFromQrText } from '../../packages/core/src/domain/inventory/qr.mjs';
import { reductionDifference } from '../../packages/core/src/domain/inventory/quantity.mjs';
import { warehouseInventoryScope, warehouseQueuedReceipt, warehouseStatusUnavailable, warehouseSyncAdvice, warehouseSyncParts, warehouseSyncSummary, type WarehouseSyncProgress } from './warehouse-sync-copy';
import { createQrFrameRetry, loadZxing } from './qr-reader';

type Direction = 'in' | 'out';
type Choice = { statusId: string; statusName: string; accessScope: 'shared' | 'user'; positionCode: string; quantity: number };
type BaseItem = { id: string; name: string; spec: string; unit: string };
type Item = BaseItem & ({ kind: 'material'; quantity: number } | { kind: 'unit'; choices: Choice[]; statuses: { id: string; name: string }[] });
type Line = { item: Item; quantity: number; choice: string };
type Identity = { sessionId: string; name: string; group: string; expiresInMs: number };
type Member = { id: string; name: string; username: string; cardBound: boolean };
type BadgeStatus = 'ready' | 'active' | 'legacy' | 'revoked';
type BadgeResult = { badgeStatus: BadgeStatus; code?: string };
type Credentials = { name: string; badgeStatus: BadgeStatus; cardBound: boolean };
type SyncStatus = WarehouseSyncProgress & { enabled: boolean; applied?: number; voided?: number; lastSyncAt?: string | null };
type SyncReview = SyncStatus & { warehouseId?: string; deviceId?: string; awaitingReview?: boolean; blocked?: {
  reason: string; operationId: string; attempt?: number; occurredAt: string; direction: string; itemCount: number;
  canReduce: boolean; canVoid: boolean; decimalReview?: boolean;
  lines: { name: string; quantity: number; unit: string; balance?: number }[];
} };

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const form = (id: string) => element<HTMLFormElement>(id);
const input = (id: string) => element<HTMLInputElement>(id);
const button = (id: string) => element<HTMLButtonElement>(id);
const badge = input('badge');
const scan = input('scan-text');
const confirm = button('confirm');
const cart = element('cart');
const results = element('search-results');
const memberSearch = input('member-search');
const memberMatches = element<HTMLDetailsElement>('member-matches');
const memberResults = element('member-results');
const memberSelection = element('member-selection');
const card = input('card');
const bindCard = button('bind-card');
const unbindCard = button('unbind-card');
const membersById = new Map<string, Member>();
let selectedMemberId = '';
let memberSelectionVersion = 0;
let badgeVisibilityVersion = 0;
let badgeStatus: BadgeStatus | undefined;
let ownCredentials = false;
const viewBadge = button('view-badge');
const replaceBadge = button('replace-badge');
const revokeBadge = button('revoke-badge');
const handoffTerminal = button('handoff-terminal');
const credentialDialog = element<HTMLDialogElement>('credential-dialog');
const notice = element('notice');
const rows = new Map<string, Line>();
const directionDialog = element<HTMLDialogElement>('direction-dialog');
let direction: Direction = 'out';
let requestedDirection: Direction | undefined;
let syncStatus: SyncStatus = { enabled: false };
let activeConflict: SyncReview['blocked'];
let syncReviewRequest = 0;
let reviewTimer: number;
let refreshRequest = 0;
let loadingOverview = false;
let loadingReview = false;
let identity: Identity | null = null;
let expiry: number | undefined;
let lastTouch = 0;
let busy = false;
let pending: object | null = null;
let cameraControls: { stop: () => void } | null = null;
let cameraStream: MediaStream | null = null;
let cameraGeneration = 0;
let cameraOpening = false;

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

function setCameraStatus(text: string, error = false) {
  const status = element('camera-status');
  status.textContent = text;
  status.toggleAttribute('data-error', error);
}

function updateCameraReview() {
  button('camera-review').hidden = element('camera-preview').hidden || !rows.size;
}

function stopCamera(feedback = '') {
  cameraGeneration += 1;
  cameraOpening = false;
  try { cameraControls?.stop(); } catch {}
  cameraControls = null;
  cameraStream?.getTracks().forEach((track) => track.stop());
  cameraStream = null;
  const video = element<HTMLVideoElement>('camera-video');
  video.pause();
  video.srcObject = null;
  element('camera-preview').hidden = true;
  updateCameraReview();
  element('camera-tools-panel').hidden = !feedback;
  button('camera-toggle').setAttribute('aria-expanded', String(Boolean(feedback)));
  element('camera-toggle-label').textContent = '用摄像头扫码';
  setCameraStatus(feedback, Boolean(feedback));
}

async function startCamera() {
  if (!identity || pending || busy || cameraOpening || cameraControls || document.hidden) return;
  const generation = ++cameraGeneration;
  const toggle = button('camera-toggle');
  const panel = element('camera-tools-panel');
  const preview = element('camera-preview');
  const video = element<HTMLVideoElement>('camera-video');
  panel.hidden = false;
  toggle.setAttribute('aria-expanded', 'true');
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    setCameraStatus('当前地址不能使用摄像头。请在登记机上打开本机工作台，或使用扫码枪、手工查找。', true);
    return;
  }
  clearResults();
  message();
  cameraOpening = true;
  element('camera-toggle-label').textContent = '取消打开摄像头';
  setCameraStatus('正在打开摄像头…');
  try {
    const { BrowserQRCodeReader } = await loadZxing();
    if (generation !== cameraGeneration) return;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' } } });
    if (generation !== cameraGeneration) { stream.getTracks().forEach((track) => track.stop()); return; }
    cameraStream = stream;
    for (const track of stream.getVideoTracks()) track.addEventListener('ended', () => {
      if (generation === cameraGeneration) stopCamera('摄像头已断开。可重新打开，或用扫码枪、手工查找继续。');
    });
    video.srcObject = stream;
    const reader = new BrowserQRCodeReader(undefined, { delayBetweenScanAttempts: 180, delayBetweenScanSuccess: 700 });
    const retryFrame = createQrFrameRetry(reader, video);
    let lastCode = '';
    setCameraStatus('将物品二维码对准取景框。');
    const controls = await reader.decodeFromVideoElement(video, (result) => {
      if (generation !== cameraGeneration || !identity || busy || pending || directionDialog.open) return;
      const code = (result?.getText() ?? retryFrame()).trim();
      const target = inventoryTargetFromQrText(code);
      const key = target ? `${target.type}:${target.id.toLowerCase()}` : code;
      if (!key || key === lastCode) return;
      lastCode = key;
      touchSession();
      void run(() => lookupItem(code, true), undefined, setCameraStatus);
    });
    if (generation !== cameraGeneration) { controls.stop(); return; }
    cameraControls = controls;
    preview.hidden = false;
    updateCameraReview();
    element('camera-toggle-label').textContent = '关闭摄像头';
  } catch (failure) {
    if (generation !== cameraGeneration) return;
    const name = (failure as { name?: string }).name;
    stopCamera(name === 'NotAllowedError'
      ? '没有摄像头权限。可在浏览器设置中允许，或用扫码枪、手工查找继续。'
      : name === 'NotFoundError' ? '未找到摄像头。可接上摄像头，或用扫码枪、手工查找继续。'
      : '无法打开摄像头。请检查设备是否被占用，或用扫码枪、手工查找继续。');
  } finally {
    if (generation === cameraGeneration) cameraOpening = false;
  }
}

button('camera-toggle').addEventListener('click', () => {
  if (cameraOpening || cameraControls) stopCamera();
  else void startCamera();
});
button('camera-review').addEventListener('click', () => {
  stopCamera();
  element('cart-title').focus();
});
document.addEventListener('visibilitychange', () => { if (document.hidden) stopCamera(); });
window.addEventListener('pagehide', () => stopCamera());

function clearResults() {
  results.replaceChildren();
  element('search-options').hidden = true;
}

function waitForMember(text = '', error = false) {
  const previous = identity;
  identity = null;
  window.clearTimeout(expiry);
  pending = null;
  stopCamera();
  rows.clear();
  clearResults();
  element('member-name').textContent = '';
  element('member-group').textContent = '';
  requestedDirection = undefined;
  if (directionDialog.open) directionDialog.close();
  for (const id of ['badge-form', 'login-form', 'scan-form', 'confirm-form']) form(id).reset();
  element<HTMLDetailsElement>('manual-login').open = false;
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

async function run(work: () => Promise<void>, trigger?: HTMLButtonElement, report = message) {
  if (busy) return;
  const restoreTrigger = trigger === document.activeElement;
  busy = true;
  if (trigger) trigger.disabled = true;
  handoffTerminal.disabled = true;
  try {
    await work();
  } catch (error) {
    const text = error instanceof RequestError ? error.message : '未收到本机服务响应，请检查启动窗口后重试。';
    if (error instanceof RequestError && error.status === 401 && identity) waitForMember(text, true);
    else report(text, true);
  } finally {
    busy = false;
    if (trigger) trigger.disabled = false;
    handoffTerminal.disabled = false;
    confirm.disabled = !rows.size;
    updateBadgeControls();
    if (restoreTrigger && trigger && !trigger.disabled && document.activeElement === document.body) trigger.focus();
  }
}

function updateControls() {
  const frozen = pending !== null;
  element('counterparty-label').textContent = direction === 'out' ? '去向' : '来源';
  input('counterparty').placeholder = direction === 'out' ? '房间号、领用人或项目' : '供应商或物品来源';
  confirm.textContent = frozen ? '重试提交' : `确认${direction === 'out' ? '出库' : '入库'}${rows.size ? ` · ${rows.size} 项` : ''}`;
  for (const control of document.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
    '[name="direction"], #scan-form input, #scan-form button, #camera-toggle, #counterparty, #note, #search-results button',
  )) control.disabled = frozen;
  confirm.disabled = !rows.size || busy;
  updateCameraReview();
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
    row.dataset.itemId = item.id;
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
    quantity.inputMode = 'decimal';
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

function addItem(item: Item, viaCamera = false) {
  if (pending) return;
  const report = viaCamera ? setCameraStatus : message;
  for (const line of cart.children) line.removeAttribute('data-highlighted');
  if (rows.has(item.id)) {
    const line = [...cart.querySelectorAll<HTMLElement>('[data-item-id]')].find((entry) => entry.dataset.itemId === item.id);
    line?.setAttribute('data-highlighted', '');
    if (!viaCamera) line?.scrollIntoView({ block: 'nearest' });
    report(`${item.name}已在清单里。需要更多时，请修改该行数量。`);
  } else if (rows.size >= 50) {
    report('一张清单最多 50 项，请先完成当前登记。', true);
  } else {
    rows.set(item.id, { item, quantity: 1, choice: '' });
    drawCart();
    report(`已添加 ${item.name}。`);
  }
  if (!viaCamera) {
    scan.value = '';
    focusScanner(scan);
  }
}

function showResults(items: Item[], source: HTMLInputElement) {
  clearResults();
  if (!items.length) {
    source.focus();
    return message('未找到可添加的物品，请换个名称或检查标签。', true);
  }
  for (const [index, item] of items.entries()) {
    const row = document.createElement('li');
    const add = document.createElement('button');
    add.type = 'button';
    add.textContent = `添加 ${[item.name, item.spec].filter(Boolean).join(' · ')}`;
    add.tabIndex = index === 0 ? 0 : -1;
    add.addEventListener('focus', () => {
      for (const option of results.querySelectorAll('button')) option.tabIndex = option === add ? 0 : -1;
    });
    add.addEventListener('click', () => {
      clearResults();
      addItem(item);
    });
    row.append(add);
    results.append(row);
  }
  element('search-options').hidden = false;
  results.querySelector('button')?.focus();
  message(`找到 ${items.length} 项，请选择物品。`);
}

results.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    clearResults();
    scan.focus();
    return;
  }
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
  const options = [...results.querySelectorAll('button:not(:disabled)')];
  if (!(event.target instanceof HTMLButtonElement)) return;
  const index = options.indexOf(event.target);
  if (index < 0) return;
  event.preventDefault();
  const next = index + (event.key === 'ArrowDown' ? 1 : -1);
  options[(next + options.length) % options.length].focus();
});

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

function onSubmit(id: string, action: (event: SubmitEvent) => Promise<void>, settled?: () => void) {
  form(id).addEventListener('submit', (event) => {
    event.preventDefault();
    void run(() => action(event), event.submitter instanceof HTMLButtonElement ? event.submitter : undefined).finally(settled);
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
async function lookupItem(value: string, viaCamera = false) {
  if (pending) return;
  if (!value) return;
  const report = viaCamera ? setCameraStatus : message;
  if (/^OLS1[A-F0-9]{32}$/i.test(value)) {
    report('这是个人码。请先点击「结束 / 换人」，再为下一位成员识别。', true);
    if (!viaCamera) scan.select();
    return;
  }
  const label = Boolean(inventoryTargetFromQrText(value));
  if (value.length > 2048 || (!label && (viaCamera || value.length > 120 || /^https?:\/\//i.test(value)))) {
    report('无法识别标签。请重新扫码，或输入物品名称查找。', true);
    if (!viaCamera) scan.select();
    return;
  }
  const member = identity;
  const generation = cameraGeneration;
  try {
    const { items } = await api<{ items: Item[] }>(`items?${label ? 'code' : 'q'}=${encodeURIComponent(value)}`);
    if (!member || identity?.sessionId !== member.sessionId || (viaCamera && generation !== cameraGeneration)) return;
    if (label && items.length === 1) { clearResults(); addItem(items[0], viaCamera); }
    else {
      stopCamera();
      showResults(items, scan);
    }
  } catch (error) {
    if (identity?.sessionId !== member?.sessionId || (viaCamera && generation !== cameraGeneration)) return;
    if (!viaCamera) scan.select();
    throw error;
  }
}
onSubmit('scan-form', async () => {
  stopCamera();
  await lookupItem(scan.value.trim());
});
scan.addEventListener('input', () => {
  stopCamera();
  clearResults();
});

button('end-session').addEventListener('click', () => {
  if (!busy) waitForMember(pending ? '上一次提交结果未知，请在工作台流水中核对。' : '已结束，下一位成员可以开始。');
});
function applyDirection(next: Direction) {
  direction = next;
  document.querySelector<HTMLInputElement>(`[name="direction"][value="${direction}"]`)!.checked = true;
  input('counterparty').value = '';
  rows.forEach((line) => { line.choice = ''; });
  drawCart();
}

function finishDirectionChange(accepted: boolean) {
  const next = requestedDirection;
  requestedDirection = undefined;
  if (!next || !identity) return;
  if (accepted) applyDirection(next);
  document.querySelector<HTMLInputElement>('[name="direction"]:checked')?.focus();
}

directionDialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  directionDialog.close();
  finishDirectionChange(false);
});
directionDialog.addEventListener('close', () => {
  if (!directionDialog.open) finishDirectionChange(directionDialog.returnValue === 'accept');
});
for (const radio of document.querySelectorAll<HTMLInputElement>('[name="direction"]')) {
  radio.addEventListener('change', () => {
    const next = radio.value as Direction;
    if (cameraOpening || cameraControls) stopCamera();
    if (!rows.size && !input('counterparty').value) return applyDirection(next);
    document.querySelector<HTMLInputElement>(`[name="direction"][value="${direction}"]`)!.checked = true;
    requestedDirection = next;
    directionDialog.returnValue = '';
    directionDialog.showModal();
  });
}

element('register').addEventListener('keydown', (event) => {
  if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.key !== 'F2' || pending) return;
  event.preventDefault();
  document.querySelector<HTMLInputElement>('[name="direction"]:checked')?.focus();
});

// Readers send an ordinary Enter. Final confirmation uses the button's Space/click activation.
form('confirm-form').addEventListener('focusin', () => { if (cameraOpening || cameraControls) stopCamera(); });
form('confirm-form').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.isComposing) return;
  if (event.target === confirm) event.preventDefault();
  if (event.target instanceof HTMLInputElement) {
    event.preventDefault();
    const fields = [...form('confirm-form').querySelectorAll<HTMLElement>('select:not(:disabled), input:not(:disabled), #confirm:not(:disabled)')];
    fields[fields.indexOf(event.target) + 1]?.focus();
  }
});

onSubmit('confirm-form', async (event) => {
  if (event.submitter !== confirm) return;
  stopCamera();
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
    const receipt = await api<{ count: number; syncQueued?: boolean }>('register', pending);
    const subject = `${receipt.count} 项${direction === 'out' ? '出库' : '入库'}登记`;
    waitForMember(receipt.syncQueued ? `${subject}${warehouseQueuedReceipt}` : `${subject}已保存在这台电脑。`);
    if (receipt.syncQueued) void refreshSync();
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
element('register').addEventListener('keydown', touchSession);

function hideBadge() {
  badgeVisibilityVersion += 1;
  const canvas = element<HTMLCanvasElement>('badge-qr');
  canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
  element('issued').hidden = true;
  viewBadge.setAttribute('aria-expanded', 'false');
  element('view-badge-label').textContent = '查看个人码';
}
window.addEventListener('pagehide', (event) => {
  hideBadge();
  if (event.persisted && !element('setup').hidden) element('setup').hidden = true;
  if (event.persisted) element('sync-review').hidden = true;
});
window.addEventListener('pageshow', (event) => {
  const query = new URLSearchParams(location.search);
  if (event.persisted && (query.has('mine') || query.has('setup') || query.has('sync'))) location.reload();
});
document.addEventListener('visibilitychange', () => { if (document.hidden) hideBadge(); });

button('save-badge').addEventListener('click', () => {
  if (busy || document.hidden || element('issued').hidden) return;
  const canvas = element<HTMLCanvasElement>('badge-qr');
  try {
    const link = document.createElement('a');
    link.download = 'OpenLabStock-个人码.png';
    link.href = canvas.toDataURL('image/png');
    document.body.append(link);
    link.click();
    link.remove();
  } catch {
    message('无法保存个人码图片，请重试或在自己的设备上截图。', true);
  }
});

async function exitWorkbench() {
  try {
    const response = await fetch('/api/logout', {
      method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(12_000),
    });
    const result = response.ok ? await response.json() : null;
    if (result?.ok !== true || result.revocationComplete === false) throw new Error('Logout was not confirmed');
  } catch {
    throw new RequestError('未能确认工作台已退出。请重试，成功前不要把电脑交给下一位。', 503);
  }
}

handoffTerminal.addEventListener('click', () => {
  void run(async () => {
    hideBadge();
    card.value = '';
    message();
    const label = element('handoff-terminal-label');
    label.textContent = '正在退出…';
    try {
      await exitWorkbench();
    } finally {
      label.textContent = '退出并进入登记待机';
    }
    location.replace('/warehouse/');
  }, handoffTerminal);
});

function updateBadgeControls() {
  const label = {
    ready: '首次查看时自动生成，无需管理员发码。',
    active: '个人码可用。再次查看不会改变二维码。',
    legacy: ownCredentials ? '已保存的旧码仍可使用。如需查看新码，请联系管理员更换。' : '旧码仍可使用，但无法在本机重新显示。需要新码时再更换。',
    revoked: ownCredentials ? '个人码已停用。请联系管理员重新启用，或用账号密码登记。' : '个人码已停用。重新启用会生成一个新码。',
  };
  element('badge-status').textContent = badgeStatus ? label[badgeStatus] : '正在读取个人码状态…';
  viewBadge.hidden = badgeStatus === 'legacy' || badgeStatus === 'revoked';
  viewBadge.disabled = !badgeStatus || busy;
  replaceBadge.hidden = ownCredentials || !badgeStatus || badgeStatus === 'ready';
  replaceBadge.disabled = busy;
  replaceBadge.textContent = badgeStatus === 'revoked' ? '重新启用个人码' : '更换个人码';
  revokeBadge.hidden = ownCredentials || (badgeStatus !== 'active' && badgeStatus !== 'legacy');
  revokeBadge.disabled = busy;
}

function confirmWarehouseAction(title: string, description: string, label: string) {
  element('credential-dialog-title').textContent = title;
  element('credential-dialog-description').textContent = description;
  button('confirm-credential').textContent = label;
  credentialDialog.returnValue = 'cancel';
  return new Promise<boolean>((resolve) => {
    credentialDialog.addEventListener('close', () => resolve(credentialDialog.returnValue === 'accept'), { once: true });
    credentialDialog.showModal();
  });
}

function updateCardControls() {
  const member = membersById.get(selectedMemberId);
  element('card-status').textContent = !member ? '先选择成员。' : member.cardBound ? '已绑定一张卡。保存新卡会替换原绑定。' : '尚未绑定卡片。';
  card.disabled = !member;
  bindCard.disabled = !member || !card.value.trim();
  unbindCard.disabled = !member?.cardBound;
}
function selectMember(member?: Member) {
  selectedMemberId = member?.id ?? '';
  memberSelectionVersion += 1;
  const selection = memberSelectionVersion;
  hideBadge();
  badgeStatus = undefined;
  updateBadgeControls();
  card.value = '';
  message();
  memberSelection.hidden = !member;
  element('member-credentials').hidden = !member;
  element('selected-member-name').textContent = member?.name ?? '';
  element('selected-member-account').textContent = member ? '账号：' + member.username : '';
  updateCardControls();
  if (member) void api<Credentials>('credentials?userId=' + encodeURIComponent(member.id)).then((credentials) => {
    if (selection !== memberSelectionVersion) return;
    badgeStatus = credentials.badgeStatus;
    member.cardBound = credentials.cardBound;
    updateBadgeControls();
    updateCardControls();
  }).catch((error: unknown) => {
    if (selection === memberSelectionVersion) {
      element('badge-status').textContent = error instanceof RequestError ? error.message : '无法读取个人码状态，请重新选择成员。';
    }
  });
}

const memberNameOrder = new Intl.Collator('zh-CN-u-co-pinyin', { sensitivity: 'base', numeric: true });
const memberSearchKey = (text: string) => text.normalize('NFKC').trim().toLowerCase();

function renderMemberMatches(open = false) {
  const terms = memberSearchKey(memberSearch.value).split(/\s+/u).filter(Boolean);
  const matches = [...membersById.values()].filter((member) => {
    const text = memberSearchKey(member.name + ' ' + member.username);
    return terms.every((term) => text.includes(term));
  });
  memberMatches.hidden = !matches.length;
  memberMatches.open = Boolean(matches.length && open);
  element('member-count').textContent = terms.length ? matches.length + ' 位匹配成员' : '浏览 ' + matches.length + ' 位成员';
  const empty = element('member-empty');
  empty.hidden = Boolean(matches.length);
  empty.textContent = matches.length ? '' : membersById.size ? '没有匹配的成员。试试其他姓名或账号。' : '本机暂无可选成员。';
  const items = document.createDocumentFragment();
  for (const member of matches) {
    const li = document.createElement('li');
    const choice = document.createElement('button');
    choice.type = 'button';
    if (member.id === selectedMemberId) choice.setAttribute('aria-current', 'true');
    const name = document.createElement('strong');
    name.textContent = member.name;
    const account = document.createElement('small');
    account.textContent = member.username;
    choice.append(name, account);
    choice.addEventListener('click', () => {
      selectMember(member);
      renderMemberMatches();
      memberSelection.focus();
    });
    li.append(choice);
    items.append(li);
  }
  memberResults.replaceChildren(items);
}

memberSearch.addEventListener('input', () => {
  selectMember();
  renderMemberMatches(Boolean(memberSearchKey(memberSearch.value)));
});
memberSearch.addEventListener('keydown', (event) => {
  if (event.isComposing || memberMatches.hidden || !['Enter', 'ArrowDown'].includes(event.key)) return;
  event.preventDefault();
  memberMatches.open = true;
  memberResults.querySelector('button')?.focus();
});
memberResults.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    memberMatches.open = false;
    memberSearch.focus();
    return;
  }
  if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
  const choices = [...memberResults.querySelectorAll('button')];
  const index = choices.indexOf(document.activeElement as HTMLButtonElement);
  if (index === -1) return;
  event.preventDefault();
  choices[index + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
});
card.addEventListener('input', updateCardControls);
card.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.isComposing) return;
  event.preventDefault();
  card.select();
});
onSubmit('card-form', async (event) => {
  const action = (event.submitter as HTMLButtonElement).value;
  const member = membersById.get(selectedMemberId);
  if (!member) return;
  const selection = memberSelectionVersion;
  if (action === 'unbind' && !await confirmWarehouseAction('解绑卡片？', `${member.name} 将无法再用这张卡登记，个人码和账号密码不受影响。`, '确认解绑')) return;
  if (action === 'bind' && member.cardBound && !await confirmWarehouseAction('更换绑定的卡片？', `${member.name} 此前绑定的卡将不能再在这台电脑登记。`, '确认更换')) return;
  const { cardBound } = await api<{ cardBound: boolean }>('card', { action, userId: member.id, card: card.value });
  member.cardBound = cardBound;
  if (selection === memberSelectionVersion) {
    card.value = '';
    memberSelection.focus();
  }
  message(cardBound ? `已为 ${member.name} 绑定卡片。` : `已解除 ${member.name} 的卡片绑定。`);
}, updateCardControls);
onSubmit('personal-code-form', async (event) => {
  const member = membersById.get(selectedMemberId);
  if ((!ownCredentials && !member) || !badgeStatus) return;
  const action = (event.submitter as HTMLButtonElement | null)?.value ?? 'view';
  if (ownCredentials && action !== 'view') return;
  const selection = memberSelectionVersion;
  const hiding = action === 'view' && !element('issued').hidden;
  hideBadge();
  if (hiding) return;
  const visible = badgeVisibilityVersion;
  if (action !== 'view') {
    const title = action === 'revoke' ? '停用个人码' : badgeStatus === 'revoked' ? '重新启用个人码' : '更换个人码';
    const description = action === 'revoke' ? `${member?.name} 的旧码将立即失效。仍可使用已绑定的卡或账号密码登记。`
      : `将为 ${member?.name} 生成新码。此前保存的二维码不能再用。`;
    if (!await confirmWarehouseAction(title + '？', description, title)) return;
  }
  const result = await api<BadgeResult>('badge', { action, ...(member ? { userId: member.id } : {}) });
  if (selection !== memberSelectionVersion) return;
  badgeStatus = result.badgeStatus;
  if (!result.code || visible !== badgeVisibilityVersion) return;
  const qr = await import('qrcode');
  const drawing = await qr.toCanvas(document.createElement('canvas'), result.code, { scale: 12 });
  if (selection !== memberSelectionVersion || visible !== badgeVisibilityVersion || document.hidden) return;
  const canvas = element<HTMLCanvasElement>('badge-qr');
  canvas.width = drawing.width;
  canvas.height = drawing.height;
  canvas.getContext('2d')?.drawImage(drawing, 0, 0);
  element('issued').hidden = false;
  viewBadge.setAttribute('aria-expanded', 'true');
  element('view-badge-label').textContent = '隐藏个人码';
});

function displaySync(status: SyncStatus) {
  syncStatus = status;
  const indicator = element('sync-indicator');
  indicator.hidden = false;
  indicator.toggleAttribute('data-attention', Boolean(status.conflict || (status.connection && !['online', 'checking'].includes(status.connection))));
  const text = status.enabled ? warehouseSyncSummary(status) : '仅保存在这台电脑';
  if (indicator.textContent !== text) indicator.textContent = text;
  const scope = element('inventory-sync-scope');
  scope.hidden = !status.enabled || status.inventoryUnitSync !== false;
  scope.textContent = scope.hidden ? '' : warehouseInventoryScope(false);
}

async function refreshSync() {
  const request = ++refreshRequest;
  loadingOverview = true;
  try {
    const status = await api<{ sync: SyncStatus }>('status');
    if (request === refreshRequest) displaySync(status.sync);
  } catch {
    if (request !== refreshRequest) return;
    const indicator = element('sync-indicator');
    indicator.toggleAttribute('data-attention', true);
    if (indicator.textContent !== warehouseStatusUnavailable) indicator.textContent = warehouseStatusUnavailable;
  } finally {
    if (request === refreshRequest) loadingOverview = false;
  }
}

function displaySyncReview(review: SyncReview) {
  const summary = element('sync-review-summary');
  const counts = [...warehouseSyncParts(review, true), `已同步到服务器 ${review.applied ?? 0} 笔`];
  if (review.voided) counts.push(`已作废 ${review.voided} 笔`);
  const parts = review.enabled ? counts : ['登记仅保存在这台电脑，未配置服务器同步。'];
  if (summary.textContent !== parts.join(' ')) {
    summary.replaceChildren(...parts.flatMap((text, index) => {
      const span = document.createElement('span');
      span.textContent = text;
      return index ? [' ', span] : [span];
    }));
  }
  summary.toggleAttribute('data-paused', review.enabled && review.connection === 'unauthorized');
  summary.removeAttribute('data-attention');
  const advice = element('sync-review-advice');
  advice.hidden = !review.enabled || !review.connection || ['online', 'checking'].includes(review.connection);
  advice.textContent = advice.hidden ? '' : warehouseSyncAdvice(review, true);
  const lastSuccess = element('sync-last-success');
  lastSuccess.hidden = !review.enabled;
  lastSuccess.textContent = !review.enabled ? '' : `上次成功收发数据：${review.lastSyncAt ? new Date(review.lastSyncAt).toLocaleString('zh-CN') : '暂无'}`;
  if (review.awaitingReview) lastSuccess.textContent += ' · 核对结果正等待服务器确认，仍可登记其他耗材。';
  element('sync-device-details').hidden = !review.enabled;
  element('sync-device-identifiers').textContent = review.enabled
    ? `仓库：${review.warehouseId} · 登记机：${review.deviceId}` : '';
  const conflict = element('sync-conflict');
  const changed = activeConflict?.operationId !== review.blocked?.operationId || activeConflict?.attempt !== review.blocked?.attempt;
  activeConflict = review.blocked;
  conflict.hidden = !review.blocked;
  if (changed) form('sync-retry-form').reset();
  if (!review.blocked) {
    element('sync-conflict-details').replaceChildren();
    element('sync-conflict-reason').textContent = '';
    updateReviewAction();
    return;
  }
  const decimalReview = review.blocked.decimalReview === true;
  const amount = input('sync-review-quantity');
  amount.min = decimalReview ? '0' : '0.001';
  amount.step = decimalReview ? 'any' : '0.001';
  const canReduce = review.blocked.canReduce && review.blocked.lines[0]?.quantity > (decimalReview ? Number.MIN_VALUE : 0.001);
  reviewAction.options[1].hidden = reviewAction.options[1].disabled = !canReduce;
  reviewAction.options[2].hidden = reviewAction.options[2].disabled = !review.blocked.canVoid;
  if (reviewAction.selectedOptions[0]?.disabled) reviewAction.value = 'retry';
  updateReviewAction();
  const { reason, operationId, occurredAt, direction: operationDirection, itemCount, lines } = review.blocked;
  element('sync-conflict-reason').textContent = `服务器未接收的原因：${reason}`;
  const details = element('sync-conflict-details');
  details.replaceChildren();
  const entries = [
    ['登记编号', operationId], ['登记时间', new Date(occurredAt).toLocaleString('zh-CN')],
    ['登记内容', `${({ in: '入库', out: '出库', consume: '使用' } as Record<string, string>)[operationDirection] ?? '库存操作'} · ${itemCount} 项`],
    ...lines.map(({ name, quantity, unit, balance }) => [name,
      `原登记：${quantity}${unit ? ` ${unit}` : ''}${balance === undefined ? '' : ` · 同步失败时服务器库存：${balance}${unit ? ` ${unit}` : ''}`}`]),
  ];
  for (const [index, [label, value]] of entries.entries()) {
    const term = document.createElement('dt');
    if (index >= entries.length - lines.length) term.className = 'review-material';
    term.textContent = label;
    const detail = document.createElement('dd');
    detail.textContent = value;
    details.append(term, detail);
  }
}

const reviewAction = element<HTMLSelectElement>('sync-review-action');
const reviewActions = {
  retry: ['重试原单', '先核对实物并处理上方原因，再按原数量提交。服务器会重新检查这笔登记。'],
  reduce: ['提交调减', '填写实际出入库数量。服务器确认后，本机会保留原单，并按差额更正本机库存。'],
  void: ['提交作废', '仅在实物没有出入库时作废。服务器确认后，本机会撤回这笔登记对本机库存的变动，原单仍可查。'],
} as const;
function updateReviewAction() {
  const action = reviewAction.value as keyof typeof reviewActions;
  const quantity = input('sync-review-quantity');
  const reducing = action === 'reduce';
  element('sync-quantity-field').hidden = !reducing;
  quantity.disabled = !reducing;
  quantity.required = reducing;
  quantity.setCustomValidity('');
  const effect = element('sync-effect');
  const line = activeConflict?.lines[0];
  let text = '';
  if (line && activeConflict && action !== 'retry') {
    const actual = reducing ? quantity.valueAsNumber : 0;
    const difference = reducing ? reductionDifference(line.quantity, actual) : line.quantity;
    const outgoing = activeConflict.direction === 'out';
    const amount = (value: number) => String(value) + (line.unit ? ' ' + line.unit : '');
    if (activeConflict.itemCount > 1) {
      text = `服务器确认后，本机将撤回全部 ${activeConflict.itemCount} 项登记，保留原单。`;
    } else if (reducing && (difference === null || quantity.validity.stepMismatch)) {
      text = `实际数量须大于 0、小于 ${amount(line.quantity)}。`;
      if (quantity.validity.stepMismatch) text += '此服务器最多支持 3 位小数。';
      else if (actual > 0 && actual < line.quantity) text += '差额无法精确记录，请检查小数位数。';
      if (quantity.value) quantity.setCustomValidity(text);
    } else if (difference !== null) {
      const change = reducing ? `改为 ${amount(actual)}` : '整笔作废';
      text = `${outgoing ? '出库' : '入库'} ${amount(line.quantity)}，${change}。服务器确认后，本机库存${outgoing ? '加回' : '扣减'} ${amount(difference)}。`;
    }
  }
  effect.hidden = !text;
  effect.toggleAttribute('data-invalid', Boolean(quantity.validationMessage && quantity.value));
  if (effect.textContent !== text) effect.textContent = text;
  button('sync-review-submit').textContent = reviewActions[action][0];
  element('sync-retry-help').textContent = reviewActions[action][1];
}
reviewAction.addEventListener('change', updateReviewAction);
input('sync-review-quantity').addEventListener('input', updateReviewAction);

function reviewUnavailable(error: unknown) {
  const denied = error instanceof RequestError && [401, 403].includes(error.status);
  if (denied) {
    window.clearTimeout(reviewTimer);
    displaySyncReview({ enabled: false });
    element('credential-dialog-description').textContent = '';
    message();
  }
  // Keep the draft only for a transient outage, and only restore it for the same operation and attempt.
  for (const id of ['sync-last-success', 'sync-review-advice', 'sync-conflict', 'sync-device-details']) {
    element(id).hidden = true;
  }
  const summary = element('sync-review-summary');
  const text = denied ? '请返回工作台，用管理员账号登录后再查看同步详情。' : warehouseStatusUnavailable;
  if (summary.textContent !== text) summary.textContent = text;
  summary.toggleAttribute('data-attention', true);
}

async function refreshSyncReview() {
  if (loadingReview) return;
  loadingReview = true;
  const request = ++syncReviewRequest;
  try {
    const review = await api<SyncReview>('sync-status');
    if (request === syncReviewRequest) displaySyncReview(review);
  } catch (error) {
    if (request === syncReviewRequest) reviewUnavailable(error);
  } finally {
    loadingReview = false;
  }
}

onSubmit('sync-retry-form', async () => {
  if (!activeConflict || element('sync-conflict').hidden) return;
  const { operationId, attempt = 0 } = activeConflict;
  ++syncReviewRequest;
  const action = reviewAction.value;
  const note = input('sync-retry-note').value.trim();
  if (!note) {
    input('sync-retry-note').focus();
    return message('请填写核对说明。', true);
  }
  const correction = action === 'reduce' ? { quantity: input('sync-review-quantity').valueAsNumber } : {};
  if (action !== 'retry') {
    const label = action === 'reduce' ? '确认调减' : '确认作废';
    const subject = activeConflict.itemCount === 1 ? activeConflict.lines[0].name : '整笔登记';
    if (!await confirmWarehouseAction(label + '？', subject + '：' + element('sync-effect').textContent, label)) return;
  }
  let review: SyncReview;
  try {
    review = await api<SyncReview>('sync-retry', { operationId, attempt, action, note, ...correction });
  } catch (error) {
    if (error instanceof RequestError && [401, 403].includes(error.status)) return reviewUnavailable(error);
    if (!(error instanceof RequestError) || error.status >= 500) {
      reviewUnavailable(error);
      return message('未收到本机确认，请先核对同步状态，不要重复提交。', true);
    }
    throw error;
  }
  form('sync-retry-form').reset();
  displaySyncReview(review);
  message(action === 'retry' ? '原单已重新排队，等待服务器校验。' : '核对结果已保存在这台电脑，等待服务器确认。');
});

// Retry only the initial read, never handoff, sign-in or a stock action.
async function initialStatus() {
  let delay = 1500;
  for (;;) {
    try {
      const result = await api<{ sync: SyncStatus }>('status');
      message();
      return result;
    } catch (error) {
      if (error instanceof RequestError && error.status < 500 && error.status !== 429) throw error;
      message('暂时连不上本机登记服务，正在自动重试。请确认 OpenLabStock 已启动。', true);
      await new Promise(resolve => window.setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 15000);
    }
  }
}

void run(async () => {
  if (new URLSearchParams(location.search).has('handoff')) {
    message('正在退出工作台，请稍候…');
    await exitWorkbench();
    history.replaceState(null, '', '/warehouse/');
  }
  const query = new URLSearchParams(location.search);
  if (query.has('sync') && !query.has('mine')) {
    element('sync-review').hidden = false;
    reviewTimer = window.setInterval(() => { if (!document.hidden && !busy) void refreshSyncReview(); }, 5_000);
    await refreshSyncReview();
    return;
  }
  const status = await initialStatus();
  displaySync(status.sync);
  if (status.sync.enabled) {
    element('manual-login').querySelector('summary')!.textContent = '使用本机账号密码';
    element('local-login-help').hidden = false;
    form('login-form').querySelector('input[name="password"]')!.setAttribute('aria-describedby', 'local-login-help');
  }
  if (query.has('mine')) {
    ownCredentials = true;
    element('warehouse-intro').hidden = true;
    const credentials = await api<Credentials>('credentials');
    badgeStatus = credentials.badgeStatus;
    element('setup-title').textContent = '我的仓库个人码';
    element('badge-heading').textContent = credentials.name;
    element('member-picker').hidden = true;
    element('card-section').hidden = true;
    element('setup').hidden = false;
    element('member-credentials').hidden = false;
    return;
  }
  if (query.has('setup')) {
    element('warehouse-intro').hidden = true;
    const { members } = await api<{ members: Member[] }>('members');
    members.sort((a, b) => memberNameOrder.compare(a.name, b.name) || memberNameOrder.compare(a.username, b.username));
    for (const member of members) membersById.set(member.id, member);
    element('member-source').textContent = status.sync.enabled
      ? '这里使用本机的成员名单。找不到服务器上的成员时，请先核对同步和账号状态。'
      : '需添加或启用账号？';
    renderMemberMatches();
    element('setup').hidden = false;
    const preselected = membersById.get(query.get('member') ?? '');
    if (preselected) {
      selectMember(preselected);
      memberSelection.focus();
    }
    return;
  }
  waitForMember();
  if (syncStatus.enabled) window.setInterval(() => { if (!document.hidden && !loadingOverview) void refreshSync(); }, 5_000);
  void api('members').then(() => {
    element('badge-settings').hidden = false;
    element('sync-review-link').hidden = !syncStatus.enabled;
  }).catch(() => undefined);
});
