import { createHash, createHmac, randomBytes } from 'node:crypto';
import { parseCookies } from './http-input.mjs';
import { requireBadgePassword } from './member-badge.mjs';
import { activeGrant, offlineWindow } from './warehouse-identity.mjs';
import { inventoryTargetFromQrText, materialIdPattern } from '../../packages/core/src/domain/inventory/qr.mjs';

const cookieName = 'openlabstock_warehouse';
const idleMs = 2 * 60_000;
const lifetimeMs = 15 * 60_000;
const maxLines = 50;
const badgePattern = /^OLS1[A-F0-9]{32}$/;
const digest = (value) => createHash('sha256').update(value).digest('hex');
const failure = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function personalCode(key, userId, nonce) {
  return `OLS1${createHmac('sha256', key).update(`warehouse-badge\0${userId}\0${nonce}`).digest('hex').slice(0, 32).toUpperCase()}`;
}

function readableBadge(row, key, userId) {
  if (!row) return { badgeStatus: 'ready' };
  if (row.revoked) return { badgeStatus: 'revoked' };
  if (key && row.nonce) {
    const code = personalCode(key, userId, row.nonce);
    if (digest(code) === row.token_hash) return { badgeStatus: 'active', code };
  }
  return { badgeStatus: 'legacy' };
}

function cardDigest(value) {
  const card = typeof value === 'string' ? value.trim() : '';
  if (!/^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/.test(card) || /^OLS[12][A-F0-9]{32}$/i.test(card)) return '';
  return digest(`warehouse-card\0${card}`);
}

function sessionCookie(token, age) {
  return { 'Set-Cookie': `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/api/warehouse; Max-Age=${age}` };
}

