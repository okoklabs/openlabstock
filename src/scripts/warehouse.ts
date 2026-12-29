import { inventoryTargetFromQrText, materialIdPattern } from '../../packages/core/src/domain/inventory/qr.mjs';
import { addQuantity, reductionDifference } from '../../packages/core/src/domain/inventory/quantity.mjs';
import { memberLoginAdvice, warehouseInventoryScope, warehouseQueuedReceipt, warehouseStatusUnavailable, warehouseSyncAdvice, warehouseSyncParts, warehouseSyncSummary, type WarehouseSyncProgress } from './warehouse-sync-copy';
import { cameraPreview, createQrFrameRetry, loadZxing } from './qr-reader';
import { installWarehouseReader } from './warehouse-reader';
import { announceLogout, onOtherTabLogout } from './workbench-session';

type Direction = 'in' | 'out';
type Choice = { statusId: string; statusName: string; accessScope: 'shared' | 'user'; positionCode: string; quantity: number };
type BaseItem = { storageLocation?: string; materialNote?: string; id: string; name: string; spec: string; unit: string };
type Item = BaseItem & ({ kind: 'material'; quantity: number } | { kind: 'unit'; choices: Choice[]; statuses: { id: string; name: string }[] });
type Line = { item: Item; quantity: number; choice: string; counterparty?: string };
type Identity = { sessionId: string; receiptScope: string; name: string; group: string; expiresInMs: number; canExtend: boolean };
type Member = { id: string; name: string; username: string; groupName?: string; cardBound: boolean };
type BadgeStatus = 'ready' | 'active' | 'legacy' | 'revoked';
type TerminalStatus = { sync: SyncStatus; labCodes?: boolean; workbench: 'admin' | 'signed-in' | null };
type BadgeResult = { badgeStatus: BadgeStatus; code?: string; revision?: string };
type Credentials = { name: string; badgeStatus: BadgeStatus; cardBound: boolean; revision?: string };
type SyncStatus = WarehouseSyncProgress & { enabled: boolean; mixedBatchSync?: boolean; applied?: number; voided?: number; lastSyncAt?: string | null };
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
const labBadge = new URLSearchParams(location.search).get('mine') === 'lab';
let badgeRevision: string | undefined;
const viewBadge = button('view-badge');
const replaceBadge = button('replace-badge');
const revokeBadge = button('revoke-badge');
const handoffTerminal = button('handoff-terminal');
const workbenchExit = button('exit-workbench');
const credentialDialog = element<HTMLDialogElement>('credential-dialog');
const replacementDialog = element<HTMLDialogElement>('replacement-dialog');
const notice = element('notice');
const rows = new Map<string, Line>();
const directionDialog = element<HTMLDialogElement>('direction-dialog');
const partyDialog = element<HTMLDialogElement>('party-dialog');
const deviceDialog = element<HTMLDialogElement>('device-dialog');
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
let warningTimer: number | undefined;
let lastTouch = 0;
let busy = false;
type Batch = { requestId: string; type: Direction; counterparty: string | null; note: string; lines: object[] };
let pending: Batch | null = null;
const video = element<HTMLVideoElement>('camera-video');
const previewControls = cameraPreview(video, button('camera-mirror'), () => true);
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
  const response = await fetch(path === 'member-badge' ? '/api/member-badge' : `/api/warehouse/${path}`, {
    method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store', signal: AbortSignal.timeout(12_000), keepalive: path === 'end',
  });
  const payload = await response.json();
  if (!response.ok) throw new RequestError(payload.error ?? '登记服务暂时不可用。', response.status);
  return payload as T;
}

// Keep only lookup references in this tab. Never reconstruct or resubmit a cart.
const markerPrefix = 'ols.receipt.';
const recovered = element('recovered-receipts');
const receiptStates = {
  local: '仅保存在本机', pending: '本机已保存，等待同步', applied: '已同步',
  conflict: '本机已保存，等待管理员核对', voided: '已作废', reduced: '已调减并同步',
  unknown: '本机已保存，同步状态请到工作台核对',
};
type ReceiptSummary = { count: number; direction: Direction | null; occurredAt: string | null; state: keyof typeof receiptStates };

function markSubmission(key: string, keep: boolean) {
  try {
    if (keep) sessionStorage.setItem(key, String(Date.now()));
    else sessionStorage.removeItem(key);
  } catch { /* Private or full storage must not prevent manual registration. */ }
}

async function recoverReceipts(member: Identity) {
  const prefix = markerPrefix + member.receiptScope + '.';
  const markers: { key: string; age: number }[] = [];
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (!key.startsWith(markerPrefix)) continue;
      const age = Date.now() - Number(sessionStorage.getItem(key));
      if (!Number.isFinite(age) || age < 0 || age > 86_400_000) markSubmission(key, false);
      else if (key.startsWith(prefix) && materialIdPattern.test(key.slice(prefix.length))) markers.push({ key, age });
    }
  } catch { return; }
  if (!markers.length) return;
  markers.sort((a, b) => a.age - b.age);
  recovered.textContent = '正在核对上次登记，请勿重复提交。';
  recovered.scrollIntoView({ block: 'nearest' });
  const messages = await Promise.all(markers.slice(0, 5).map(async ({ key }) => {
    const requestId = key.slice(prefix.length);
    try {
      const receipt = await api<ReceiptSummary>('receipt?requestId=' + encodeURIComponent(requestId), undefined, member.sessionId);
      const time = receipt.occurredAt ? new Date(receipt.occurredAt).toLocaleString('zh-CN', { hour12: false }) : '上次';
      const action = receipt.direction === 'in' ? '入库' : receipt.direction === 'out' ? '出库' : '登记';
      return { key, text: `${time} · ${receipt.count} 项${action}，${receiptStates[receipt.state]}。` };
    } catch {
      return { key, unresolved: true, text: '暂未查到上次登记结果。请到工作台核对流水，避免重复登记。' };
    }
  }));
  if (identity?.sessionId !== member.sessionId) return;
  recovered.replaceChildren();
  for (const { key, text, unresolved } of messages) {
    const line = document.createElement('p');
    line.textContent = text;
    recovered.append(line);
    if (!unresolved) markSubmission(key, false);
  }
  if (messages.some(item => item.unresolved)) {
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.textContent = '已核对流水，清除此提示';
    dismiss.addEventListener('click', () => {
      for (const item of messages) markSubmission(item.key, false);
      recovered.replaceChildren();
      focusScanner(scan);
    });
    recovered.append(dismiss);
  }
}

let receiptTimer: number | undefined;
function message(text = '', error = false) {
  window.clearTimeout(receiptTimer);
  element('receipt').hidden = true;
  notice.textContent = text;
  notice.toggleAttribute('data-error', error);
}

function showReceipt(title: string) {
  element('receipt-title').textContent = title;
  element('receipt').hidden = false;
  receiptTimer = window.setTimeout(() => message(), 5000);
}

button('dismiss-receipt').addEventListener('click', () => {
  message();
  badge.focus();
});
badge.addEventListener('input', () => {
  if (!element('receipt').hidden) message();
  if (cameraOpening || cameraControls) stopCamera();
});

function focusScanner(field: HTMLInputElement) {
  if (window.matchMedia('(pointer: fine)').matches) field.focus();
}

const clearItemKeys = installWarehouseReader(element('register'), queueLabel, () => {
  message('未添加物品。换人请先结束登记；手动填写后可按 Tab 切换。', true);
});

