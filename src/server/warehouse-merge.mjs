import { createHash, randomUUID } from 'node:crypto';
import { prepareMergePreview } from '../../packages/core/src/application/inventory/merge-preview.mjs';
import { planQuantityRegistration } from '../../packages/core/src/application/inventory/quantity-registration.mjs';
import { checkMigrationBalances } from '../../packages/core/src/domain/inventory/migration.mjs';
import { materialIdPattern } from '../../packages/core/src/domain/inventory/qr.mjs';
import { historyReviewLimit } from '../../packages/contracts/src/warehouse/history.mjs';
import { backupForSync } from './sqlite-mutations.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const failure = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const stale = () => failure(409, '库存、成员或历史流水已变化，请重新核对并试算。');
const version = (baseline, proof) => digest([baseline, proof]);
const isProof = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

const sourceVersion = (sync, baseline = sync.readBaseline('', '', true)) =>
  digest([sync.ownerId(), baseline, sync.historyProof()]);

// data_version is an optimization only, and only for the same read handle.
// Session writes may advance it without affecting the inventory.
export function stillCurrent(sync, source) {
  const hint = sync.dataVersion?.();
  if (Number.isInteger(hint) && source.hints.get(sync) === hint) return true;
  if (sync.head() || sourceVersion(sync) !== source.version) return false;
  source.hints.set(sync, hint);
  return true;
}

// Rebuild from the source database when preparing a transfer. The temporary
// preview keeps no full rows. Local indices are assigned before display sorting.
export function reviewHistory({ sync, baseline, index, proof, scope }, pending, capture) {
  const hint = sync.dataVersion?.();
  const lines = [];
  const ledger = sync.compareHistory(index, (table, row, example) => {
    const { material_id, user_id, group_id, group_name, type, unit, quantity, occurred_at } = row;
    capture?.push(row);
    lines.push({ example, member: row.user_name, counterparty: row.counterparty,
      material_id, user_id, group_id, group_name, type, unit, quantity, occurred_at,
      manual: table === 'transactions' && row.source_type === 'manual' && row.operation === 'stock'
        && !row.inventory_unit_id && !row.correction_of_id });
  });
  if (ledger.state !== 'ready' || ledger.changed || pending || !lines.length) return { ledger };
  const local = sync.readBaseline('', '', true);
  const plan = prepareMergePreview(local, baseline, lines);
  for (const [i, { example, material_id, member, group_name, counterparty }] of lines.entries()) {
    Object.assign(example, { member, group: group_name, counterparty });
    if (plan.canReview(i)) example.localIndex = i;
    else example.reason = plan.reasonFor(material_id);
  }
  // Older receivers can still provide read-only estimates without a bound proof.
  const source = isProof(proof) && scope
    ? { version: sourceVersion(sync, local), hints: new WeakMap([[sync, hint]]) } : null;
  const stamp = source ? digest([scope, source.version, version(baseline, proof), index]) : null;
  return { ledger, plan, stamp, source };
}

// A complete movement review alone says nothing about unused local items or
// directory entries. Never let installing the server snapshot erase them.
function checkCoverage({ sync, baseline }, plan, confirmed) {
  const snapshot = sync.migrationSnapshot();
  checkMigrationBalances(snapshot.baseline, snapshot.history);
  const local = snapshot.baseline;
  const agreed = new Set(confirmed);
  for (const entry of plan.examples) {
    if (!entry.key || !agreed.has(entry.key)) throw failure(409, '请先确认所有档案，包括标为已登记的流水。');
  }
  const materials = new Map(baseline.inventory.materials.map(item => [item.id, item]));
  for (const item of local.inventory.materials) {
    const remote = materials.get(item.id);
    if (item.tracking_mode !== 'quantity' || (remote && (remote.unit !== item.unit
        || remote.tracking_mode !== item.tracking_mode || remote.spec !== item.spec))
        || (!remote && !agreed.has('material:' + item.id))) {
      throw failure(409, '请先核对耗材“' + item.name + '”的档案与库存单元，本机数据已保留。');
    }
  }
  const members = new Set(baseline.members.map(row => row.id));
  const groups = new Set(baseline.groups.map(row => row.name));
  const ownerId = sync.ownerId();
  if (local.members.some(row => row.id !== ownerId && !members.has(row.id) && !agreed.has('member:' + row.id))
      || local.groups.some(row => !groups.has(row.name))) {
    throw failure(409, '还有仅在本机的成员或分组，请先核对档案。');
  }
}

