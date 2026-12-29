import { publicProfiles } from './terminal-directory.mjs';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { materialIdPattern } from '../../packages/core/src/domain/inventory/qr.mjs';
import { reductionDifference } from '../../packages/core/src/domain/inventory/quantity.mjs';
import { executeWarehouseQuantityRegistration } from '../../packages/core/src/application/inventory/quantity-registration.mjs';
import { createWarehouseRegistration } from './warehouse-registration.mjs';
import { prepareReviewedMerge, reviewHistory, stillCurrent } from './warehouse-merge.mjs';
import { normalizeInstanceId } from './instance-health.mjs';
import { normalizeBatch } from './warehouse-terminal.mjs';
import {
  checkWarehouseEnvelope, matchesWarehouseReceipt, operationLines, sameReview, validConflictBalances,
} from '../../packages/contracts/src/warehouse/sync.mjs';
import { diffBaseline, isRegularBaseline, restoreBaseline } from '../../packages/contracts/src/warehouse/baseline.mjs';

const isId = (value) => typeof value === 'string' && materialIdPattern.test(value);

function validBadgeDirectory(directory) {
  if (directory === undefined) return true; // Older receivers have no directory.
  if (!directory || typeof directory !== 'object' || Array.isArray(directory)) return false;
  const members = new Set();
  for (const [digest, member] of Object.entries(directory)) {
    if (!/^[a-f0-9]{64}$/.test(digest) || !isId(member) || members.has(member)) return false;
    members.add(member);
  }
  return true;
}

function retryDelay(headers) {
  const value = headers?.get('retry-after')?.trim();
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Math.min(Number(value), 900) * 1000;
  // Reject Date.parse's permissive handling of malformed numeric values.
  const deadline = Date.parse(value);
  if (!Number.isFinite(deadline) || new Date(deadline).toUTCString() !== value) return 0;
  const serverTime = Date.parse(headers.get('date'));
  const wait = deadline - (Number.isFinite(serverTime) ? serverTime : Date.now());
  return Math.min(900_000, Math.max(0, wait));
}

async function failedExchange(response) {
  const { status } = response;
  await response.body?.cancel().catch(() => {});
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 429 || status >= 500) {
    const retryAfterMs = retryDelay(response.headers);
    return retryAfterMs ? { connection: 'serverBusy', retryAfterMs } : 'serverBusy';
  }
  return status === 408 ? 'unreachable' : 'attention';
}

export const warehouseSyncReceivePath = '/api/warehouse-sync/receive';
export const warehouseSyncResolvePath = '/api/warehouse-sync/resolve';
export const warehouseSyncBaselinePath = '/api/warehouse-sync/baseline';
export const warehouseSyncSettingsPath = '/api/warehouse-sync/settings';
export const warehouseMigrationPath = '/api/warehouse-sync/migrate';
const hash = (value) => createHash('sha256').update(value).digest();
const failure = (statusCode, message) => Object.assign(new Error(message), { statusCode });
export const readInventoryUnitSync = (value) => typeof value === 'boolean' ? value : null;

// One short-lived, owner-session-bound preview per local terminal. Retain only
// display rows and projected movements, never pairing codes or full records.
export function createPairingReview() {
  const pageSize = 5;
  let current;
  let expiry;
  function clear() {
    clearTimeout(expiry);
    current = undefined;
  }
  function firstPage(lists, list) {
    if (list.examples.length <= pageSize) return list;
    const reviewId = randomUUID();
    lists.set(reviewId, list.examples);
    return { ...list, reviewId, examples: list.examples.slice(0, pageSize) };
  }
  function preview(diff, session, history) {
    clear();
    const lists = new Map();
    const result = firstPage(lists, diff);
    let plan, stamp, source;
    if (history && diff.history === 'different') {
      const reviewed = reviewHistory(history, diff.pending);
      result.ledger = reviewed.ledger;
      ({ plan, stamp, source } = reviewed);
    }
    if (result.ledger?.state === 'ready') result.ledger = firstPage(lists, result.ledger);
    if (plan) {
      result.mapping = firstPage(lists, { examples: plan.examples, total: plan.examples.length, planId: randomUUID() });
    }
    if (lists.size || plan) {
      current = { stamp, source, lists, session: hash(session), planId: result.mapping?.planId, estimate: plan?.estimate };
      expiry = setTimeout(clear, 600000);
      expiry.unref();
    }
    return result;
  }
  function page({ reviewId, page, query }, session) {
    const list = current?.lists.get(reviewId);
    if (!list || !current.session.equals(hash(session))) {
      throw failure(409, '这份核对清单已失效，请重新测试连接。');
    }
    if (!Number.isSafeInteger(page) || page < 1 || typeof query !== 'string' || query.length > 160) {
      throw failure(400, '请检查页码和搜索内容。');
    }
    const term = query.trim().toLowerCase();
    const rows = term ? list.filter(row => [row.name, row.remoteName, row.member, row.counterparty]
      .some(value => value?.toLowerCase().includes(term))) : list;
    if (page > Math.max(1, Math.ceil(rows.length / pageSize))) throw failure(400, '页码超出核对清单范围。');
    return { total: rows.length, examples: rows.slice((page - 1) * pageSize, page * pageSize) };
  }
  function estimate({ planId, confirmed, include, recorded }, session, sync) {
    if (!current?.estimate || current.planId !== planId || !current.session.equals(hash(session))) {
      throw failure(409, '本次试算已失效，请重新测试连接并核对历史流水。');
    }
    current.selection = undefined;
    if (current.source && (!sync || !stillCurrent(sync, current.source))) {
      clear();
      throw failure(409, '本机库存、成员或流水已变化，请重新测试连接并核对历史流水。');
    }
    const result = current.estimate(confirmed, include, recorded);
    if (current.stamp && result.included && !result.excluded) {
      result.estimateId = randomUUID();
      current.selection = structuredClone({ estimateId: result.estimateId, confirmed, include, recorded });
    }
    current.lists.delete(current.lastEstimate);
    const preview = firstPage(current.lists, { ...result, total: result.examples.length });
    current.lastEstimate = preview.reviewId;
    return preview;
  }
  function ownsSelection({ planId, estimateId }, session) {
    return Boolean(current?.selection && current.planId === planId && current.selection.estimateId === estimateId
        && current.session.equals(hash(session)));
  }
  function prepare(input, session, freshHistory) {
    if (!ownsSelection(input, session)) throw failure(409, '请完成本次核对并重新试算。');
    return prepareReviewedMerge(freshHistory, current.stamp, current.selection);
  }
  return { preview, page, estimate, prepare, clear, ownsSelection };
}