document.addEventListener('keydown', (event) => {
  if (identity || document.hidden || busy || pending || event.defaultPrevented || event.isComposing ||
      event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
  const target = event.target;
  if (!(target instanceof HTMLElement) || target.isContentEditable ||
      target.closest('input, textarea, select, dialog, [role="textbox"]') ||
      document.querySelector('dialog[open]')) return;
  if (!/^[a-z0-9]$/i.test(event.key)) return;
  const binding = !element('setup').hidden && !ownCredentials && !element('card-section').hidden
    && !element('member-credentials').hidden && membersById.has(selectedMemberId) && !card.disabled;
  const field = binding ? card : !element('identify').hidden ? badge : null;
  if (!field) return;
  event.preventDefault();
  field.focus({ preventScroll: !binding });
  field.value = event.key;
  field.dispatchEvent(new Event('input', { bubbles: true }));
});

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
  previewControls.stop();
  video.pause();
  video.srcObject = null;
  element('camera-preview').hidden = true;
  updateCameraReview();
  element('camera-tools-panel').hidden = !feedback;
  for (const id of ['camera-toggle', 'badge-camera', 'test-camera']) {
    button(id).setAttribute('aria-expanded', String(Boolean(feedback) && !button(id).closest('[hidden]')));
  }
  element('badge-camera-label').textContent = '用摄像头扫个人码';
  element('camera-toggle-label').textContent = '用摄像头扫码';
  element('test-camera-label').textContent = '测试摄像头';
  setCameraStatus(feedback, Boolean(feedback));
}

// Camera orientation can change while the stream is playing on a tablet.

async function startCamera() {
  if (pending || busy || cameraOpening || cameraControls || document.hidden) return;
  const testing = deviceDialog.open;
  const readingBadge = !testing && !identity;
  const fallback = testing ? '请检查摄像头和浏览器权限后重试。'
    : readingBadge ? '可用扫码枪、刷卡或输入账号密码。' : '可用扫码枪或输入物品名称查找。';
  if (readingBadge && element('identify').hidden) return;
  if (readingBadge) {
    element<HTMLDetailsElement>('manual-login').open = false;
    form('login-form').reset();
    badge.value = '';
  }
  const generation = ++cameraGeneration;
  const toggle = button(testing ? 'test-camera' : readingBadge ? 'badge-camera' : 'camera-toggle');
  const toggleLabel = element(testing ? 'test-camera-label' : readingBadge ? 'badge-camera-label' : 'camera-toggle-label');
  const panel = element('camera-tools-panel');
  const preview = element('camera-preview');
  element(testing ? 'test-camera-slot' : readingBadge ? 'badge-camera-slot' : 'item-camera-slot').append(panel);
  panel.hidden = false;
  toggle.setAttribute('aria-expanded', 'true');
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    setCameraStatus('当前地址不能使用摄像头。' + fallback, true);
    return;
  }
  clearResults();
  message();
  cameraOpening = true;
  toggleLabel.textContent = '取消打开摄像头';
  setCameraStatus('正在打开摄像头…');
  try {
    const { BrowserQRCodeReader } = await loadZxing();
    if (generation !== cameraGeneration) return;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' } } });
    if (generation !== cameraGeneration) { stream.getTracks().forEach((track) => track.stop()); return; }
    cameraStream = stream;
    for (const track of stream.getVideoTracks()) track.addEventListener('ended', () => {
      if (generation === cameraGeneration) stopCamera('摄像头已断开。' + fallback);
    });
    video.srcObject = stream;
    const reader = new BrowserQRCodeReader(undefined, { delayBetweenScanAttempts: 180, delayBetweenScanSuccess: 700 });
    const retryFrame = createQrFrameRetry(reader, video);
    let lastCode = '';
    setCameraStatus(testing ? '摄像头已连接，请对准二维码。' : readingBadge ? '将个人码对准取景框。' : '将物品二维码对准取景框。');
    const controls = await reader.decodeFromVideoElement(video, (result) => {
      if (generation !== cameraGeneration || testing !== deviceDialog.open || busy || pending || directionDialog.open) return;
      const code = (result?.getText() ?? retryFrame()).trim();
      if (testing) {
        if (code) setCameraStatus('摄像头已成功读取二维码。');
        return;
      }
      if (readingBadge !== !identity) return;
      const target = inventoryTargetFromQrText(code);
      const key = target ? `${target.type}:${target.id.toLowerCase()}` : code;
      if (!key || key === lastCode) return;
      lastCode = key;
      if (readingBadge) {
        if (!/^OLS[12][A-F0-9]{32}$/i.test(code)) {
          setCameraStatus('请先扫个人码，识别成员后再扫物品。', true);
          return;
        }
        stopCamera();
        void run(() => identify({ code })).finally(() => {
          if (!identity && !document.hidden) focusScanner(badge);
        });
        return;
      }
      touchSession();
      void run(() => lookupItem(code, true), undefined, setCameraStatus);
    });
    if (generation !== cameraGeneration) { controls.stop(); return; }
    cameraControls = controls;
    previewControls.start();
    preview.hidden = false;
    updateCameraReview();
    toggleLabel.textContent = '关闭摄像头';
  } catch (failure) {
    if (generation !== cameraGeneration) return;
    const name = (failure as { name?: string }).name;
    const reason = name === 'NotAllowedError' ? '没有摄像头权限。'
      : name === 'NotFoundError' ? '未找到摄像头。' : '无法打开摄像头，请检查设备是否被占用。';
    stopCamera(reason + fallback);
  } finally {
    if (generation === cameraGeneration) cameraOpening = false;
  }
}

element('manual-login').addEventListener('toggle', () => {
  if (element<HTMLDetailsElement>('manual-login').open) {
    stopCamera();
  }
});
for (const id of ['camera-toggle', 'badge-camera', 'test-camera']) button(id).addEventListener('click', () => {
  if (cameraOpening || cameraControls) stopCamera();
  else void startCamera();
});
button('camera-review').addEventListener('click', () => {
  stopCamera();
  element('cart-title').focus();
});
let testLength = 0;
let lastTestKey = 0;
button('test-devices').addEventListener('click', () => {
  if (busy) return;
  hideBadge();
  card.value = '';
  updateCardControls();
  testLength = 0;
  element('device-status').textContent = '等待读卡器或扫码枪输入，请使用回车结尾。';
  deviceDialog.showModal();
});
deviceDialog.addEventListener('keydown', event => {
  if (event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return;
  if (event.timeStamp - lastTestKey > 500) testLength = 0;
  lastTestKey = event.timeStamp;
  if (event.key === 'Enter') {
    event.preventDefault();
    element('device-status').textContent = testLength
      ? `已收到 ${testLength} 个字符和回车。键盘输入正常。` : '只收到回车，请检查读卡器输出。';
    testLength = 0;
  } else if (/^[!-~]$/.test(event.key)) {
    event.preventDefault();
    testLength++;
    if (testLength === 1) element('device-status').textContent = '已收到字符，等待回车…';
  }
});
for (const id of ['device-close', 'device-done']) button(id).addEventListener('click', () => deviceDialog.close());
deviceDialog.addEventListener('close', () => stopCamera());
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) return;
  stopCamera();
  card.value = '';
  updateCardControls();
});
window.addEventListener('pagehide', () => stopCamera());

let searchTimer: number | undefined;
let searchVersion = 0;
const searchButton = form('scan-form').querySelector('button')!;
function updateSearchAction() {
  element('search-action').textContent = scan.value.trim() ? '查找' : '按分类找';
}
function clearResults() {
  window.clearTimeout(searchTimer);
  searchVersion++;
  searchButton.setAttribute('aria-expanded', 'false');
  element('search-summary').textContent = '';
  for (const id of ['previous-items', 'next-items', 'back-categories']) {
    button(id).hidden = true;
    button(id).onclick = null;
  }
  results.replaceChildren();
  element('search-options').hidden = true;
}