export function prepareReviewedMerge(history, stamp, selection) {
  const rows = [];
  const checked = reviewHistory(history, Boolean(history.sync.head()), rows);
  if (!stamp || checked.stamp !== stamp) throw stale();
  const { confirmed, include, recorded } = selection;
  const result = checked.plan.estimate(confirmed, include, recorded);
  if (!result.included || result.excluded) throw failure(409, '请先核对全部流水，不能只合并部分耗材。');
  checkCoverage(history, checked.plan, confirmed);
  const selected = new Set(include);
  const transactions = [];
  const labels = new Map();
  for (const [index, row] of rows.entries()) {
    const target = checked.plan.targetFor(index);
    if (!target) throw stale();
    // A duplicate movement is skipped, but its physical label still exists.
    if (target.materialId !== row.material_id) labels.set(row.material_id, target.materialId);
    if (!selected.has(index)) continue;
    transactions.push({ id: row.id, ...target, materialName: row.material_name, userName: row.user_name,
      groupName: row.group_name, type: row.type, quantity: row.quantity, unit: row.unit,
      occurredAt: row.occurred_at, counterparty: row.counterparty, note: row.note });
  }
  transactions.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  const batch = { scope: history.scope, stamp, target: version(history.baseline, history.proof), transactions, labels: [...labels] };
  return { batch, digest: digest(batch), source: checked.source.version };
}

// Receiver-side contract. The caller supplies an owner-approved grant, never
// a pairing code or an identity taken from the uploaded rows.
function verifyGrant(view, grant, batch, id) {
  const owner = grant && view.readActiveUser(grant.ownerId);
  if (!owner || owner.role !== 'admin' || view.warehouseSync.ownerId() !== owner.id
      || grant.scope !== batch.scope || grant.digest !== id || !Number.isFinite(grant.expires)
      || grant.expires <= Date.now()) throw failure(403, '请由服务器所有者重新确认本次合并。');
  return owner;
}

function verifyTarget(sync, batch) {
  if (sync.head() || version(sync.readBaseline('', '', true), sync.historyProof()) !== batch.target) throw stale();
}

const transactionKeys = ['id', 'materialId', 'userId', 'groupId', 'materialName', 'userName', 'groupName',
  'type', 'quantity', 'unit', 'occurredAt', 'counterparty', 'note'];

function validateBatch(batch) {
  if (!batch || typeof batch.scope !== 'string' || !batch.scope || !isProof(batch.stamp)
      || !isProof(batch.target) || Object.keys(batch).length !== 5 || !Array.isArray(batch.transactions)
      || !Array.isArray(batch.labels) || batch.labels.length > historyReviewLimit
      || !batch.transactions.length || batch.transactions.length > historyReviewLimit) {
    throw failure(400, '合并清单不完整，请重新核对。');
  }
  const seen = new Set();
  let previous = '';
  for (const row of batch.transactions) {
    if (!row || Object.keys(row).length !== transactionKeys.length
        || transactionKeys.some(key => !Object.hasOwn(row, key) || typeof row[key] !== (key === 'quantity' ? 'number' : 'string'))
        || [row.id, row.materialId, row.userId, row.groupId].some(id => !materialIdPattern.test(id))
        || seen.has(row.id.toLowerCase()) || !row.materialName.trim() || !row.userName.trim()
        || row.materialName.length > 120 || row.userName.length > 120 || row.groupName.length > 120
        || row.note.length > 500 || row.counterparty.length > 120 || row.unit.length > 20
        || !Number.isFinite(Date.parse(row.occurredAt)) || new Date(row.occurredAt).toISOString() !== row.occurredAt
        || row.occurredAt < previous || !Number.isFinite(row.quantity) || row.quantity <= 0) {
      throw failure(400, '合并清单含有重复或无效的流水。');
    }
    seen.add(row.id.toLowerCase());
    previous = row.occurredAt;
  }
}