export function createWarehouseTerminal({ sendJson, readJsonBody, getSession, canManageUser, readBadgeKey, checkPassword, checkCardAttempt, createLineWriter, audit, enqueueSync, syncOverview, paired = () => false, labCodes = paired }) {
  const sessions = new Map();

  function badgeOwner(view, hash) {
    if (!labCodes()) return view.findWarehouseBadge(hash)?.user_id;
    if (!paired()) return view.warehouseSync.memberBadgeDirectory()[hash];
    const id = view.warehouseSync.badgeMember(hash);
    return id && !view.warehouseSync.isLocalSetupOwner(id) ? id : undefined;
  }

  function identify(view, request) {
    const token = parseCookies(request.headers.cookie)[cookieName];
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return {};
    const key = digest(token);
    const session = sessions.get(key);
    if (!session) return {};
    const now = Date.now();
    const user = view.readActiveUser(session.userId);
    const badgeIsCurrent = !session.badgeHash || badgeOwner(view, session.badgeHash) === session.userId;
    const cardIsCurrent = !session.cardHash || view.findWarehouseCard(session.cardHash)?.user_id === session.userId;
    const grant = session.stamp && view.warehouseSync.loginFor(session.userId);
    const passwordCurrent = !session.stamp || (activeGrant(grant, now) && session.stamp === grant.stamp);
    if (!user || user.groupId !== session.groupId || !badgeIsCurrent || !cardIsCurrent || !passwordCurrent || now >= Math.min(session.idleUntil, session.expiresAt)) {
      sessions.delete(key);
      return { key };
    }
    return { key, session, user };
  }

  function requireIdentity(view, request, extend = false) {
    const identity = identify(view, request);
    if (!identity.user || request.headers['x-warehouse-session'] !== identity.session.id) {
      throw failure(401, '本次登记已结束，请重新识别。');
    }
    if (extend) identity.session.idleUntil = Math.min(Date.now() + idleMs, identity.session.expiresAt);
    return identity;
  }

  function displayIdentity(view, user, session) {
    return {
      sessionId: session.id, receiptScope: digest('receipt:' + user.id), name: user.name, group: view.readGroup(user.groupId)?.name ?? '',
      expiresInMs: Math.max(0, Math.min(session.idleUntil, session.expiresAt) - Date.now()),
      canExtend: session.idleUntil < session.expiresAt,
    };
  }

  function workbenchUser(view, request) {
    const session = getSession(request);
    return session && view.readActiveUser(session.userId);
  }

  function requireWorkBenchUser(view, request) {
    const actor = workbenchUser(view, request);
    if (!actor) throw failure(403, '请先登录本机工作台。');
    return actor;
  }

  function managedMember(view, actor, userId) {
    if (actor.role !== 'admin') throw failure(403, '只有系统管理员可以管理其他成员的登记凭证。');
    const target = view.readActiveUser(String(userId ?? ''));
    if (!target) throw failure(404, '请选择启用中的成员。');
    if (!canManageUser(actor, target)) throw failure(403, '不能管理该账号的登记凭证。');
    return target;
  }

  async function handle(request, response, url, view) {
    const route = `${request.method} ${url.pathname}`;
    switch (route) {
      case 'GET /api/warehouse/status': {
        // The workbench session is independent of the member scanning items.
        // Only expose which controls to show. Protected routes check the actor again.
        const actor = workbenchUser(view, request);
        const workbench = actor ? (actor.role === 'admin' ? 'admin' : 'signed-in') : null;
        return sendJson(response, 200, { enabled: true, idleMs, workbench, sync: syncOverview(view), ...(labCodes() && { labCodes: true }) });
      }
      case 'GET /api/warehouse/members': {
        const actor = requireWorkBenchUser(view, request);
        if (actor.role !== 'admin') throw failure(403, '请先在工作台以管理员身份登录。');
        const members = view.readWarehouseMembers().filter((user) => canManageUser(actor, user))
          .map(({ id, name, username, groupName, cardBound }) => ({ id, name, username, groupName, cardBound: Boolean(cardBound) }));
        return sendJson(response, 200, { members });
      }
      case 'GET /api/warehouse/credentials': {
        const actor = requireWorkBenchUser(view, request);
        const userId = url.searchParams.get('userId');
        const target = userId === null ? actor : managedMember(view, actor, userId);
        if (labCodes()) return sendJson(response, 200, { name: target.name, labCodes: true, cardBound: view.hasWarehouseCard(target.id) });
        const key = await readBadgeKey();
        const { badgeStatus } = readableBadge(view.readWarehouseBadge(target.id), key, target.id);
        return sendJson(response, 200, { name: target.name, badgeStatus, cardBound: view.hasWarehouseCard(target.id) });
      }
      case 'POST /api/warehouse/badge': {
        const actor = requireWorkBenchUser(view, request);
        if (labCodes()) throw failure(409, '请本人登录实验室网页，在「我的个人码」查看或换发。');
        const input = await readJsonBody(request);
        const action = input?.action;
        if (!['view', 'replace', 'revoke'].includes(action)) throw failure(400, '请选择查看、更换或停用个人码。');
        const target = input.userId === undefined ? actor : managedMember(view, actor, input.userId);
        if (action !== 'view' && target.id === actor.id) requireBadgePassword(actor, input.currentPassword);
        const row = view.readWarehouseBadge(target.id);
        if (action === 'revoke') {
          if (!row) throw failure(409, '此成员还未查看过个人码。');
          if (!row.revoked) {
            view.revokeWarehouseBadge(target.id);
            await audit(request, actor, target, 'badge_revoke');
          }
          return sendJson(response, 200, { badgeStatus: 'revoked' });
        }
        if (action === 'view' && row) {
          return sendJson(response, 200, readableBadge(row, await readBadgeKey(), target.id));
        }
        const key = await readBadgeKey(true);
        const nonce = randomBytes(16).toString('hex');
        const code = personalCode(key, target.id, nonce);
        view.setWarehouseBadge(target.id, digest(code), nonce);
        await audit(request, actor, target, action === 'replace' && row ? 'badge_replace' : 'badge_create');
        return sendJson(response, 200, { badgeStatus: 'active', code });
      }
      case 'POST /api/warehouse/card': {
        const actor = requireWorkBenchUser(view, request);
        const input = await readJsonBody(request);
        const unbind = input?.action === 'unbind';
        if (!unbind && input?.action !== 'bind') throw failure(400, '请选择绑定或解绑卡片。');
        const target = managedMember(view, actor, input.userId);
        if (unbind) {
          view.removeWarehouseCard(target.id);
        } else {
          const cardHash = cardDigest(input.card);
          if (!cardHash) throw failure(400, '无法识别卡号。请检查读卡器的键盘输出。');
          const owner = view.findWarehouseCard(cardHash);
          if (owner && owner.user_id !== target.id) throw failure(409, '这张卡已绑定其他成员，请核对并先解除原绑定。');
          view.setWarehouseCard(target.id, cardHash);
        }
        await audit(request, actor, target, unbind ? 'card_unbind' : 'card_bind');
        return sendJson(response, 200, { cardBound: !unbind });
      }
      case 'POST /api/warehouse/identify': {
        const previous = identify(view, request);
        if (previous.key) sessions.delete(previous.key);
        const input = await readJsonBody(request);
        const badge = typeof input?.code === 'string' ? input.code.trim().toUpperCase() : '';
        if (labCodes() && badgePattern.test(badge)) {
          return sendJson(response, 401, { error: '这张旧码已停用。请在实验室网页打开「我的个人码」。也可以刷卡或输入账号密码登记。' }, sessionCookie('', 0));
        }
        const teamBadge = labCodes() && /^OLS2[A-F0-9]{32}$/.test(badge);
        const badgeHash = teamBadge || badgePattern.test(badge) ? digest(badge) : '';
        const cardHash = badgeHash ? '' : cardDigest(input?.code);
        let user;
        if (typeof input?.code === 'string') {
          if (badgeHash) {
            const memberId = badgeOwner(view, badgeHash);
            user = memberId && view.readActiveUser(memberId);
          } else {
            const finishAttempt = checkCardAttempt(request);
            const match = cardHash && view.findWarehouseCard(cardHash);
            user = match && view.readActiveUser(match.user_id);
            finishAttempt(Boolean(user));
          }
        } else {
          user = checkPassword(view, request, input);
        }
        if (!user) return sendJson(response, 401, { error: teamBadge
          ? '请使用网页「我的个人码」里的最新二维码。刚换过码或恢复过数据时，请让登记机联网同步后再试。'
          : '个人码、卡片或账号密码无法识别，请重试。' }, sessionCookie('', 0));
        const now = Date.now();
        for (const [key, session] of sessions) if (Math.min(session.idleUntil, session.expiresAt) <= now) sessions.delete(key);
        if (sessions.size >= 64) throw failure(429, '登记会话过多，请稍后再试。');
        const token = randomBytes(32).toString('hex');
        const session = { id: randomBytes(16).toString('hex'), userId: user.id, groupId: user.groupId, badgeHash, cardHash, idleUntil: now + idleMs, expiresAt: now + lifetimeMs };
        if (paired() && !badgeHash && !cardHash) {
          const grant = view.warehouseSync.loginFor(user.id);
          session.stamp = grant.stamp;
          session.expiresAt = Math.min(session.expiresAt, grant.checkedAt + offlineWindow);
        }
        sessions.set(digest(token), session);
        return sendJson(response, 200, displayIdentity(view, user, session), sessionCookie(token, lifetimeMs / 1000));
      }
      case 'POST /api/warehouse/end': {
        const { key, session } = identify(view, request);
        if (session && request.headers['x-warehouse-session'] === session.id) {
          sessions.delete(key);
          return sendJson(response, 200, { ok: true }, sessionCookie('', 0));
        }
        return sendJson(response, 200, { ok: true });
      }
      case 'POST /api/warehouse/touch': {
        const { session, user } = requireIdentity(view, request, true);
        return sendJson(response, 200, displayIdentity(view, user, session));
      }
      case 'GET /api/warehouse/items': {
        const { user } = requireIdentity(view, request);
        const code = url.searchParams.get('code');
        const target = code !== null && code.length <= 2048 && inventoryTargetFromQrText(code);
        if (code !== null && !target) throw failure(400, '请扫描耗材或库存单元标签。');
        const query = target ? '' : (url.searchParams.get('q') ?? '').trim().slice(0, 120).toLowerCase();
        const offset = Number(url.searchParams.get('offset') ?? 0);
        if (!Number.isSafeInteger(offset) || offset < 0) throw failure(400, '请重新选择物品。');
        const { items, unsupported, tracked, categories, more } = view.readWarehouseCatalog({
          target: target ? { type: target.type, id: target.id.toLowerCase() } : null, query, userId: user.id,
          categories: !target && url.searchParams.get('browse') === 'categories',
          category: target ? null : url.searchParams.get('category'), offset,
        });
        if (categories) return sendJson(response, 200, { categories });
        if (unsupported) throw failure(409, '服务器不支持库存单元同步，请在库存服务器上登记。');
        if (target && !offset && !tracked && !items.length) throw failure(404, '本机找不到此标签。它可能已归档或属于其他仓库。');
        return sendJson(response, 200, more ? { items, more } : { items });
      }
      case 'GET /api/warehouse/receipt': {
        const { user } = requireIdentity(view, request);
        const requestId = url.searchParams.get('requestId') ?? '';
        if (!materialIdPattern.test(requestId)) throw failure(400, '登记编号无效。');
        const summary = view.readWarehouseReceipt(user.id, requestId.toLowerCase());
        if (!summary) throw failure(404, '本机暂未查到这笔登记。');
        return sendJson(response, 200, summary);
      }
      case 'POST /api/warehouse/register': {
        const { user } = requireIdentity(view, request, true);
        const input = await readJsonBody(request);
        const batch = normalizeBatch(input);
        const hash = digest(JSON.stringify(batch));
        const previous = view.findWarehouseReceipt(user.id, batch.requestId);
        if (previous) {
          if (previous.input_hash !== hash) throw failure(409, '此登记编号已用于不同的清单，请重新开始。');
          const { count, transactionIds, syncQueued } = JSON.parse(previous.result);
          return sendJson(response, 200, { count, transactionIds, syncQueued });
        }
        const register = createLineWriter();
        const transactionIds = [];
        const member = { ...user, role: 'member', isOwner: false };
        const occurredAt = new Date().toISOString();
        for (const line of batch.lines) {
          const transactionId = await register(view, member, batch, line, occurredAt);
          transactionIds.push(transactionId);
        }
        const operationId = enqueueSync(view, user, batch, occurredAt, transactionIds);
        const receipt = { count: transactionIds.length, transactionIds, syncQueued: Boolean(operationId) };
        view.saveWarehouseReceipt(user.id, batch.requestId, hash, JSON.stringify({
          ...receipt, operationId, occurredAt, direction: batch.type,
        }));
        return sendJson(response, 201, receipt);
      }
      default:
        return sendJson(response, 404, { error: '登记终端接口不存在。' });
    }
  }

  return {
    handle,
    clear: () => sessions.clear(),
    clearMember(userId) {
      for (const [key, session] of sessions) if (session.userId === userId) sessions.delete(key);
    },
  };
}