function waitForMember(text = '', error = false) {
  const previous = identity;
  labelQueue.length = 0;
  missedLabels = 0;
  forgetRemoval();
  identity = null;
  clearItemKeys();
  recovered.replaceChildren();
  window.clearTimeout(expiry);
  clearIdleWarning();
  if (credentialDialog.open) credentialDialog.close('cancel');
  pending = null;
  stopCamera();
  rows.clear();
  clearResults();
  element('member-name').textContent = '';
  element('member-group').textContent = '';
  requestedDirection = undefined;
  if (directionDialog.open) directionDialog.close();
  partyDialog.close();
  element('party-list').replaceChildren();
  for (const id of ['badge-form', 'login-form', 'scan-form', 'confirm-form']) form(id).reset();
  updateSearchAction();
  element<HTMLDetailsElement>('manual-login').open = false;
  element<HTMLDetailsElement>('warehouse-recovery').open = false;
  element('register').hidden = true;
  element('identify').hidden = false;
  direction = 'out';
  document.querySelector<HTMLInputElement>('[name="direction"][value="out"]')!.checked = true;
  drawCart();
  message(text, error);
  focusScanner(badge);
  if (previous) void api('end', {}, previous.sessionId).catch(() => undefined);
}

function clearIdleWarning() {
  window.clearTimeout(warningTimer);
  element('idle-warning').hidden = true;
  element('idle-text').textContent = '';
}