export function readWarehouseSyncConfig(environment) {
  const mode = environment.WAREHOUSE_SYNC_MODE;
  if (!mode) return null;
  if (mode !== 'terminal' && mode !== 'receiver') throw new Error('Invalid WAREHOUSE_SYNC_MODE');
  const warehouseId = normalizeInstanceId(environment.WAREHOUSE_SYNC_WAREHOUSE_ID);
  const deviceId = normalizeInstanceId(environment.WAREHOUSE_SYNC_DEVICE_ID);
  const token = environment.WAREHOUSE_SYNC_TOKEN;
  if (!warehouseId || !deviceId || !/^[a-f0-9]{64}$/.test(token ?? '')) throw new Error('Warehouse sync requires a warehouse, device and 64-character hex token');
  let destination;
  if (mode === 'terminal') {
    destination = new URL(environment.WAREHOUSE_SYNC_URL);
    if (destination.username || destination.password || destination.search || destination.hash || destination.pathname !== '/'
      || (destination.protocol !== 'https:' && !(destination.protocol === 'http:' && destination.hostname === '127.0.0.1'))) {
      throw new Error('Warehouse sync requires an HTTPS origin, or HTTP loopback for testing');
    }
    destination.pathname = warehouseSyncReceivePath;
    destination = destination.href;
  }
  return { mode, warehouseId, deviceId, token, destination };
}

export function bindWarehouseSync(view, config) {
  const current = view.warehouseSync.binding();
  const binding = config && JSON.stringify([config.mode, config.warehouseId, config.deviceId, config.destination ?? null]);
  if (current && current !== binding) throw new Error('Warehouse sync configuration does not match this database binding');
  if (binding && !current) view.warehouseSync.bind(binding);
}

export function newWarehouseReceiver() {
  return { mode: 'receiver', warehouseId: randomUUID(), deviceId: randomUUID(), token: randomBytes(32).toString('hex') };
}

export function warehousePairingCode(config, origin, migrationTicket) {
  const settings = warehousePairingSettings(config, origin);
  if (migrationTicket) settings.migrationTicket = migrationTicket;
  return `OLS1.${Buffer.from(JSON.stringify(settings)).toString('base64url')}`;
}

function warehousePairingSettings({ warehouseId, deviceId, token }, origin) {
  const config = readWarehouseSyncConfig({ WAREHOUSE_SYNC_MODE: 'terminal', WAREHOUSE_SYNC_WAREHOUSE_ID: warehouseId,
    WAREHOUSE_SYNC_DEVICE_ID: deviceId, WAREHOUSE_SYNC_TOKEN: token, WAREHOUSE_SYNC_URL: origin });
  return { warehouseId, deviceId, token, origin: new URL(config.destination).origin };
}

export function readWarehousePairingCode(input) {
  const code = typeof input === 'string' ? input.trim() : '';
  if (code.length > 2048 || !/^OLS1\.[a-zA-Z0-9_-]+$/.test(code)) throw failure(400, '请粘贴服务器生成的完整配对码。');
  try {
    const { warehouseId, deviceId, token, origin, migrationTicket } = JSON.parse(Buffer.from(code.slice(5), 'base64url').toString('utf8'));
    if (![warehouseId, deviceId, token, origin].every((value) => typeof value === 'string')) throw new Error('Invalid pairing fields');
    const config = readWarehouseSyncConfig({ WAREHOUSE_SYNC_MODE: 'terminal', WAREHOUSE_SYNC_WAREHOUSE_ID: warehouseId,
      WAREHOUSE_SYNC_DEVICE_ID: deviceId, WAREHOUSE_SYNC_TOKEN: token, WAREHOUSE_SYNC_URL: origin });
    if (typeof migrationTicket === 'string' && /^[a-f0-9]{64}$/.test(migrationTicket)) config.migrationTicket = migrationTicket;
    return config;
  } catch {
    throw failure(400, '配对码无效，请从服务器重新复制。');
  }
}

