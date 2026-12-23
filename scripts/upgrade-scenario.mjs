import assert from 'node:assert/strict';

// Both archive and systemd rehearsals retain the original ledger entry across restarts.
export function createUpgradeScenario(password) {
  let materialId, original;
  const stock = async (api, quantity, count) => {
    const state = await api('bootstrap');
    assert.equal(state.user.isOwner, true);
    assert.equal(state.materials.find(item => item.id === materialId)?.quantity, quantity);
    assert.equal(state.transactionTotal, count);
    assert.deepEqual(state.transactions.find(item => item.id === original.id), original);
  };
  return async (origin, action, requestOrigin = origin) => {
    // A synchronous service switch can leave a pooled socket pointing to the previous process.
    const headers = { Connection: 'close', Origin: requestOrigin, 'Content-Type': 'application/json' };
    const api = async (route, data) => {
      const response = await fetch(origin + '/api/' + route, {
        redirect: 'error', method: data ? 'POST' : 'GET', headers, body: JSON.stringify(data), signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(route + ' returned ' + response.status);
      if (route === 'login') headers.Cookie = response.headers.get('set-cookie').split(';')[0];
      return response.json();
    };
    await api('login', { username: 'admin', password });
    if (action === 'seed') {
      const { material } = await api('materials', { name: 'Upgrade test', category: 'Test', unit: 'pcs', trackingMode: 'quantity' });
      materialId = material.id;
      const { transaction } = await api('transactions', { materialId, type: 'in', quantity: 7, counterparty: 'Supplier' });
      original = (await api('bootstrap')).transactions.find(item => item.id === transaction.id);
      assert.ok(original);
      await stock(api, 7, 1);
    } else if (action === 'withdraw') {
      await stock(api, 7, 1);
      await api('transactions', { materialId, type: 'out', quantity: 2, counterparty: 'Project' });
      await stock(api, 5, 2);
    } else if (action === 'restart') {
      await stock(api, 5, 2);
    } else {
      assert.equal(action, 'rollback');
      await stock(api, 7, 1);
    }
  };
}