function trackExpiry(next: Identity) {
  identity = next;
  lastTouch = Date.now();
  window.clearTimeout(expiry);
  clearIdleWarning();
  warningTimer = window.setTimeout(() => {
    if (identity !== next) return;
    const hardLimit = !next.canExtend;
    button('stay-active').hidden = hardLimit;
    element('idle-warning').hidden = false;
    element('idle-text').textContent = hardLimit ? '本次登记即将到时，请尽快确认。'
      : pending ? '即将退出，请先核对提交结果。' : '即将退出，未提交的清单会清空。';
  }, Math.max(0, next.expiresInMs - 20_000));
  expiry = window.setTimeout(() => {
    if (busy) {
      expiry = window.setTimeout(() => {
        if (identity === next) {
          waitForMember(pending ? '提交结果未知，请到工作台流水核对。' : '登记超时。本机不会替你提交，请重新识别。');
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
  workbenchExit.disabled = true;
  try {
    await work();
  } catch (error) {
    const text = error instanceof RequestError ? error.message : '未收到本机服务响应，请确认 OpenLabStock 正在运行后重试。';
    if (error instanceof RequestError && error.status === 401 && identity) waitForMember(text, true);
    else report(text, true);
  } finally {
    busy = false;
    if (trigger) trigger.disabled = false;
    handoffTerminal.disabled = false;
    workbenchExit.disabled = false;
    confirm.disabled = !rows.size || readingLabels;
    updateBadgeControls();
    if (restoreTrigger && trigger && !trigger.disabled && document.activeElement === document.body) trigger.focus();
    if (labelQueue.length && !readingLabels) drainLabels();
  }
}

function updateControls() {
  const frozen = pending !== null;
  updateDefaultParty();
  element('cart-next').textContent = direction === 'out'
    ? '核对数量、填写去向，确认出库后才扣库存。'
    : '核对数量、填写来源，确认入库后才增加库存。';
  input('counterparty').placeholder = direction === 'out' ? '房间号、领用人或项目' : '供应商或物品来源';
  confirm.textContent = frozen ? '重试提交' : `确认${direction === 'out' ? '出库' : '入库'}${rows.size ? ` · ${rows.size} 项` : ''}`;
  for (const control of document.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
    '[name="direction"], #scan-form input, #scan-form button, #camera-toggle, #counterparty, #note, #search-results button',
  )) control.disabled = frozen || (readingLabels && control !== scan && control !== searchButton);
  confirm.disabled = !rows.size || busy;
  updateCameraReview();
}

function buildChoices(line: Line, changed: () => void) {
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
  select.addEventListener('change', () => { line.choice = select.value; changed(); });
  label.append(select);
  return label;
}

function partyName() { return direction === 'out' ? '去向' : '来源'; }

function updateDefaultParty() {
  const allCustom = rows.size > 0 && [...rows.values()].every(line => line.counterparty !== undefined);
  const field = input('counterparty');
  field.required = !allCustom;
  element('counterparty-label').textContent = (rows.size > 1 || allCustom ? '默认' : '') + partyName()
    + (allCustom ? '（未使用）' : '');
}

function requiresSeparateBatches() {
  return syncStatus.enabled && syncStatus.mixedBatchSync !== true;
}

function showPartyScope() {
  const hint = element('party-sync-hint');
  hint.hidden = !requiresSeparateBatches() || rows.size < 2;
  hint.textContent = hint.hidden ? '' : `尚未确认服务器支持多个${partyName()}，请按${partyName()}分单登记。`;
  // Preserve existing edits and reset buttons when the server changes mid-session.
  cart.toggleAttribute('data-single-party', requiresSeparateBatches());
}

function addPartyControls(line: Line, title: HTMLElement, row: HTMLElement) {
  if (rows.size < 2 && line.counterparty === undefined) return;
  const fragment = element<HTMLTemplateElement>('line-party-controls').content.cloneNode(true) as DocumentFragment;
  const [change, reset] = fragment.querySelectorAll('button');
  const editor = fragment.querySelector('div')!;
  const field = editor.querySelector('input')!;
  const label = partyName();
  change.querySelector('span')!.textContent = '修改' + label;
  change.setAttribute('aria-label', `修改${label}：${line.item.name}`);
  reset.setAttribute('aria-label', `恢复默认${label}：${line.item.name}`);
  editor.querySelector('span')!.textContent = '单独' + label;
  field.setAttribute('aria-label', line.item.name + label);
  field.placeholder = input('counterparty').placeholder;
  field.value = line.counterparty ?? '';
  field.addEventListener('input', () => { line.counterparty = field.value; });
  const show = (custom: boolean) => {
    change.hidden = custom;
    editor.hidden = !custom;
    field.disabled = !custom || !!pending;
    change.disabled = reset.disabled = !!pending;
  };
  show(line.counterparty !== undefined);
  change.addEventListener('click', () => {
    line.counterparty = field.value = '';
    show(true);
    updateDefaultParty();
    field.focus();
  });
  reset.addEventListener('click', () => {
    delete line.counterparty;
    show(false);
    updateDefaultParty();
    change.focus();
  });
  title.append(change);
  row.append(editor);
}

const undoRemove = button('undo-remove');
let removed: { line: Line; index: number } | undefined;
let removeTimer: number | undefined;
function forgetRemoval() {
  window.clearTimeout(removeTimer);
  removed = undefined;
  if (document.activeElement === undoRemove) element('cart-title').focus();
  undoRemove.hidden = true;
}
undoRemove.addEventListener('click', () => {
  if (!removed || !identity || pending || rows.size >= 50) return;
  const { line, index } = removed;
  forgetRemoval();
  const entries = [...rows];
  entries.splice(index, 0, [line.item.id, line]);
  rows.clear();
  for (const [id, entry] of entries) rows.set(id, entry);
  drawCart();
  const restored = cart.children[index];
  restored.setAttribute('data-highlighted', '');
  restored.querySelector<HTMLInputElement>('input[type="number"]')?.focus();
  message(`已恢复「${line.item.name}」和原填写内容。`);
});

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
    spec.textContent = [item.storageLocation, item.spec, item.materialNote, item.kind === 'material' ? `现有 ${item.quantity} ${item.unit}` : item.unit].filter(Boolean).join(' · ');
    title.append(name, spec);
    const controls = element<HTMLTemplateElement>('quantity-controls').content.cloneNode(true) as DocumentFragment;
    const quantity = controls.querySelector('input')!;
    const [minus, plus, remove] = controls.querySelectorAll('button');
    quantity.value = String(line.quantity);
    quantity.disabled = pending !== null;
    quantity.setAttribute('aria-label', `${item.name}数量`);
    const unit = document.createElement('span');
    unit.className = 'quantity-unit';
    unit.textContent = item.unit;
    quantity.after(unit);
    const hint = document.createElement('small');
    hint.id = `available-${item.id}`;
    hint.setAttribute('role', 'status');
    quantity.setAttribute('aria-describedby', hint.id);
    title.append(hint);
    const useAvailable = document.createElement('button');
    useAvailable.type = 'button';
    useAvailable.className = 'use-available';
    title.append(useAvailable);
    const updateStep = () => {
      line.quantity = quantity.valueAsNumber;
      minus.disabled = pending !== null || !(line.quantity > 1) || addQuantity(line.quantity, -1) === null;
      plus.disabled = pending !== null || (line.quantity > 0 && addQuantity(line.quantity, 1) === null);
      const available = item.kind === 'material' ? item.quantity
        : line.choice ? item.choices[Number(line.choice)]?.quantity : item.choices.length ? undefined : 0;
      const shortage = direction === 'out' && available !== undefined && line.quantity > available;
      hint.textContent = !(line.quantity > 0) ? '数量须大于 0' : shortage
        ? `库存不足，可用 ${available} ${item.unit}` : '';
      hint.hidden = !hint.textContent;
      row.toggleAttribute('data-invalid', !hint.hidden);
      quantity.setCustomValidity(hint.textContent);
      useAvailable.hidden = !shortage || !available || pending !== null;
      if (!useAvailable.hidden) {
        useAvailable.textContent = `改为 ${available} ${item.unit}`;
        useAvailable.onclick = () => {
          quantity.value = String(available);
          updateStep();
          quantity.focus();
        };
      }
    };
    quantity.addEventListener('input', updateStep);
    updateStep();
    for (const [control, change] of [[minus, -1], [plus, 1]] as const) {
      control.setAttribute('aria-label', `${change > 0 ? '增加' : '减少'}一份：${item.name}`);
      control.addEventListener('click', () => {
        if (pending) return;
        const value = quantity.valueAsNumber;
        const next = value > 0 ? addQuantity(value, change) : 1;
        if (next === null || next <= 0) return;
        quantity.value = String(next);
        updateStep();
        if (control.disabled) quantity.focus();
      });
    }
    remove.setAttribute('aria-label', `移除${item.name}`);
    remove.title = '移除';
    remove.disabled = pending !== null;
    remove.addEventListener('click', () => {
      forgetRemoval();
      removed = { line, index: [...rows.keys()].indexOf(item.id) };
      undoRemove.hidden = false;
      rows.delete(item.id);
      drawCart();
      const feedback = `已移除「${item.name}」，10 秒内可撤销。`;
      message(feedback);
      removeTimer = window.setTimeout(() => {
        forgetRemoval();
        if (notice.textContent === feedback) message();
      }, 10_000);
      focusScanner(scan);
    });
    row.append(title);
    const choices = buildChoices(line, updateStep);
    if (choices) updateStep();
    if (choices) row.append(choices);
    row.append(controls);
    addPartyControls(line, title, row);
    cart.append(row);
  }
  element('cart-count').textContent = `${rows.size} 项`;
  element('cart-empty').hidden = rows.size > 0;
  showPartyScope();
  updateControls();
}

function addItem(item: Item, viaCamera = false) {
  if (pending) return;
  const report = viaCamera ? setCameraStatus : message;
  for (const line of cart.children) line.removeAttribute('data-highlighted');
  if (rows.has(item.id)) {
    const line = [...cart.querySelectorAll<HTMLElement>('[data-item-id]')].find((entry) => entry.dataset.itemId === item.id);
    line?.setAttribute('data-highlighted', '');
    if (line) {
      const list = cart.parentElement!;
      const bounds = list.getBoundingClientRect();
      const rect = line.getBoundingClientRect();
      if (rect.top < bounds.top) list.scrollTop += rect.top - bounds.top;
      else if (rect.bottom > bounds.bottom) list.scrollTop += rect.bottom - bounds.bottom;
    }
    report(`${item.name}已在清单里，数量未增加。需要多份请点加号。`);
  } else if (rows.size >= 50) {
    report('一张清单最多 50 项，请先完成当前登记。', true);
  } else {
    rows.set(item.id, { item, quantity: 1, choice: '' });
    if (removed?.line.item.id === item.id || rows.size >= 50) forgetRemoval();
    drawCart();
    const newest = cart.lastElementChild;
    newest?.setAttribute('data-highlighted', '');
    const list = cart.parentElement!;
    if (list.scrollHeight > list.clientHeight) list.scrollTop = list.scrollHeight;
    report(`已添加 ${[item.name, item.spec].filter(Boolean).join(' · ')} × 1 ${item.unit}`);
  }
  if (!viaCamera && !readingLabels) {
    scan.value = '';
    updateSearchAction();
    focusScanner(scan);
  }
}

type CatalogPage = { items?: Item[]; more?: boolean; categories?: string[] };

function showResults(page: CatalogPage, params: URLSearchParams, focus = true) {
  clearResults();
  const { items = [], categories } = page;
  const offset = Number(params.get('offset'));
  const category = params.get('category');
  const summary = element('search-summary');
  const navigate = (query: URLSearchParams) => void run(() => loadCatalog(query));
  const byCategory = () => navigate(new URLSearchParams({ browse: 'categories' }));
  const showPage = (index: number) => {
    const next = new URLSearchParams(params);
    next.set('offset', String(index));
    navigate(next);
  };
  if (category !== null || (!items.length && !categories)) {
    button('back-categories').hidden = false;
    button('back-categories').onclick = () => {
      scan.value = '';
      updateSearchAction();
      byCategory();
    };
  }
  if (offset) {
    button('previous-items').hidden = false;
    button('previous-items').onclick = () => showPage(Math.max(0, offset - 30));
  }
  if (page.more) {
    button('next-items').hidden = false;
    button('next-items').onclick = () => showPage(offset + items.length);
  }
  function option(text: string, choose: () => void) {
    const row = document.createElement('li');
    const add = document.createElement('button');
    add.type = 'button';
    add.textContent = text;
    add.tabIndex = results.childElementCount ? -1 : 0;
    add.addEventListener('focus', () => {
      for (const option of results.querySelectorAll('button')) option.tabIndex = option === add ? 0 : -1;
    });
    add.addEventListener('click', choose);
    row.append(add);
    results.append(row);
    return add;
  }
  for (const name of categories ?? []) {
    option(name || '未分类', () => navigate(new URLSearchParams({ category: name })));
  }
  for (const item of items) {
    const add = option(`添加 ${[item.name, item.spec].filter(Boolean).join(' · ')}`, () => {
      clearResults();
      addItem(item);
    });
    const stock = document.createElement('small');
    stock.textContent = item.kind === 'material' ? `现有 ${item.quantity} ${item.unit}`
      : item.choices.length === 1 ? `可用 ${item.choices[0].quantity} ${item.unit}`
      : item.choices.length ? `${item.choices.length} 项可选明细 · ${item.unit}` : '暂无可用库存';
    add.append(stock);
  }
  const range = page.more || offset ? `第 ${offset + 1}–${offset + items.length} 项` : `${items.length} 项`;
  summary.textContent = categories ? (categories.length ? `选择分类 · ${categories.length} 个` : '暂无可登记的物品，请联系管理员。')
    : !items.length ? '未找到物品，请换个名称或点「全部分类」。'
    : `${category ?? '选择物品'} · ${range}`;
  element('search-options').hidden = false;
  searchButton.setAttribute('aria-expanded', 'true');
  results.scrollTop = 0;
  if (focus) (results.querySelector('button') ?? scan).focus();
}

function closeSearch() {
  clearResults();
  scan.focus();
}
button('close-search').addEventListener('click', closeSearch);
scan.addEventListener('keydown', (event) => {
  if (event.isComposing || element('search-options').hidden) return;
  if (event.key === 'Escape') closeSearch();
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    results.querySelector('button')?.focus();
  }
});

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

async function identify(payload: { code: string } | { username: FormDataEntryValue | null; password: FormDataEntryValue | null }) {
  stopCamera();
  if ('code' in payload && inventoryTargetFromQrText(payload.code.trim())) {
    message('这是物品标签。请先扫个人码、刷卡或使用账号密码，再扫物品。', true);
    return;
  }
  message('正在识别成员…');
  let next: Identity;
  try {
    next = await api<Identity>('identify', payload);
  } catch (error) {
    if (!(error instanceof RequestError) || error.status !== 401) throw error;
    if ('code' in payload) {
      message(labCodes && /^OLS[12][A-F0-9]{32}$/i.test(payload.code.trim())
        ? error.message : '未识别到成员。请重扫个人码或刷已绑定的卡，也可改用账号密码。', true);
    } else {
      message(element('local-login-help').hidden
        ? '账号或密码不正确。请重新输入，或点「忘记密码？」查看重置方法。'
        : '请核对实验室账号和密码，也可以刷卡或扫个人码。', true);
      form('login-form').querySelector<HTMLInputElement>('[name="username"]')!.focus();
    }
    return;
  }
  form('login-form').reset();
  badge.value = '';
  trackExpiry(next);
  element('member-name').textContent = next.name;
  element('member-group').textContent = next.group;
  element('identify').hidden = true;
  element('register').hidden = false;
  message();
  focusScanner(scan);
  void recoverReceipts(next);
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
}, () => { if (!identity) focusScanner(badge); });
onSubmit('login-form', async () => {
  const fields = new FormData(form('login-form'));
  form('login-form').reset();
  await identify({ username: fields.get('username'), password: fields.get('password') });
});
async function loadCatalog(params: URLSearchParams, auto = false, viaCamera = false) {
  const member = identity;
  if (!member || pending) return;
  const generation = cameraGeneration;
  const version = ++searchVersion;
  const current = () => identity?.sessionId === member.sessionId && version === searchVersion
    && !pending && (!viaCamera || generation === cameraGeneration);
  try {
    const page = await api<CatalogPage>(`items?${params}`);
    if (!current() || (auto && document.activeElement !== scan)) return;
    if (params.has('code') && page.items?.length === 1 && !page.more && !params.has('offset')) {
      clearResults();
      addItem(page.items[0], viaCamera);
    } else {
      stopCamera();
      message();
      showResults(page, params, !auto);
    }
  } catch (error) {
    if (!current()) return;
    if (!viaCamera && !auto && !readingLabels) scan.select();
    if (!auto) throw error;
    if (error instanceof RequestError && error.status === 401) waitForMember(error.message, true);
    else message('暂时无法自动查找，请点「查找」重试。', true);
  }
}

async function lookupItem(value: string, viaCamera = false) {
  if (pending) return;
  if (!value) return loadCatalog(new URLSearchParams({ browse: 'categories' }));
  const report = viaCamera ? setCameraStatus : message;
  if (/^OLS[12][A-F0-9]{32}$/i.test(value)) {
    report('这是个人码。请先点击「结束 / 换人」，再为下一位成员识别。', true);
    if (!viaCamera) {
      scan.value = '';
      updateSearchAction();
      focusScanner(scan);
    }
    return;
  }
  const label = Boolean(inventoryTargetFromQrText(value));
  if (value.length > 2048 || (!label && (viaCamera || value.length > 120 || /^https?:\/\//i.test(value)))) {
    report('无法识别标签。请重新扫码，或输入物品名称查找。', true);
    if (!viaCamera) scan.select();
    return;
  }
  await loadCatalog(new URLSearchParams(label ? { code: value } : { q: value }), false, viaCamera);
}
const labelQueue: string[] = [];
let readingLabels = false;
let missedLabels = 0;
function queueLabel(label: string) {
  if (!identity || pending || document.querySelector('dialog[open]')) return;
  stopCamera();
  if (labelQueue.length >= 50) {
    missedLabels++;
    message('待识别标签过多，请等清单更新后重扫。', true);
    return;
  }
  labelQueue.push(label);
  if (!busy) drainLabels();
}

function drainLabels() {
  const session = identity?.sessionId;
  if (!session || pending || !labelQueue.length || readingLabels) return;
  readingLabels = true;
  clearResults();
  void run(async () => {
    updateControls();
    let lastError = '';
    try {
      while (labelQueue.length && identity?.sessionId === session) {
        const code = labelQueue.shift()!;
        message(`正在识别物品…${labelQueue.length ? ' 另有 ' + labelQueue.length + ' 项等待识别' : ''}`);
        try {
          await lookupItem(code);
        } catch (error) {
          if (error instanceof RequestError && error.status === 401) throw error;
          missedLabels++;
          lastError = error instanceof RequestError ? error.message : '未收到本机服务响应。';
          if (!(error instanceof RequestError) || error.status >= 500) {
            missedLabels += labelQueue.length;
            labelQueue.length = 0;
            break;
          }
        }
      }
      if (missedLabels && identity?.sessionId === session) {
        message(`${missedLabels} 个标签未添加，请核对清单后重扫。${lastError}`, true);
      }
    } finally {
      missedLabels = 0;
      readingLabels = false;
      updateControls();
    }
  });
}

form('scan-form').addEventListener('submit', event => {
  event.preventDefault();
  const value = scan.value.trim();
  if (inventoryTargetFromQrText(value)) {
    scan.value = '';
    updateSearchAction();
    queueLabel(value);
    return;
  }
  stopCamera();
  if (!busy) {
    clearResults();
    void run(() => lookupItem(value), searchButton);
  }
});
scan.addEventListener('input', (event) => {
  stopCamera();
  updateSearchAction();
  if (readingLabels) return;
  clearResults();
  const value = scan.value.trim();
  if (!value || (event as InputEvent).isComposing || value.length > 120 ||
    /^(?:OLS[12]|https?:|[0-9]+$)/i.test(value) || inventoryTargetFromQrText(value)) return;
  searchTimer = window.setTimeout(() => {
    if (!busy && !pending && document.activeElement === scan) void loadCatalog(new URLSearchParams({ q: value }), true);
  }, 300);
});

function hasDraft() {
  return Boolean(identity && (pending || rows.size || input('counterparty').value.trim() || input('note').value.trim()));
}

async function finishRegistration(leaving: boolean) {
  if (!identity || busy || readingLabels || credentialDialog.open) return false;
  const sessionId = identity.sessionId;
  if (hasDraft()) {
    stopCamera();
    const leave = pending
      ? await confirmWarehouseAction('还没收到提交结果', '建议取消后点「重试提交」。现在退出后，请在工作台核对流水，不要重复登记。', '仍然退出')
      : await confirmWarehouseAction('放弃本次登记？', '离开会清空未提交的清单和填写内容，不会更改库存。', leaving ? '放弃并离开' : '放弃并换人');
    if (!leave || sessionId !== identity?.sessionId || busy || readingLabels) return false;
  }
  waitForMember(pending ? '上一次提交结果未知，请在工作台流水中核对。' : '已结束，下一位成员可以开始。');
  return true;
}

button('end-session').addEventListener('click', () => { void finishRegistration(false); });
for (const id of ['return-workbench', 'sync-review-link']) {
  const link = element<HTMLAnchorElement>(id);
  link.addEventListener('click', async event => {
    if (!identity || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (await finishRegistration(true)) location.assign(link.href);
  });
}
window.addEventListener('beforeunload', event => {
  if (!hasDraft()) return;
  event.preventDefault();
  event.returnValue = true;
});
function applyDirection(next: Direction) {
  forgetRemoval();
  direction = next;
  document.querySelector<HTMLInputElement>(`[name="direction"][value="${direction}"]`)!.checked = true;
  input('counterparty').value = '';
  rows.forEach((line) => { line.choice = ''; delete line.counterparty; });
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

function reviewParties(groups: Map<string, Line[]>, batch: Batch) {
  const list = element('party-list');
  list.replaceChildren();
  element('party-title').textContent = `核对 ${groups.size} 个${partyName()}`;
  for (const [party, lines] of groups) {
    const heading = document.createElement('h3');
    heading.textContent = party;
    list.append(heading);
    for (const { item, quantity } of lines) {
      const detail = document.createElement('p');
      detail.textContent = `${item.name} × ${quantity} ${item.unit}`;
      list.append(detail);
    }
  }
  const accept = button('party-submit');
  accept.textContent = confirm.textContent;
  accept.onclick = () => {
    if (!identity || !partyDialog.open || busy) return;
    partyDialog.close();
    void run(() => submitBatch(batch));
  };
  partyDialog.insertBefore(element('idle-warning'), list);
  partyDialog.showModal();
  list.scrollTop = 0;
}
for (const id of ['party-back', 'party-close']) button(id).addEventListener('click', () => partyDialog.close());
partyDialog.addEventListener('close', () => {
  if (partyDialog.open) return;
  button('end-session').before(element('idle-warning'));
  button('party-submit').onclick = null;
  element('party-list').replaceChildren();
});

onSubmit('confirm-form', async (event) => {
  if (event.submitter !== confirm || !identity) return;
  stopCamera();
  if (!pending) {
    clearResults();
    if ([...rows.values()].some((row) => !(row.quantity > 0) || (row.item.kind === 'unit' && !row.choice))) {
      message('请填写大于零的数量，并为库存单元选择明细。', true);
      return;
    }
    const groups = new Map<string, Line[]>();
    const defaultParty = input('counterparty').value.trim();
    for (const line of rows.values()) {
      const party = line.counterparty?.trim() ?? defaultParty;
      if (!party) {
        message(`请填写「${line.item.name}」的${partyName()}。`, true);
        (line.counterparty === undefined ? input('counterparty')
          : cart.querySelector<HTMLInputElement>(`[data-item-id="${line.item.id}"] .line-party input`))?.focus();
        return;
      }
      if (!groups.has(party)) groups.set(party, []);
      groups.get(party)!.push(line);
    }
    const mixed = groups.size > 1;
    if (mixed && requiresSeparateBatches()) return message(element('party-sync-hint').textContent!, true);
    const batch = {
      requestId: crypto.randomUUID(), type: direction, counterparty: mixed ? null : groups.keys().next().value ?? defaultParty, note: input('note').value,
      lines: [...rows.values()].map(({ item, quantity, choice, counterparty }) => {
        const base = { id: item.id, kind: item.kind, unit: item.unit, quantity, ...(mixed ? { counterparty: counterparty?.trim() ?? defaultParty } : {}) };
        if (item.kind === 'material') return base;
        if (direction === 'out') {
          const { statusId, accessScope, positionCode } = item.choices[Number(choice)];
          return { ...base, statusId, accessScope, positionCode };
        }
        const [statusId, accessScope] = choice.split(':');
        return { ...base, statusId, accessScope, positionCode: '' };
      }),
    };
    if (mixed) return reviewParties(groups, batch);
    return submitBatch(batch);
  }
  return submitBatch(pending);
});

async function submitBatch(batch: Batch) {
  if (!identity) return;
  forgetRemoval();
  pending = batch;
  drawCart();
  const marker = markerPrefix + identity.receiptScope + '.' + batch.requestId;
  markSubmission(marker, true);
  try {
    confirm.textContent = '正在提交…';
    const receipt = await api<{ count: number; syncQueued?: boolean }>('register', pending);
    markSubmission(marker, false);
    const subject = `${receipt.count} 项${direction === 'out' ? '出库' : '入库'}登记`;
    const title = direction === 'out' ? '出库登记成功' : '入库登记成功';
    waitForMember(receipt.syncQueued ? `${subject}${warehouseQueuedReceipt}` : `${subject}已保存在这台电脑。`);
    showReceipt(title);
    if (receipt.syncQueued) void refreshSync();
  } catch (error) {
    if (error instanceof RequestError && error.status < 500) {
      if (error.status !== 401) markSubmission(marker, false);
      pending = null;
      drawCart();
      throw error;
    }
    updateControls();
    message('还未收到本次提交结果。请点「重试提交」按原编号确认。若已刷新，请在此标签页重新识别并核对流水。', true);
  }
}

// Typing and operating the page extend the idle timer, background tabs do not.
function touchSession() {
  if (!identity || (busy && !readingLabels) || Date.now() - lastTouch < 20_000) return;
  const key = identity.sessionId;
  const attempt = Date.now();
  lastTouch = attempt;
  void api<Identity>('touch', {}, key).then((next) => {
    if (identity?.sessionId === key && lastTouch === attempt) trackExpiry(next);
  }).catch((error: unknown) => {
    if (identity?.sessionId !== key || lastTouch !== attempt) return;
    if (error instanceof RequestError && error.status === 401) return waitForMember(error.message, true);
    lastTouch = 0;
    if (!element('idle-warning').hidden) element('idle-text').textContent = '未能延长登记时间，请重试。';
  });
}
element('register').addEventListener('input', touchSession);
for (const surface of [element('register'), partyDialog]) {
  surface.addEventListener('pointerdown', event => {
    if (event.target !== button('stay-active')) touchSession();
  });
  surface.addEventListener('keydown', touchSession);
}
element('party-list').addEventListener('scroll', touchSession);
button('stay-active').addEventListener('click', touchSession);

function hideBadge() {
  badgeVisibilityVersion += 1;
  button('save-badge').hidden = true;
  element('save-badge-help').hidden = true;
  const canvas = element<HTMLCanvasElement>('badge-qr');
  canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
  element('issued').hidden = true;
  viewBadge.setAttribute('aria-expanded', 'false');
  element('view-badge-label').textContent = '查看个人码';
}
window.addEventListener('pagehide', (event) => {
  if (replacementDialog.open) replacementDialog.close();
  hideBadge();
  if (event.persisted && identity) waitForMember();
  if (event.persisted && !element('setup').hidden) element('setup').hidden = true;
  if (event.persisted) element('sync-review').hidden = true;
});
window.addEventListener('pageshow', (event) => {
  const query = new URLSearchParams(location.search);
  if (event.persisted && (query.has('mine') || query.has('setup') || query.has('sync'))) location.reload();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (replacementDialog.open) replacementDialog.close();
    hideBadge();
  }
  else if (ownCredentials && !labCodes && !element('setup').hidden) {
    // Recheck the signed-in account instead of reusing a previous member's pixels.
    location.reload();
  }
});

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
    announceLogout();
  } catch {
    throw new RequestError('未能确认工作台已退出。请重试，成功前不要把电脑交给下一位。', 503);
  }
}

function displayWorkbench(session: TerminalStatus['workbench']) {
  const admin = session === 'admin';
  element('badge-settings').hidden = !admin;
  element('sync-review-link').hidden = !admin || !syncStatus.enabled;
  workbenchExit.hidden = !session;
  element('exit-workbench-label').textContent = admin ? '退出管理员账号' : '退出工作台账号';
}

onOtherTabLogout(() => {
  hideBadge();
  refreshRequest++;
  loadingOverview = false;
  displayWorkbench(null);
  if (!element('setup').hidden || !element('sync-review').hidden) location.replace('/');
});

workbenchExit.addEventListener('click', () => {
  void run(async () => {
    await exitWorkbench();
    // Ignore an overview read that began before logout was confirmed.
    refreshRequest++;
    loadingOverview = false;
    displayWorkbench(null);
    if (identity) message('工作台账号已退出。当前成员可继续登记。');
    else waitForMember('工作台账号已退出，可以刷卡或扫码登记。');
  }, workbenchExit);
});

function showCredentialActions() {
  // Keep the normal way back next to the page title. Handoff ends the session.
  element('setup-title').parentElement!.append(element('return-workbench'));
  element('handoff-area').hidden = false;
}

handoffTerminal.addEventListener('click', () => {
  void run(async () => {
    hideBadge();
    card.value = '';
    updateCardControls();
    message();
    const label = element('handoff-terminal-label');
    const idleLabel = label.textContent;
    label.textContent = '正在退出工作台…';
    try {
      await exitWorkbench();
    } finally {
      label.textContent = idleLabel;
    }
    location.replace('/warehouse/');
  }, handoffTerminal, text => {
    message(text, true);
    notice.scrollIntoView({ block: 'nearest' });
  });
});

function updateBadgeControls() {
  const label = {
    ready: '首次查看时自动生成，无需管理员发码。',
    active: ownCredentials ? (element('issued').hidden ? '未显示个人码，请刷新后重试。' : '在仓库登记机上出示此码。') : '个人码可用。再次查看不会改变二维码。',
    legacy: '已保存的旧码仍可使用。需要新码时可自行换发。',
    revoked: ownCredentials ? '个人码已作废。需要时可自行换发。' : '个人码已停用。重新启用会生成一个新码。',
  };
  element('badge-status').textContent = badgeStatus ? label[badgeStatus] : '正在读取个人码状态…';
  viewBadge.hidden = ownCredentials || badgeStatus === 'legacy' || badgeStatus === 'revoked';
  form('personal-code-form').hidden = viewBadge.hidden;
  viewBadge.disabled = !badgeStatus || busy;
  replaceBadge.hidden = !badgeStatus || badgeStatus === 'ready';
  replaceBadge.disabled = busy;
  replaceBadge.textContent = ownCredentials ? '换发个人码' : badgeStatus === 'revoked' ? '重新启用个人码' : '更换个人码';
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
  const preview = element('card-preview');
  preview.hidden = !member || !card.value.trim();
  preview.textContent = member && !preview.hidden
    ? `待绑定：${member.name}（${member.username}）。核对无误后选择「保存绑定」。` : '';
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
  element('selected-member-account').textContent = member ? ['账号：' + member.username, member.groupName].filter(Boolean).join(' · ') : '';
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
    const text = memberSearchKey([member.name, member.username, member.groupName].join(' '));
    return terms.every((term) => text.includes(term));
  });
  memberMatches.hidden = !matches.length;
  memberMatches.open = Boolean(matches.length && open);
  element('member-count').textContent = terms.length ? matches.length + ' 位匹配成员' : '浏览 ' + matches.length + ' 位成员';
  const empty = element('member-empty');
  empty.hidden = Boolean(matches.length);
  empty.textContent = matches.length ? '' : membersById.size ? '没有匹配的成员。试试其他姓名、账号或课题组。' : '本机暂无可选成员。';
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
    if (member.groupName) {
      const group = document.createElement('small');
      group.textContent = member.groupName;
      choice.append(group);
    }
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
card.addEventListener('input', () => {
  if (notice.textContent) message();
  updateCardControls();
});
card.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.isComposing) return;
  event.preventDefault();
  card.select();
  if (card.value) bindCard.scrollIntoView({ block: 'nearest' });
});
onSubmit('card-form', async (event) => {
  if (event.submitter !== bindCard && event.submitter !== unbindCard) return;
  const action = event.submitter === bindCard ? 'bind' : 'unbind';
  const member = membersById.get(selectedMemberId);
  if (!member) return;
  const selection = memberSelectionVersion;
  const value = card.value;
  if (action === 'unbind' && !await confirmWarehouseAction('解绑卡片？', `${member.name} 将无法再用这张卡登记，个人码和账号密码不受影响。`, '确认解绑')) return;
  if (action === 'bind' && member.cardBound && !await confirmWarehouseAction('更换绑定的卡片？', `${member.name} 此前绑定的卡将不能再在这台电脑登记。`, '确认更换')) return;
  if (selection !== memberSelectionVersion || value !== card.value) return;
  const { cardBound } = await api<{ cardBound: boolean }>('card', { action, userId: member.id, card: value });
  member.cardBound = cardBound;
  if (selection === memberSelectionVersion) {
    card.value = '';
    memberSelection.focus();
  }
  message(cardBound ? `已为 ${member.name} 绑定卡片。` : `已解除 ${member.name} 的卡片绑定。`);
}, updateCardControls);
onSubmit('personal-code-form', event => updateBadge((event.submitter as HTMLButtonElement | null)?.value ?? 'view'));