export async function checkWarehouseConnection(config, { initialize = false, afterOperation = '', history = false, reviewHistory = false, mergeAttempt } = {}) {
  const url = new URL(warehouseSyncBaselinePath, config.destination);
  url.search = new URLSearchParams({ warehouseId: config.warehouseId, deviceId: config.deviceId, afterOperation, reviewVersion: '2' });
  if (initialize) url.searchParams.set('initialize', '1');
  if (initialize) url.searchParams.set('memberBadges', '1');
  if (initialize) url.searchParams.set('memberProfiles', '1');
  if (initialize && history) url.searchParams.set('history', '1');
  if (initialize && history && reviewHistory) url.searchParams.set('historyIndex', '1');
  if (initialize && mergeAttempt) url.searchParams.set('mergeAttempt', mergeAttempt);
  let response;
  try {
    response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(reviewHistory || mergeAttempt ? 30000 : 5000),
      headers: { Authorization: `Bearer ${config.token}`,
        ...(config.migrationTicket ? { 'X-Migration-Ticket': config.migrationTicket } : {}) } });
  } catch {
    throw failure(502, '无法连接服务器。请检查网络、证书和服务器地址。');
  }
  if (!response.ok) {
    await response.body?.cancel();
    if ([401, 403].includes(response.status)) throw failure(400, '服务器未认出这台登记机，请核对配对码。');
    if (response.status === 409) throw failure(409, '服务器找不到这台登记机的同步记录，请检查服务器是否恢复了旧备份。');
    throw failure(502, '服务器未能提供仓库数据，请确认已启用接收登记。');
  }
  const payload = await response.json().catch(() => null);
  if (payload?.version !== 1 || payload.warehouseId !== config.warehouseId || payload.deviceId !== config.deviceId
    || (payload.materialLabels !== undefined && !Array.isArray(payload.materialLabels))
    || !validBadgeDirectory(payload.memberBadges)
    || payload.afterOperation !== afterOperation || !payload.baseline
    || payload.revision !== hash(JSON.stringify([1, afterOperation, payload.baseline])).toString('hex')
    || (initialize && !validSetupBaseline(payload.baseline))) {
    throw failure(502, '服务器返回的数据不支持首次配对，请确认服务器已升级。');
  }
  return payload;
}

export function validSetupBaseline({ members, groups, inventory }) {
  return isRegularBaseline({ members, groups, inventory })
    && members.every((member) => typeof member?.id === 'string' && materialIdPattern.test(member.id)
      && typeof member.username === 'string' && member.username.length > 0 && typeof member.name === 'string'
      && typeof member.group_id === 'string' && [0, 1].includes(member.active));
}

export function queueWarehouseOperation(view, config, user, batch, occurredAt, transactionIds) {
  return queueOperation(view, config, user, { batch }, occurredAt, transactionIds);
}

export function queueWarehouseRegistration(view, config, user, registration, occurredAt, recordId) {
  queueOperation(view, config, user, { registration }, occurredAt, [recordId]);
}

function queueOperation(view, config, user, content, occurredAt, recordIds) {
  if (config?.mode !== 'terminal') return;
  if (view.warehouseSync.isLocalSetupOwner(user.id)) {
    throw failure(403, '请用个人账号、个人码或已绑定的卡登记。本机管理员仅负责设备设置。');
  }
  const lines = operationLines(content);
  if (lines.some(({ kind }) => kind === 'unit') && view.warehouseSync.inventoryUnitSync() === false) {
    throw failure(409, '服务器不支持库存单元同步。本次登记未保存，请移除库存单元后再提交普通耗材。');
  }
  if (content.batch?.counterparty === null && !view.warehouseSync.mixedBatchSync()) {
    throw failure(409, '尚未确认服务器支持多来源或多去向。本次登记未保存，请按来源或去向分单。');
  }
  const head = view.warehouseSync.head();
  if (head?.state === 'pending' && head.review) {
    const locked = new Set(operationLines(JSON.parse(head.payload)).map(({ id }) => id));
    if (lines.some(({ id }) => locked.has(id))) {
      throw failure(409, '这项耗材的核对结果正等待服务器确认。确认后才能再次登记这项耗材。');
    }
  }
  const operationId = randomUUID();
  view.warehouseSync.enqueue({
    operationId, warehouseId: config.warehouseId, deviceId: config.deviceId,
    memberId: user.id, groupId: user.groupId, occurredAt, ...content,
  }, recordIds);
  return operationId;
}

export function normalizeWarehouseRegistration(registration) {
  const { kind, id, input } = registration ?? {};
  if (typeof id !== 'string' || !materialIdPattern.test(id) || !input || typeof input !== 'object') {
    throw failure(400, '请选择已建档的耗材或库存单元。');
  }
  const quantityRegistration = kind === 'quantity' && ['in', 'out'].includes(input.type);
  const unitRegistration = kind === 'unit' && ['in', 'out', 'use'].includes(input.operation);
  if (!quantityRegistration && !unitRegistration) {
    throw failure(400, '补传试点支持已有物品的入库、领用和使用登记。');
  }
  const fields = quantityRegistration ? ['type'] : [
    'operation', 'fromStatusId', 'fromAccessScope', 'fromOwnerUserId', 'fromPositionCode',
    'toStatusId', 'toAccessScope', 'toOwnerUserId', 'toPositionCode',
  ];
  const values = {};
  for (const field of [...fields, 'unit', 'counterparty', 'note']) {
    if (input[field] === undefined) continue;
    if (typeof input[field] !== 'string') throw failure(400, '登记字段格式无效。');
    values[field] = input[field].trim();
  }
  const quantity = Number(input.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) throw failure(400, '请填写有效的数量。');
  return { kind, id: id.toLowerCase(), input: { ...values, quantity } };
}

export function warehouseRegistrationRequestId(header) {
  if (typeof header !== 'string' || !materialIdPattern.test(header)) throw failure(400, '登记编号无效，请重新打开表单。');
  return header.toLowerCase();
}

