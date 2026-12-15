// Each collection is in server order. Replace one contiguous range per changed
// collection, so inserts and deletes also work with composite balance keys.
const inventory = ['materials', 'inventory_statuses', 'inventory_units', 'inventory_unit_balances'];
const collections = ['groups', 'members', ...inventory];
const rowsOf = (snapshot, key) => inventory.includes(key) ? snapshot?.inventory?.[key] : snapshot?.[key];

export function isRegularBaseline(snapshot) {
  return collections.every((key) => Array.isArray(rowsOf(snapshot, key)))
    && snapshot.members.every((row) => row && Object.keys(row).every((key) => ['id', 'name', 'group_id', 'active'].includes(key)));
}

export function diffBaseline(base, next) {
  const changes = {};
  for (const key of collections) {
    const from = rowsOf(base, key);
    const to = rowsOf(next, key);
    const limit = Math.min(from.length, to.length);
    let start = 0;
    while (start < limit && JSON.stringify(from[start]) === JSON.stringify(to[start])) start++;
    if (start === from.length && start === to.length) continue;
    let tail = 0;
    while (tail < limit - start && JSON.stringify(from.at(-1 - tail)) === JSON.stringify(to.at(-1 - tail))) tail++;
    changes[key] = { start, remove: from.length - start - tail, rows: to.slice(start, to.length - tail) };
  }
  return changes;
}

export function restoreBaseline(base, changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return null;
  const result = { ...base, inventory: { ...base.inventory } };
  for (const [key, edit] of Object.entries(changes)) {
    if (!collections.includes(key)) return null;
    const from = rowsOf(base, key);
    const { start, remove, rows } = edit ?? {};
    if (!Number.isSafeInteger(start) || start < 0 || start > from.length
      || !Number.isSafeInteger(remove) || remove < 0 || remove > from.length - start
      || !Array.isArray(rows)) return null;
    const target = inventory.includes(key) ? result.inventory : result;
    target[key] = from.slice(0, start).concat(rows, from.slice(start + remove));
  }
  return result;
}