async function displayOwnBadge() {
  viewBadge.hidden = true;
  form('personal-code-form').hidden = true;
  if (badgeStatus !== 'active' && badgeStatus !== 'ready') return;
  element('badge-status').textContent = '正在加载个人码…';
  await updateBadge('view');
}

button('cancel-replacement').addEventListener('click', () => replacementDialog.close());
replacementDialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
replacementDialog.addEventListener('close', () => {
  form('replacement-form').reset();
  element('replacement-error').textContent = '';
});
form('replacement-form').addEventListener('submit', event => {
  event.preventDefault();
  if (busy || !ownCredentials || !replacementDialog.open) return;
  const password = input('replacement-password');
  const currentPassword = password.value;
  password.value = '';
  element('replacement-error').textContent = '';
  const cancel = button('cancel-replacement');
  cancel.disabled = true;
  void run(async () => {
    await updateBadge('replace', currentPassword);
    replacementDialog.close();
  }, event.submitter as HTMLButtonElement, text => {
    element('replacement-error').textContent = text;
    password.focus();
  }).finally(() => { cancel.disabled = false; });
});

async function updateBadge(action: string, currentPassword?: string) {
  const member = membersById.get(selectedMemberId);
  if ((!ownCredentials && !member) || !badgeStatus) return;
  const selection = memberSelectionVersion;
  const hiding = action === 'view' && !element('issued').hidden;
  if (hiding) return hideBadge();
  if (ownCredentials && action !== 'view' && !currentPassword) {
    element('replacement-note').textContent = labBadge
      ? '换发后请重新导出个人码。离线登记机联网同步后，旧码才会失效。'
      : '换发后旧码立即失效，请重新导出个人码。已绑定的卡仍可使用。';
    replacementDialog.showModal();
    return;
  } else if (!ownCredentials && action !== 'view') {
    const title = action === 'revoke' ? '停用个人码' : badgeStatus === 'revoked' ? '重新启用个人码' : '更换个人码';
    const description = action === 'revoke' ? `${member?.name} 的旧码将立即失效。仍可使用已绑定的卡或账号密码登记。`
      : `将为 ${member?.name} 生成新码。此前保存的二维码不能再用。`;
    if (!await confirmWarehouseAction(title + '？', description, title)) return;
  }
  if (selection !== memberSelectionVersion || document.hidden) return;
  if (!currentPassword) hideBadge();
  const visible = badgeVisibilityVersion;
  const result = labBadge ? await api<BadgeResult>('member-badge', { action, revision: badgeRevision, currentPassword })
    : await api<BadgeResult>('badge', { action, currentPassword, ...(member ? { userId: member.id } : {}) });
  if (selection !== memberSelectionVersion) return;
  badgeRevision = result.revision;
  badgeStatus = result.badgeStatus;
  if (labBadge && action !== 'view') message('登记机联网同步后，旧码将失效。');
  if (!result.code || visible !== badgeVisibilityVersion) return;
  if (currentPassword) {
    element('issued').hidden = true;
    button('save-badge').hidden = true;
  }
  const qr = await import('qrcode');
  const drawing = await qr.toCanvas(document.createElement('canvas'), result.code, { scale: 12 });
  if (selection !== memberSelectionVersion || visible !== badgeVisibilityVersion || document.hidden) return;
  const canvas = element<HTMLCanvasElement>('badge-qr');
  canvas.width = drawing.width;
  canvas.height = drawing.height;
  canvas.getContext('2d')?.drawImage(drawing, 0, 0);
  element('issued').hidden = false;
  button('save-badge').hidden = false;
  element('save-badge-help').hidden = false;
  viewBadge.setAttribute('aria-expanded', 'true');
  element('view-badge-label').textContent = '隐藏个人码';
}

