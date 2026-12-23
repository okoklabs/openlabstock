import { encodeRecordCursor, recordPageOptions } from '../../packages/contracts/src/records/page-query.mjs';

function response(statusCode, body) {
  return { statusCode, body };
}

export function readTransactionsResponse({
  url,
  session,
  view,
  canViewAllTransactions,
  formatExportSnapshot,
  warehouseNames,
}) {
  const selected = url.searchParams.getAll('warehouseId');
  const warehouseId = selected[0];
  if (selected.length && (!warehouseNames || selected.length !== 1 ||
      !['page', 'export'].includes(url.searchParams.get('mode')) ||
      (warehouseId !== '~' && !Object.hasOwn(warehouseNames, warehouseId)))) {
    return response(400, { error: '仓库筛选无效，请重新选择仓库。' });
  }
  const scope = warehouseId ? { warehouseId } : {};
  if (url.searchParams.get('mode') === 'export') {
    const { store, exportedAt } = view.readStoreSnapshot();
    const user = store.users.find((candidate) => candidate.id === session.userId && candidate.active);
    if (!user) return response(401, { error: '账号已停用' });
    let filter;
    try {
      filter = recordPageOptions(url, {
        userId: user.id,
        canViewAll: canViewAllTransactions(user),
      });
    } catch (error) {
      return response(error.statusCode ?? 400, { error: error.message });
    }
    return response(200, formatExportSnapshot(store, user, exportedAt, { ...filter, ...scope }));
  }

  const user = view.readActiveUser(session.userId);
  if (!user) return response(401, { error: '账号已停用' });

  if (url.searchParams.get('mode') === 'page') {
    const page = view.queryRecordPage({ ...scope, ...recordPageOptions(url, {
      userId: user.id,
      canViewAll: canViewAllTransactions(user),
    }) });
    return response(200, {
      items: page.items,
      total: page.total,
      hasMore: page.hasMore,
      nextCursor: encodeRecordCursor(page.nextCursor),
    });
  }

  const query = canViewAllTransactions(user) ? {} : { userId: user.id };
  const transactions = view.queryTransactions(query);
  const body = { transactions, total: transactions.length };
  if (url.searchParams.get('includeInventoryEvents') === '1') {
    body.inventoryEvents = view.queryInventoryEvents(query);
    body.eventTotal = body.inventoryEvents.length;
  }
  return response(200, body);
}
