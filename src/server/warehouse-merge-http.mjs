import { randomUUID } from 'node:crypto';
import { authorizeWarehouseUpload, readWarehousePairingCode, checkWarehouseConnection } from './warehouse-sync.mjs';
import { compressTransfer, decodeMigration, migrationEncoding, migrationMaxBytes } from './warehouse-migration.mjs';
import { commitReviewedMerge, inspectReviewedMerge, recoverReviewedMerge, sendReviewedMerge } from './warehouse-merge.mjs';

export const mergePath = '/api/warehouse-sync/merge';
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const expired = () => fail(409, '合并请求已失效，请重新核对。');
const scopeFor = config => JSON.stringify([new URL(config.destination).origin, config.warehouseId, config.deviceId]);

function checkScope(config, scope) {
  try {
    const [origin, warehouse, device] = JSON.parse(scope);
    if (scope.length <= 2048 && warehouse === config.warehouseId && device === config.deviceId && new URL(origin).origin === origin
        && scope === JSON.stringify([origin, warehouse, device])) return;
  } catch { /* Not a scope issued by a terminal. */ }
  throw fail(403, '仓库或登记机不匹配。');
}

async function exchange(config, action, payload) {
  const data = JSON.stringify({ action, ...payload });
  if (Buffer.byteLength(data) > migrationMaxBytes) throw fail(413, '合并清单超过 32 MiB。');
  const body = await compressTransfer(data);
  if (body.length > migrationMaxBytes) throw fail(413, '压缩后的清单超过 32 MiB。');
  try {
    const response = await fetch(new URL(mergePath, config.destination), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000), body,
      headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json',
        'Content-Encoding': migrationEncoding },
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) throw fail(409, '服务器未启用合并，请保留本机数据。');
      if (response.status === 413) throw fail(413, '服务器无法接收此大小的清单。');
      throw fail(409, '服务器未确认本次请求，请核对合并状态。');
    }
    // Only identifiers and a receipt can come back, never an inventory dump.
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 4096) throw fail(502, '服务器回复过大，请核对合并状态。');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch (err) {
    if (err.statusCode) throw err;
    throw fail(502, '未收到服务器确认，请检查网络并核对合并状态，不要重复登记。');
  }
}