export function warehouseSyncOverview(view, config, progress) {
  if (config?.mode !== 'terminal') return { enabled: false };
  const counts = { pending: 0, applied: 0, conflict: 0, voided: 0 };
  for (const { state, count } of view.warehouseSync.counts()) counts[state] = count;
  return { enabled: true, ...counts, ...progress, lastSyncAt: view.warehouseSync.lastSyncAt(),
    ...(!view.warehouseSync.accessEpoch() ? { memberAccessPending: true } : {}),
    mixedBatchSync: view.warehouseSync.mixedBatchSync(), inventoryUnitSync: view.warehouseSync.inventoryUnitSync() };
}

export function warehouseSyncStatus(view, config, progress) {
  const overview = warehouseSyncOverview(view, config, progress);
  if (!overview.enabled) return overview;
  const head = view.warehouseSync.head();
  const blocked = head?.state === 'conflict'
    ? describeConflict(JSON.parse(head.result), JSON.parse(head.payload), view.warehouseSync)
    : null;
  if (blocked) blocked.decimalReview = view.warehouseSync.canReviewDecimals();
  if (blocked && !view.warehouseSync.canReviewAdjustments()) {
    blocked.canReduce = false;
    blocked.canVoid = false;
  }
  return { ...overview, warehouseId: config.warehouseId, deviceId: config.deviceId, blocked,
    awaitingReview: head?.state === 'pending' && Boolean(head.review) };
}

export function retryWarehouseConflict(view, config, input, actor, validateCorrection) {
  if (config?.mode !== 'terminal') throw failure(404, '仓库补传未启用。');
  const head = view.warehouseSync.head();
  const receipt = head?.result && JSON.parse(head.result);
  const note = typeof input?.note === 'string' ? input.note.trim() : '';
  if (!note || note.length > 200) throw failure(400, '请填写 200 字以内的核对说明。');
  if (head?.state !== 'conflict' || head.operationId !== input.operationId || (receipt?.attempt ?? 0) !== input.attempt) {
    throw failure(409, '该登记状态已变化，请刷新同步详情。');
  }
  const action = input.action ?? 'retry';
  if (!['retry', 'reduce', 'void'].includes(action)) throw failure(400, '请选择复核操作。');
  const attempt = (receipt.attempt ?? 0) + 1;
  let review;
  if (action !== 'retry') {
    if (!view.warehouseSync.canReviewAdjustments()) throw failure(409, '请先连接支持调减和作废的新版服务器。');
    const operation = JSON.parse(head.payload);
    review = normalizeWarehouseReview({ action, quantity: input.quantity, note, reviewerId: actor.id,
      reviewerName: actor.name, reviewedAt: new Date().toISOString() }, operation);
    if (action === 'reduce' && !view.warehouseSync.canReviewDecimals() && Number(review.quantity.toFixed(3)) !== review.quantity) {
      throw failure(400, '此服务器仅支持三位小数。请升级服务器后点击“测试连接”，再核对原单。');
    }
    validateCorrection(head, operation, review);
    const group = view.readGroup(actor.groupId);
    view.warehouseSync.saveReview(head.operationId, attempt, {
      ...review, localGroup: { id: group?.id ?? '', name: group?.name ?? '' },
    });
  }
  view.warehouseSync.retryConflict(head.operationId);
  return { receipt, note, action, attempt, review };
}

function reviewOptions(operation) {
  const lines = operationLines(operation);
  return { canVoid: lines.every(({ kind }) => kind === 'material'),
    canReduce: lines.length === 1 && lines[0].kind === 'material' };
}

function normalizeWarehouseReview(input, operation) {
  const { action, quantity, note, reviewerId, reviewerName, reviewedAt } = input ?? {};
  const options = reviewOptions(operation);
  if ((action !== 'void' && action !== 'reduce') || (action === 'void' && !options.canVoid)
    || (action === 'reduce' && !options.canReduce)) throw failure(400, '此登记类型不支持所选复核操作。');
  if (action === 'reduce' && reductionDifference(operationLines(operation)[0].quantity, quantity) === null) {
    throw failure(400, '复核数量须大于 0、小于原登记数量，且差额能精确记录。');
  }
  if (typeof note !== 'string' || !note.trim() || note.length > 200 || !materialIdPattern.test(reviewerId ?? '')
    || typeof reviewerName !== 'string' || !reviewerName.trim() || reviewerName.length > 200
    || typeof reviewedAt !== 'string' || !Number.isFinite(Date.parse(reviewedAt))) throw failure(400, '复核记录格式无效。');
  return { action, ...(action === 'reduce' ? { quantity } : {}), note: note.trim(), reviewerId, reviewerName, reviewedAt };
}

export function reviewedWarehouseContent({ batch, registration, review }) {
  if (review?.action !== 'reduce') return { batch, registration };
  return batch ? { batch: { ...batch, lines: [{ ...batch.lines[0], quantity: review.quantity }] }, registration: null }
    : { batch: null, registration: { ...registration, input: { ...registration.input, quantity: review.quantity } } };
}

function describeConflict(receipt, operation, sync) {
  const items = operationLines(operation);
  const labels = sync.conflictLabels(items);
  const entries = validConflictBalances(receipt.balances, operation) ? receipt.balances ?? [] : [];
  const balances = new Map(entries.map(({ id, quantity }) => [id, quantity]));
  const lines = items.map((line, index) => {
    const { name, unit, label } = labels[index];
    return {
      name: name ? [name, label].filter(Boolean).join(' · ') : line.id,
      unit: unit ?? '', quantity: line.quantity, balance: balances.get(line.id),
    };
  });
  const direction = operation.batch?.type ?? operation.registration.input.type ?? operation.registration.input.operation;
  return { ...receipt, balances: entries, occurredAt: operation.occurredAt, direction, itemCount: lines.length, lines, ...reviewOptions(operation) };
}