// Use the normal registration planner against the live transaction. Only the
// links are translated; historical descriptions remain as originally recorded.
function planMovement(view, row, now, material = view.readMaterial(row.materialId)) {
  const user = view.readActiveUser(row.userId);
  const group = view.readGroup(row.groupId);
  if (!material || material.unit !== row.unit || !user || user.groupId !== row.groupId
      || !group || group.name !== row.groupName || view.readTransaction(row.id)) throw stale();
  const plan = planQuantityRegistration({ input: row, materials: [material], user, group, now, createId: () => row.id });
  if (!plan.ok) throw failure(409, plan.error);
  const transaction = { ...plan.transaction, materialName: row.materialName, userName: row.userName,
    note: row.note, counterparty: row.counterparty };
  return { operation: 'quantityTransaction', createdMaterial: false, material: plan.material, transaction };
}

// The receiving owner sees the actual destination accounts and running balances,
// alongside the original historical names. Preview never invokes a writer.
export function inspectReviewedMerge(view, batch) {
  validateBatch(batch);
  verifyTarget(view.warehouseSync, batch);
  const balances = new Map();
  const now = new Date();
  const rows = batch.transactions.map(row => {
    const before = balances.get(row.materialId) ?? view.readMaterial(row.materialId);
    const { material } = planMovement(view, row, now, before);
    balances.set(material.id, material);
    return { ...row, targetMaterial: material.name, targetMember: view.readActiveUser(row.userId).name,
      before: before.quantity, after: material.quantity };
  });
  return { digest: digest(batch), rows, labels: view.warehouseSync.inspectLabels(batch.labels) };
}

export async function commitReviewedMerge(input, { mutations, getStorage, authorize, backupDir }) {
  const batch = structuredClone(input);
  validateBatch(batch);
  const id = digest(batch);
  let backedUp;
  const prior = await mutations.enqueueMutation(async () => {
    const storage = getStorage();
    const view = storage.readView;
    verifyGrant(view, authorize(), batch, id);
    const existing = view.warehouseSync.mergeReceipt(id);
    if (existing) return existing;
    verifyTarget(view.warehouseSync, batch);
    view.warehouseSync.inspectLabels(batch.labels);
    await backupForSync(storage, backupDir);
    backedUp = storage;
  });
  if (prior) return prior;
  return mutations.withStorageMutation(view => {
    if (backedUp.writeView !== view) throw stale();
    const owner = verifyGrant(view, authorize(), batch, id);
    const existing = view.warehouseSync.mergeReceipt(id);
    if (existing) return existing;
    verifyTarget(view.warehouseSync, batch);
    const now = new Date();
    for (const row of batch.transactions) view.writeStore(planMovement(view, row, now));
    const receipt = { digest: id, count: batch.transactions.length, occurredAt: now.toISOString() };
    view.writeStore({ operation: 'warehouseMergeReceipt', receipt, labels: batch.labels });
    view.writeStore({ operation: 'auditLog', log: {
      id: randomUUID(), actorUserId: owner.id, actorName: owner.name, actorRole: owner.role,
      action: 'warehouse.merge', targetType: 'warehouse_sync', targetId: id, requestId: randomUUID(),
      summary: '合并已核对的出入库记录', after: receipt, occurredAt: receipt.occurredAt,
    } });
    return receipt;
  });
}