// One ephemeral inbox per single-device receiver. A durable attempt records
// approval, not the payload or the short-lived permission to commit.
export function createMergeTransport({ mutations, getStorage, getConfig, backupDir, review }) {
  let inbox, outbound, expiry;
  const dependencies = { mutations, getStorage, backupDir };
  function clear() {
    clearTimeout(expiry);
    inbox = undefined;
  }
  function current() {
    if (!inbox || inbox.expires <= Date.now() || inbox.config !== getConfig()
        || inbox.ownerId !== getStorage().readView.warehouseSync.ownerId()) {
      clear();
      return null;
    }
    return inbox;
  }

  function stage(config, batch) {
    checkScope(config, batch?.scope);
    if (current()) throw fail(409, '请先处理服务器上已有的合并请求。');
    const view = getStorage().readView;
    const { digest, rows, labels } = inspectReviewedMerge(view, batch);
    const attempt = randomUUID(), key = randomUUID();
    inbox = { attempt, key, config, digest, rows, labels, batch, ownerId: view.warehouseSync.ownerId(),
      scope: batch.scope, expires: Date.now() + 600000 };
    expiry = setTimeout(clear, 600000);
    expiry.unref();
    return { digest, attempt, key };
  }

  async function decide(input, requireOwner) {
    return mutations.withStorageMutation(view => {
      requireOwner(view);
      const item = current();
      if (!item || item.attempt !== input.attempt || item.digest !== input.confirmation) throw expired();
      if (input.action === 'merge-reject') {
        if (item.approved) view.warehouseSync.cancelMerge(item.attempt);
        clear();
        return { rejected: true };
      }
      if (input.action !== 'merge-approve' || item.approved) throw expired();
      inspectReviewedMerge(view, item.batch);
      view.warehouseSync.approveMerge(item.attempt, item.digest, item.scope);
      return { approved: true };
    }, () => {
      if (input.action === 'merge-approve' && inbox?.attempt === input.attempt) inbox.approved = true;
    });
  }

  function inspect(input) {
    const item = current();
    if (!item) return { request: null };
    const { attempt, digest, expires, rows, labels, approved, scope } = item;
    const page = input.page ?? 1;
    if (!Number.isSafeInteger(page) || page < 1 || (page - 1) * 20 >= Math.max(rows.length, labels.length)
        || (page > 1 && input.attempt !== attempt)) throw expired();
    return { request: { attempt, digest, scope, expires, approved: Boolean(approved),
      labelTotal: labels.length, labels: labels.slice((page - 1) * 20, page * 20),
      total: rows.length, rows: rows.slice((page - 1) * 20, page * 20) } };
  }

  async function receive(request, readBinaryBody) {
    const config = getConfig();
    authorizeWarehouseUpload(config, request.headers.authorization);
    if (request.headers['content-encoding'] !== migrationEncoding) throw fail(415, '请使用压缩的合并清单。');
    const message = await decodeMigration(await readBinaryBody(request, migrationMaxBytes));
    if (!message || config !== getConfig()) throw expired();
    const { action, digest, attempt, scope, key } = message;
    if (action === 'stage') return stage(config, message.batch);
    checkScope(config, scope);
    if (typeof attempt !== 'string' || attempt.length !== 36 || typeof digest !== 'string'
        || !/^[0-9a-f]{64}$/.test(digest)) throw expired();

    if (action === 'lookup' || action === 'cancel') {
      // Serialize with both phases of the receiver commit. If cancellation
      // wins between backup and commit, the second grant check must fail.
      return mutations.withStorageMutation(({ warehouseSync: sync }) => {
        const record = sync.mergeAttempt(attempt);
        if (!record || record.digest !== digest || record.scope !== scope) throw expired();
        const receipt = sync.mergeReceipt(digest);
        if (receipt) return receipt;
        if (record.cancelled) return { cancelled: true, attempt, digest };
        if (action !== 'cancel') return { pending: true };
        if (current()?.attempt === attempt) clear();
        sync.cancelMerge(attempt);
        return { cancelled: true, attempt, digest };
      });
    }

    const item = current();
    if (action === 'status') {
      if (!item || item.attempt !== attempt || item.digest !== digest || item.key !== key || item.scope !== scope) {
        return { state: 'closed' };
      }
      return { state: item.approved ? 'approved' : 'waiting' };
    }
    function grant() {
      if (!item?.approved || current() !== item || item.digest !== digest || item.attempt !== attempt
          || item.key !== key || item.scope !== scope || !key) throw expired();
      const record = getStorage().readView.warehouseSync.mergeAttempt(attempt);
      if (!record || record.cancelled || record.digest !== digest || record.scope !== scope) throw expired();
      return item;
    }
    grant();
    if (action === 'ready') return { ready: true, attempt, digest };
    if (action !== 'commit') throw expired();
    const result = await commitReviewedMerge(item.batch, { ...dependencies, authorize: grant });
    if (current() === item) clear();
    return result;
  }

  async function settings(mode, input, session, requireOwner, pairing) {
    const view = getStorage().readView;
    const { action, confirmation } = input;
    requireOwner(view);
    if (mode === 'receiver') {
      if (action === 'merge-inbox') return inspect(input);
      return decide(input, requireOwner);
    }
    const config = readWarehousePairingCode(input.code);
    delete config.migrationTicket;
    const scope = scopeFor(config);
    const authorize = () => {
      requireOwner(getStorage().readView);
      if (getConfig() || getStorage().readView !== view) throw expired();
      return view.warehouseSync.ownerId();
    };
    authorize();
    async function preparePairing(pending, receipt) {
      const remote = await checkWarehouseConnection(config, { initialize: true, mergeAttempt: pending.attempt });
      const proof = remote.merge;
      const labels = new Map();
      for (const pair of remote.materialLabels ?? []) {
        if (!Array.isArray(pair) || pair.length !== 2 || labels.has(pair[0])) throw expired();
        labels.set(pair[0], pair[1]);
      }
      if (proof?.attempt !== pending.attempt || proof.scope !== scope
          || !pending.labels || pending.labels.some(([label, id]) => labels.get(label) !== id)
          || proof.receipt?.digest !== receipt.digest || proof.receipt.count !== receipt.count
          || proof.receipt.occurredAt !== receipt.occurredAt) {
        throw fail(409, '服务器库存与本次合并回执不符，已保留本机数据。');
      }
      authorize();
      return pairing(config, remote, receipt);
    }
    if (action === 'merge-recover' || action === 'merge-cancel') {
      const cancel = action === 'merge-cancel';
      return recoverReviewedMerge({ ...dependencies, authorize, scope, cancel, preparePairing,
        lookup: (digest, attempt) => {
          if (!attempt || (cancel && confirmation !== digest)) throw expired();
          return exchange(config, cancel ? 'cancel' : 'lookup', { scope, attempt, digest });
        } });
    }
    if (view.warehouseSync.pendingMerge()) throw fail(409, '请先核对上次合并的回执。');
    const readRemote = async () => {
      const remote = await checkWarehouseConnection(config, { initialize: true, history: true, reviewHistory: true });
      if (remote.reviewedMerge !== 1) throw fail(409, '此服务器尚未开放合并。');
      return { baseline: remote.baseline, proof: remote.historyProof, index: remote.historyIndex, scope };
    };

    if (action === 'merge-propose') {
      const remote = await readRemote();
      authorize();
      const { batch, digest } = review.prepare(input, session, { ...remote, sync: view.warehouseSync });
      const reply = await exchange(config, 'stage', { batch });
      if (reply?.digest !== digest || typeof reply.attempt !== 'string' || reply.attempt.length !== 36
          || typeof reply.key !== 'string' || reply.key.length !== 36) throw expired();
      authorize();
      outbound = { scope, digest, attempt: reply.attempt, key: reply.key, estimateId: input.estimateId,
        planId: input.planId, count: batch.transactions.length };
      return { digest, attempt: reply.attempt, count: batch.transactions.length };
    }

    const transfer = outbound;
    if (!['merge-submit', 'merge-status'].includes(action) || !transfer || transfer.scope !== scope || transfer.digest !== confirmation
        || transfer.attempt !== input.attempt || transfer.estimateId !== input.estimateId
        || transfer.planId !== input.planId || !review.ownsSelection(transfer, session)) throw expired();
    const { digest, attempt, key } = transfer;
    const message = { digest, attempt, scope, key };
    if (action === 'merge-status') {
      const result = await exchange(config, 'status', message);
      if (result.state === 'closed' && outbound === transfer) outbound = undefined;
      return result;
    }
    const ready = await exchange(config, 'ready', message);
    if (!ready?.ready || ready.attempt !== attempt || ready.digest !== digest) throw expired();
    return sendReviewedMerge({ review, selection: input, session, confirmation, attempt }, {
      ...dependencies, authorize, readRemote, preparePairing, send: () => exchange(config, 'commit', message),
    });
  }
  function proposal(session) {
    if (!outbound || !review.ownsSelection(outbound, session)) return null;
    const { planId, estimateId, digest, attempt, count, scope } = outbound;
    return { planId, estimateId, digest, attempt, count, origin: JSON.parse(scope)[0] };
  }
  return { settings, receive, proposal };
}