export function authorizeWarehouseUpload(config, header) {
  if (config?.mode !== 'receiver') throw failure(404, '仓库补传未启用。');
  if (typeof header !== 'string' || !timingSafeEqual(hash(header), hash(`Bearer ${config.token}`))) {
    throw failure(401, '登记机凭证无效。');
  }
}

// One successful, non-initializing revision per read connection. No member
// names, credentials or inventory data are cached here.
const idleRevisions = new WeakMap();

export function getWarehouseBaseline(view, config, query) {
  const afterOperation = warehouseBaselineCursor(config, query);
  const sync = view.warehouseSync;
  const initialize = query.get('initialize') === '1';
  const accounts = initialize || query.get('accounts') === '1';
  // Sample before the snapshot: an intervening commit may cause one redundant
  // read, but can never mark a stale snapshot as newer than it is.
  const version = initialize ? undefined : sync.dataVersion?.();
  const last = idleRevisions.get(sync);
  if (Number.isInteger(version) && last?.version === version && last.accounts === accounts
      && last.deviceId === config.deviceId && last.warehouseId === config.warehouseId
      && last.afterOperation === afterOperation && last.revision === query.get('revision')) {
    return { ...baselineHeader(config, query, afterOperation, last.revision, true), baseline: null };
  }
  const result = warehouseBaselineEnvelope(config, query, afterOperation,
    sync.readBaseline(config.deviceId, afterOperation, accounts), { inventoryUnitSync: true });
  // Only reviewed merges create label bindings. Supply them on new pairing
  // and recovery, not on every stock or directory refresh.
  if (initialize) {
    const labels = sync.materialLabels?.();
    if (labels?.length) result.materialLabels = labels;
  }
  // Read the receipt on the same synchronous pass as the first snapshot.
  // An older backup may still know the device but not the committed batch.
  if (initialize && query.has('mergeAttempt')) {
    const attempt = query.get('mergeAttempt');
    const record = isId(attempt) && sync.mergeAttempt?.(attempt);
    const receipt = record && !record.cancelled && sync.mergeReceipt(record.digest);
    if (!receipt) throw failure(409, '服务器快照缺少合并回执，未更改本机库存。');
    result.merge = { attempt, scope: record.scope, receipt };
  }
  if (initialize && query.get('history') === '1') {
    if (query.get('historyIndex') === '1' && sync.historyEvidence) {
      const { historyProof, historyIndex } = sync.historyEvidence();
      result.historyProof = historyProof;
      result.historyIndex = historyIndex;
    } else if (sync.historyProof) result.historyProof = sync.historyProof();
  }
  if (Number.isInteger(version)) {
    idleRevisions.set(sync, {
      version, accounts, deviceId: config.deviceId, warehouseId: config.warehouseId, afterOperation, revision: result.revision,
    });
  }
  return result;
}

export function warehouseBaselineCursor(config, query) {
  if (query.get('warehouseId') !== config.warehouseId || query.get('deviceId') !== config.deviceId) {
    throw failure(403, '登记机与接收端的仓库不匹配。');
  }
  const afterOperation = query.get('afterOperation') ?? '';
  if (afterOperation && !materialIdPattern.test(afterOperation)) throw failure(400, '登记编号无效。');
  return afterOperation;
}

// One optional wire image per pairing. Never reconstruct it from terminal users:
// local owners and account provisioning differ from the receiver's directory.
const baselineCache = new WeakMap();
const maxCacheBytes = 8 * 1024 * 1024;
// Keep at most one small, verified wire image per bound SQLite database. This is
// disposable acceleration only: no database paths, pairing secrets or sessions.
const maxCheckpointBytes = 1024 * 1024;

function restoreCheckpoint(sync, config, revision) {
  if (!revision || baselineCache.has(config) || !sync.checkpoint) return;
  const encoded = sync.checkpoint();
  if (!encoded || Buffer.byteLength(encoded) > maxCheckpointBytes || hash(encoded).toString('hex') !== revision) return;
  const [version, , baseline] = JSON.parse(encoded);
  if (version === 1 && isRegularBaseline(baseline)) baselineCache.set(config, { revision, baseline });
}

export async function serveWarehouseBaseline(view, config, query, withStorageMutation) {
  warehouseBaselineCursor(config, query);
  const regular = query.get('accounts') === '1' && query.get('initialize') !== '1';
  if (regular && query.get('delta') === '1') restoreCheckpoint(view.warehouseSync, config, query.get('revision'));
  const result = getWarehouseBaseline(view, config, query);
  if (regular && result.baseline !== null) {
    const cached = baselineCache.get(config);
    const encoded = cached ? JSON.stringify([1, result.afterOperation, cached.baseline]) : '';
    await withStorageMutation(write => write.warehouseSync.saveCheckpoint(
      Buffer.byteLength(encoded) <= maxCheckpointBytes ? encoded : ''));
  }
  return result;
}

function cacheBaseline(config, revision, baseline, bytes) {
  if (bytes <= maxCacheBytes) baselineCache.set(config, { revision, baseline });
  else baselineCache.delete(config);
}

function baselineHeader(config, query, afterOperation, revision, inventoryUnitSync) {
  const reviewVersion = query.get('reviewVersion') === '2' ? 2 : 1;
  const envelope = { version: 1, reviewVersion, mixedBatchSync: true, warehouseId: config.warehouseId, deviceId: config.deviceId, afterOperation, revision };
  if (typeof inventoryUnitSync === 'boolean') envelope.inventoryUnitSync = inventoryUnitSync;
  return envelope;
}