export function normalizeBatch(input) {
  const { requestId, type, counterparty, note = '', lines } = input ?? {};
  if (typeof requestId !== 'string' || !materialIdPattern.test(requestId) || !['in', 'out'].includes(type)) throw failure(400, '登记批次或类型无效。');
  if (!Array.isArray(lines) || !lines.length || lines.length > maxLines) throw failure(400, '一次请登记 1 至 50 项物品。');
  // Mixed batches have no shared value. Older receivers must reject them rather
  // than silently discarding line overrides and writing the wrong destinations.
  const validParty = value => typeof value === 'string' && value.length <= 120 && value.trim() !== '';
  if (counterparty !== null && !validParty(counterparty)) throw failure(400, '请填写来源或去向，最多 120 字。');
  const mixed = counterparty === null || lines.some(line => line?.counterparty !== undefined);
  if (typeof note !== 'string' || note.length > 500) throw failure(400, '备注最多 500 字。');
  const seen = new Set();
  const cleanLines = lines.map((line) => {
    if (!line || typeof line.id !== 'string' || !materialIdPattern.test(line.id) || !['material', 'unit'].includes(line.kind)
      || typeof line.quantity !== 'number' || !Number.isFinite(line.quantity) || line.quantity <= 0) throw failure(400, '请检查物品与数量。');
    const id = line.id.toLowerCase();
    if (seen.has(id)) throw failure(400, '同一标签只登记一行，请调整该行数量。');
    seen.add(id);
    const party = line.counterparty === undefined ? counterparty : line.counterparty;
    if (!validParty(party)) throw failure(400, '请核对每项物品的来源或去向，最多 120 字。');
    const entry = { id, kind: line.kind, quantity: line.quantity, ...(mixed ? { counterparty: party.trim() } : {}) };
    if (line.unit !== undefined) {
      if (typeof line.unit !== 'string' || !line.unit.trim() || line.unit.length > 40) throw failure(400, '请核对物品单位。');
      entry.unit = line.unit.trim();
    }
    if (line.kind === 'material') return entry;
    if (typeof line.statusId !== 'string' || !materialIdPattern.test(line.statusId)
      || typeof line.positionCode !== 'string' || line.positionCode.length > 60
      || !['shared', 'user'].includes(line.accessScope)) throw failure(400, '请选择库存单元状态与范围。');
    return { ...entry, statusId: line.statusId, positionCode: line.positionCode, accessScope: line.accessScope };
  });
  return { requestId: requestId.toLowerCase(), type, counterparty: mixed ? null : counterparty.trim(), note: note.trim(), lines: cleanLines };
}