// Keep the source writer queue until the receiver replies. The transport must
// have a finite timeout. An uncertain reply is not permission to submit again.
export function sendReviewedMerge({ review, selection, session, confirmation, attempt }, {
  mutations, getStorage, authorize, backupDir, readRemote, send, preparePairing,
}) {
  return mutations.withExclusiveWriter(async transaction => {
    const storage = getStorage();
    const sync = storage.readView.warehouseSync;
    function check() {
      const ownerId = authorize();
      if (!ownerId || ownerId !== sync.ownerId() || !storage.readView.readActiveUser(ownerId)) {
        throw failure(403, '请由本机所有者重新核对。');
      }
    }
    check();
    if (sync.pendingMerge()) throw failure(409, '上次合并的回执尚未核对，请勿重复发送。');
    const remote = await readRemote();
    check();
    const { batch, digest: id } = review.prepare(selection, session, { ...remote, sync });
    if (id !== confirmation) throw stale();
    await backupForSync(storage, backupDir);
    check();
    const final = review.prepare(selection, session, { ...remote, sync });
    if (final.digest !== id) throw stale();
    const pending = { digest: id, count: batch.transactions.length, scope: batch.scope, ownerId: sync.ownerId() };
    if (attempt) Object.assign(pending, { attempt, source: final.source, labels: batch.labels });
    await transaction(view => view.writeStore({ operation: 'warehouseMergePending', pending }));
    const receipt = await confirmReceipt(transaction, pending, await send(batch), preparePairing);
    review.clear();
    return receipt;
  });
}

async function confirmReceipt(transaction, pending, reply, preparePairing) {
  if (reply?.digest !== pending.digest || reply.count !== pending.count
      || typeof reply.occurredAt !== 'string' || !Number.isFinite(Date.parse(reply.occurredAt))) {
    throw failure(409, '未收到正确的合并回执，请先核对服务器记录，不要重复登记。');
  }
  const receipt = { digest: pending.digest, count: pending.count, occurredAt: reply.occurredAt };
  if (pending.attempt && !preparePairing) throw failure(409, '请使用原配对码继续同步。');
  const pairing = await preparePairing?.(pending, receipt);
  await transaction(async view => {
    if (pairing) {
      const sync = view.warehouseSync;
      if (sync.pendingMerge()?.attempt !== pending.attempt || sync.binding() || sync.head()
          || sourceVersion(sync) !== pending.source) {
        throw failure(409, '本机数据已变化，未替换库存。请保留备份并核对。');
      }
      await pairing.install(view);
    }
    view.writeStore({ operation: 'warehouseMergeConfirmed', receipt });
  }, pairing?.activate);
  return pairing ? { ...receipt, configured: true } : receipt;
}

// Recovery has no upload capability. An absent receipt is inconclusive: the
// receiver may still be committing, so keep the marker until a verified reply.
export function recoverReviewedMerge({ mutations, getStorage, authorize, scope, lookup, cancel = false, preparePairing }) {
  return mutations.withExclusiveWriter(async transaction => {
    const view = getStorage().readView;
    const pending = view.warehouseSync.pendingMerge();
    const check = () => {
      const ownerId = authorize();
      if (!ownerId || view.warehouseSync.ownerId() !== ownerId || !view.readActiveUser(ownerId)
          || (pending && (ownerId !== pending.ownerId || scope !== pending.scope))) {
        throw failure(403, '请由原所有者连接同一台服务器核对回执。');
      }
    };
    check();
    if (!pending) return null;
    const reply = await lookup(pending.digest, pending.attempt);
    check();
    if (cancel && pending.attempt && reply?.cancelled === true && reply.digest === pending.digest
        && reply.attempt === pending.attempt) {
      await transaction(write => write.writeStore({ operation: 'warehouseMergeCancelled', pending }));
      return { cancelled: true, digest: pending.digest };
    }
    return confirmReceipt(transaction, pending, reply, preparePairing);
  });
}