export function warehouseBaselineEnvelope(config, query, afterOperation, baseline, { inventoryUnitSync } = {}) {
  if (!baseline) throw failure(409, '服务器找不到登记机最近一次的同步记录。');
  const encoded = JSON.stringify([1, afterOperation, baseline]);
  const revision = hash(encoded).toString('hex');
  const envelope = baselineHeader(config, query, afterOperation, revision, inventoryUnitSync);
  if (query.get('initialize') === '1') return { ...envelope, baseline };
  const requested = query.get('revision');
  if (revision === requested) return { ...envelope, baseline: null };
  const previous = baselineCache.get(config);
  const bytes = Buffer.byteLength(encoded);
  cacheBaseline(config, revision, baseline, bytes);
  if (query.get('delta') === '1' && previous?.revision === requested && bytes <= maxCacheBytes) {
    const changes = diffBaseline(previous.baseline, baseline, { sparseMembers: query.get('sparseMembers') === '1' });
    const delta = { version: 1, baseRevision: requested, changes };
    if (Buffer.byteLength(JSON.stringify(delta)) < Buffer.byteLength(JSON.stringify(baseline))) {
      return { ...envelope, delta };
    }
  }
  return { ...envelope, baseline };
}

// Run inside the same write transaction as the revision check. A local movement
// can invalidate a response while the request is in flight.
export function commitWarehouseBaseline(sync, update) {
  if (update.directoryOnly) {
    if (!sync.applyPendingDirectory(update)) return false;
  } else if (!sync.applyBaseline(update)) return false;
  if (update.memberProfiles) sync.saveMemberProfiles(update.binding, publicProfiles(update.memberProfiles));
  if (update.memberBadges) sync.saveBadgeDirectory(update.memberBadges);
  if (update.memberAccess) sync.reconcileLogins(update.memberAccess);
  sync.saveCapabilities(update);
  if (update.directoryOnly) return true;
  if (update.baseline) sync.saveCheckpoint?.(update.checkpoint);
  sync.markSyncSuccess(new Date().toISOString());
  return true;
}

export function createWarehousePull(withStorageMutation) {
  return async (view, config, isCurrent) => {
    const status = await pullWarehouseBaseline(view, config, (update) =>
    // A successful connection test can supersede this pull even while it waits for the writer.
      withStorageMutation((write) => isCurrent() && commitWarehouseBaseline(write.warehouseSync, update)));
    if (status === 'unauthorized') {
      await withStorageMutation(write => isCurrent() && write.warehouseSync.reconcileLogins({}));
    }
    return status;
  };
}

export async function pullWarehouseBaseline(view, config, apply) {
  const afterOperation = view.warehouseSync.lastOperation();
  const directoryOnly = Boolean(view.warehouseSync.head?.() && view.warehouseSync.directoryRevision);
  const revision = directoryOnly ? view.warehouseSync.directoryRevision() : view.warehouseSync.baselineRevision();
  const refreshDirectory = view.warehouseSync.needsMemberDirectoryRefresh();
  const url = new URL(warehouseSyncBaselinePath, config.destination);
  url.search = new URLSearchParams({ warehouseId: config.warehouseId, deviceId: config.deviceId, afterOperation, reviewVersion: '2', accounts: '1' });
  url.searchParams.set('memberAccess', '1');
  url.searchParams.set('memberProfiles', '1');
  url.searchParams.set('memberBadges', '1');
  if (!refreshDirectory) restoreCheckpoint(view.warehouseSync, config, revision);
  const previous = baselineCache.get(config);
  if (!refreshDirectory) {
    url.searchParams.set('revision', revision);
    if (previous?.revision === revision) {
      url.searchParams.set('delta', '1');
      url.searchParams.set('sparseMembers', '1');
    }
  }
  let payload;
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { Authorization: `Bearer ${config.token}` } });
    if (!response.ok) return failedExchange(response);
    payload = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) return 'attention';
    return 'unreachable';
  }
  if (payload?.version !== 1 || payload.warehouseId !== config.warehouseId || payload.deviceId !== config.deviceId
    || payload.afterOperation !== afterOperation || !validBadgeDirectory(payload.memberBadges)) return 'attention';
  const inventoryUnitSync = readInventoryUnitSync(payload.inventoryUnitSync);
  let baseline = payload.baseline;
  if ('delta' in payload) {
    // A rejected patch must not be requested again on the next attempt.
    baselineCache.set(config, null);
    if (refreshDirectory || 'baseline' in payload || !previous || previous.revision !== revision || payload.delta?.version !== 1
      || payload.delta.baseRevision !== revision || payload.revision === revision) return 'attention';
    baseline = restoreBaseline(previous.baseline, payload.delta.changes);
    if (!baseline) return 'attention';
  }
  const update = {
    afterOperation, expectedRevision: revision, revision: payload.revision, baseline, directoryOnly,
    memberAccess: payload.memberAccess, memberBadges: payload.memberBadges ?? {},
    memberProfiles: payload.memberProfiles, binding: { deviceId: config.deviceId, warehouseId: config.warehouseId },
    reviewVersion: payload.reviewVersion, inventoryUnitSync, mixedBatchSync: payload.mixedBatchSync === true,
    deltaChanges: payload.delta?.changes ?? null, baseBaseline: payload.delta ? previous.baseline : null,
  };
  if (!refreshDirectory && baseline === null && revision && payload.revision === revision) {
    await apply(update);
    return 'online';
  }
  if (!isRegularBaseline(baseline)) return 'attention';
  const encoded = JSON.stringify([1, afterOperation, baseline]);
  if (payload.revision !== hash(encoded).toString('hex')) return 'attention';
  update.checkpoint = Buffer.byteLength(encoded) <= maxCheckpointBytes ? encoded : '';
  const committed = await apply(update);
  if (committed) cacheBaseline(config, payload.revision, baseline, Buffer.byteLength(encoded));
  return 'online';
}