function displaySync(status: SyncStatus) {
  const previousScope = requiresSeparateBatches();
  syncStatus = status;
  if (status.enabled) {
    element('local-login-help').textContent = memberLoginAdvice(status) || '使用实验室工作台的账号和密码。首次在这台电脑登记时请联网。';
  }
  if (previousScope !== requiresSeparateBatches()) showPartyScope();
  const indicator = element('sync-indicator');
  indicator.hidden = false;
  indicator.toggleAttribute('data-attention', Boolean(status.conflict || (status.connection && !['online', 'checking'].includes(status.connection))));
  const text = status.enabled ? warehouseSyncSummary(status) + (status.memberAccessPending && status.connection === 'online' ? ' · 成员登录待确认' : '') : '仅保存在这台电脑';
  if (indicator.textContent !== text) indicator.textContent = text;
  const scope = element('inventory-sync-scope');
  scope.hidden = !status.enabled || status.inventoryUnitSync !== false;
  scope.textContent = scope.hidden ? '' : warehouseInventoryScope(false);
}

async function refreshSync() {
  const request = ++refreshRequest;
  loadingOverview = true;
  try {
    const status = await api<TerminalStatus>('status');
    if (request === refreshRequest) {
      displaySync(status.sync);
      displayWorkbench(status.workbench);
    }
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
let labCodes = false;
async function initialStatus() {
  let delay = 1500;
  for (;;) {
    try {
      const result = await api<TerminalStatus>('status');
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

button('retry-handoff').addEventListener('click', () => location.reload());
void run(async () => {
  if (new URLSearchParams(location.search).has('handoff')) {
    message('正在退出工作台，请稍候…');
    try {
      await exitWorkbench();
    } catch (error) {
      button('retry-handoff').hidden = false;
      throw error;
    }
    history.replaceState(null, '', '/warehouse/');
  }
  const query = new URLSearchParams(location.search);
  element('setup').classList.toggle('personal', query.has('mine'));
  if (query.has('sync') && !query.has('mine')) {
    element('sync-review').hidden = false;
    reviewTimer = window.setInterval(() => { if (!document.hidden && !busy) void refreshSyncReview(); }, 5_000);
    await refreshSyncReview();
    return;
  }
  if (labBadge) {
    ownCredentials = true;
    const site = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) ? 'OpenLabStock' : location.host;
    document.title = '我的个人码 · ' + site;
    element('terminal-brand').hidden = true;
    element('personal-site').textContent = site;
    element('personal-brand').hidden = false;
    element('warehouse-intro').hidden = true;
    const credentials = await api<Credentials>('member-badge', { action: 'status' });
    badgeStatus = credentials.badgeStatus;
    badgeRevision = credentials.revision;
    element('setup-title').textContent = '我的个人码';
    element('badge-heading').textContent = credentials.name;
    element('save-badge-help').textContent = '可长期使用。请勿转发，丢失后请立即换发。新码在登记机联网同步后可用。';
    for (const id of ['member-picker', 'test-devices', 'handoff-terminal', 'card-section']) element(id).hidden = true;
    element('setup').hidden = false;
    element('member-credentials').hidden = false;
    await displayOwnBadge();
    return;
  }
  const status = await initialStatus();
  labCodes = Boolean(status.labCodes);
  if (labCodes) {
    element('code-section').hidden = true;
    element('badge-settings').textContent = '管理卡片';
    element('setup-title').textContent = '管理卡片';
  }
  displaySync(status.sync);
  if (status.sync.enabled) {
    element('manual-login').querySelector('summary')!.textContent = '用个人账号登记';
    element('account-label').textContent = '个人账号';
    element('member-recovery').textContent = '请联系管理员在实验室工作台重置密码。改密后请联网登录一次。';
    element('device-recovery').hidden = true;
    element('local-login-help').hidden = false;
    form('login-form').querySelector('input[name="password"]')!.setAttribute('aria-describedby', 'local-login-help');
  }
  if (query.has('mine')) {
    ownCredentials = true;
    element('warehouse-intro').hidden = true;
    if (labCodes) {
      element('setup-title').textContent = '我的个人码';
      for (const id of ['member-picker', 'test-devices', 'handoff-terminal']) element(id).hidden = true;
      element('lab-code-help').hidden = false;
      element('setup').hidden = false;
      return;
    }
    const credentials = await api<Credentials>('credentials');
    badgeStatus = credentials.badgeStatus;
    element('setup-title').textContent = '我的仓库个人码';
    showCredentialActions();
    element('badge-heading').textContent = credentials.name;
    element('member-picker').hidden = true;
    button('test-devices').hidden = true;
    element('card-section').hidden = true;
    element('setup').hidden = false;
    element('member-credentials').hidden = false;
    await displayOwnBadge();
    return;
  }
  if (query.has('setup')) {
    element('warehouse-intro').hidden = true;
    const { members } = await api<{ members: Member[] }>('members');
    members.sort((a, b) => memberNameOrder.compare(a.name, b.name) || memberNameOrder.compare(a.username, b.username));
    for (const member of members) membersById.set(member.id, member);
    element('member-source').textContent = status.sync.enabled
      ? '使用实验室账号登记。找不到成员时，请联网更新名单，或请管理员查看账号是否已启用。'
      : '需添加或启用账号？';
    renderMemberMatches();
    showCredentialActions();
    element('setup').hidden = false;
    const preselected = membersById.get(query.get('member') ?? '');
    if (preselected) {
      selectMember(preselected);
      memberSelection.focus();
    }
    return;
  }
  waitForMember();
  displayWorkbench(status.workbench);
  // Login or logout may have happened in another workbench tab.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refreshSync();
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) void refreshSync();
  });
  if (syncStatus.enabled) window.setInterval(() => { if (!document.hidden && !loadingOverview) void refreshSync(); }, 5_000);
});