export function parseWarehouseOperation(config, input, resolving = false) {
  const identity = checkWarehouseEnvelope(config, input, resolving, isId);
  const { memberId, groupId, occurredAt } = input;
  const batch = input.batch ? normalizeBatch(input.batch) : null;
  const registration = input.registration ? normalizeWarehouseRegistration(input.registration) : null;
  const actorId = memberId.toLowerCase();
  const actorGroupId = groupId.toLowerCase();
  const content = batch ? { batch } : { registration };
  const review = resolving ? normalizeWarehouseReview(input.review, { batch, registration }) : null;
  const inputHash = hash(JSON.stringify({ actorId, actorGroupId, occurredAt, ...content })).toString('hex');
  return { identity, actorId, actorGroupId, occurredAt, batch, registration, inputHash, review };
}

export function replayWarehouseReceipt({ identity: { attempt, warehouseId, deviceId, operationId }, inputHash, review }, previous) {
  if (previous) {
    if (previous.inputHash !== inputHash) throw failure(409, '该事件编号已对应另一份登记内容。');
    const result = typeof previous.result === 'string' ? JSON.parse(previous.result) : previous.result;
    if (result.warehouseId !== warehouseId || result.deviceId !== deviceId || result.operationId !== operationId) {
      throw failure(409, '原登记回执与当前仓库或设备不一致，请核对登记机绑定。');
    }
    if (result.state === 'applied' || attempt <= (result.attempt ?? 0)) {
      if ((review || result.review) && (attempt !== result.attempt || !sameReview(review, result.review))) {
        throw failure(409, '服务器已记录不同的核对结果。');
      }
      return result;
    }
    if (attempt !== (result.attempt ?? 0) + 1) throw failure(409, '登记核对次数与服务器记录不一致。');
  } else if (attempt !== 0) {
    throw failure(409, '服务器未找到这笔需要核对的登记。');
  }
  return null;
}

// The caller authenticates the pairing and runs this entire use case inside the
// warehouse/tenant write transaction. The adapter must serialize the same receipt
// key, protect concurrent stock writes and roll back only the batch on conflict.
export async function applyWarehouseOperation(repository, operation) {
  const { identity, actorId, actorGroupId, occurredAt, inputHash, review } = operation;
  const { batch, registration } = reviewedWarehouseContent(operation);
  const { deviceId, operationId } = identity;
  const previous = await repository.findReceipt(deviceId, operationId);
  const replay = replayWarehouseReceipt(operation, previous);
  if (replay) return replay;
  let receipt;
  try {
    const recordIds = review?.action === 'void' ? [] : await repository.withBatchSavepoint(async () => {
      const member = await repository.readActiveMember(actorId);
      if (!member || member.groupId !== actorGroupId) throw failure(403, '成员已停用或课题组已变更。');
      const actor = { ...member, role: 'member', isOwner: false };
      if (registration) return [await repository.registerWorkbench(actor, registration, occurredAt)];
      const results = [];
      for (const line of batch.lines) {
        // Storage adapters consume a concrete counterparty for the current line.
        const effective = line.counterparty ? { ...batch, counterparty: line.counterparty } : batch;
        results.push(await repository.registerLine(actor, effective, line, occurredAt));
      }
      return results;
    });
    const records = batch ? { transactionIds: recordIds } : { recordIds };
    receipt = { ...identity, state: 'applied', ...records, processedAt: new Date().toISOString() };
  } catch (error) {
    if (![400, 403, 404, 409].includes(error.statusCode)) throw error;
    const materialIds = operationLines(operation).filter(({ kind }) => kind === 'material').map(({ id }) => id);
    receipt = { ...identity, state: 'conflict', reason: error.message, processedAt: new Date().toISOString(),
      balances: await repository.readConflictBalances(materialIds) };
  }
  if (review) receipt.review = review;
  if (previous) await repository.updateReceipt(deviceId, operationId, receipt);
  else await repository.saveReceipt(deviceId, operationId, inputHash, receipt);
  return receipt;
}

export async function receiveWarehouseOperation(view, config, input, register, registerWorkbench, resolving = false) {
  const operation = parseWarehouseOperation(config, input, resolving);
  return receiveParsedOperation(view, operation, register, registerWorkbench, ids => view.warehouseSync.conflictBalances(ids));
}

// Isolated multi-warehouse receiver. Bindings come from the receiver, never the upload.
function requireReceiverOwner(view, actorId) {
  const actor = view.readActiveUser(actorId);
  if (!actor?.isOwner || actor.role !== 'admin') throw failure(403, '仅系统管理员可以管理仓库登记机。');
}

export function pairWarehouseDevice(view, actorId, { warehouseId, name }, origin) {
  requireReceiverOwner(view, actorId);
  let validatedId;
  try { validatedId = normalizeInstanceId(warehouseId); } catch { /* Return the form error below. */ }
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 64 || !validatedId || warehouseId !== validatedId) {
    throw failure(400, '请选择仓库，填写不超过 64 个字的登记机名称。');
  }
  const config = { ...newWarehouseReceiver(), warehouseId };
  const code = warehousePairingCode(config, origin);
  if (!view.addWarehouseDevice({ warehouseId, deviceId: config.deviceId, name: name.trim(), digest: hash('Bearer ' + config.token) })) {
    throw failure(409, '请确认仓库已分配库存，且没有其他启用中的离线登记机。');
  }
  return code;
}

export function listWarehouseDevices(view, actorId) {
  requireReceiverOwner(view, actorId);
  return view.listWarehouseDevices();
}

export function disableWarehouseDevice(view, actorId, deviceId) {
  requireReceiverOwner(view, actorId);
  if (!isId(deviceId) || !view.disableWarehouseDevice(deviceId)) {
    throw failure(409, '登记机不存在或已停用，请刷新设备列表。');
  }
  return view.listWarehouseDevices();
}

// Keep a bounded set of delta cache keys only. Check the current binding on every request.
const receiverScopes = new WeakMap();
export function authorizeScopedReceiver(view, deviceId, header) {
  const row = isId(deviceId) && view.lookupWarehouseDevice(deviceId);
  if (!row || row.digest?.length !== 32 || typeof header !== 'string' || !timingSafeEqual(hash(header), row.digest)) {
    throw failure(401, '登记机未绑定、已停用或凭证无效。');
  }
  let scopes = receiverScopes.get(view);
  if (!scopes) receiverScopes.set(view, scopes = new Map());
  if (scopes.get(deviceId)?.warehouseId !== row.warehouseId) {
    if (scopes.size >= 8) scopes.delete(scopes.keys().next().value);
    scopes.set(deviceId, { deviceId, warehouseId: row.warehouseId });
  }
  return scopes.get(deviceId);
}

// Never restore the single-receiver checkpoint or expose global history for a scoped device.
export function getScopedWarehouseBaseline(view, header, query) {
  const binding = authorizeScopedReceiver(view, query.get('deviceId'), header);
  const afterOperation = warehouseBaselineCursor(binding, query);
  const initialize = query.get('initialize') === '1';
  if ((initialize && afterOperation) || query.has('history') || query.has('historyIndex') || query.has('mergeAttempt')) {
    throw failure(409, '分仓试点不支持首次迁入或合并库存。');
  }
  const baseline = view.warehouseSync.readScopedBaseline(binding.warehouseId, binding.deviceId, afterOperation, initialize || query.get('accounts') === '1');
  return warehouseBaselineEnvelope(binding, query, afterOperation, baseline, { inventoryUnitSync: false });
}

export async function receiveScopedWarehouseOperation(view, header, input, resolving = false) {
  const binding = authorizeScopedReceiver(view, input?.deviceId, header);
  const operation = parseWarehouseOperation(binding, input, resolving);
  const { warehouseId } = operation.identity;
  if (operationLines(operation).some(line => line.kind !== 'material')) {
    throw failure(409, '分仓试点仅支持按数量登记的耗材。');
  }
  const writers = createWarehouseRegistration({
    async registerQuantity(storage, user, stockInput) {
      const repository = {
        readMaterial: id => storage.readMaterial(id),
        readGroup: id => storage.readGroup(id),
        readBalanceForUpdate: (...args) => storage.readBalanceForUpdate(...args),
        writeWarehouseMovement: movement => storage.writeWarehouseMovement({ ...movement, receiptKey: operation.identity }),
      };
      const plan = await executeWarehouseQuantityRegistration({
        warehouseId, repository, user, input: stockInput, now: new Date(), createId: randomUUID,
      });
      if (!plan.ok) throw failure(plan.reason === 'invalid' ? 400 : 409, plan.error);
      return plan;
    },
  });
  return receiveParsedOperation(view, operation, writers.createWarehouseLineWriter(), writers.registerWarehouseWorkbench,
    ids => view.readWarehouseConflictBalances(warehouseId, ids));
}

function receiveParsedOperation(view, operation, register, registerWorkbench, readConflictBalances) {
  return applyWarehouseOperation({
    findReceipt: (...args) => view.warehouseSync.findReceipt(...args),
    saveReceipt: (...args) => view.warehouseSync.saveReceipt(...args),
    updateReceipt: (...args) => view.warehouseSync.updateReceipt(...args),
    withBatchSavepoint: (apply) => view.warehouseSync.applyBatch(apply),
    readActiveMember: (actorId) => view.readActiveUser(actorId),
    registerLine: (...args) => register(view, ...args),
    registerWorkbench: async (...args) => (await registerWorkbench(view, ...args, { receiptOnly: true })).recordId,
    readConflictBalances,
  }, operation);
}

export async function uploadWarehouseHead(view, config, acknowledge, head = view.warehouseSync.head({ forUpload: true })) {
  if (head?.state !== 'pending') return;
  const attempt = head.result ? (JSON.parse(head.result).attempt ?? 0) + 1 : 0;
  const payload = JSON.parse(head.payload);
  // Only send the protocol fields. The reviewer's local group belongs to the terminal ledger.
  const review = head.review ? normalizeWarehouseReview(JSON.parse(head.review), payload) : null;
  const destination = review ? new URL(warehouseSyncResolvePath, config.destination) : config.destination;
  let receipt;
  try {
    const response = await fetch(destination, {
      method: 'POST', body: JSON.stringify({ ...payload, attempt, ...(review ? { review } : {}) }), redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` },
    });
    if (!response.ok) return failedExchange(response);
    receipt = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) return 'attention';
    // The durable row is the retry, including when the receiver committed before the connection dropped.
    return 'unreachable';
  }
  if (!matchesWarehouseReceipt(receipt, { operationId: head.operationId, warehouseId: config.warehouseId,
    deviceId: config.deviceId, attempt, batch: payload.batch, registration: payload.registration, review }, isId)) return 'attention';
  await acknowledge(head, payload, receipt);
  return 'online';
}
