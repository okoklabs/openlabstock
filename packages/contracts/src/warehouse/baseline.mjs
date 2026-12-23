// Keep server order. Inserts, deletes and composite keys use contiguous ranges.
const inventory = ['materials', 'inventory_statuses', 'inventory_units', 'inventory_unit_balances'];
const collections = ['groups', 'members', ...inventory];
const rowsOf = (snapshot, key) => inventory.includes(key) ? snapshot?.inventory?.[key] : snapshot?.[key];

export function isRegularBaseline(snapshot) {
  return collections.every((key) => Array.isArray(rowsOf(snapshot, key)))
    && snapshot.members.every((row) => row && Object.keys(row).every((key) => ['id', 'name', 'group_id', 'active', 'username'].includes(key))
      && (row.username === undefined || (typeof row.username === 'string' && /^[a-zA-Z0-9._-]{3,32}$/.test(row.username))));
}

export function diffBaseline(base, next, { sparseMembers = false } = {}) {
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
    const rows = to.slice(start, to.length - tail);
    // Dispersed renames or status changes need not resend intervening members.
    if (sparseMembers && key === 'members' && from.length === to.length && rows.length > 2
        && rows.every((row, index) => row.id === from[start + index].id)) {
      const changed = rows.filter((row, index) => JSON.stringify(row) !== JSON.stringify(from[start + index]));
      if (changed.length < rows.length) {
        changes.members = { byId: changed };
        continue;
      }
    }
    changes[key] = { start, remove: from.length - start - tail, rows };
  }
  return changes;
}

export function restoreBaseline(base, changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return null;
  const result = { ...base, inventory: { ...base.inventory } };
  for (const [key, edit] of Object.entries(changes)) {
    if (!collections.includes(key)) return null;
    const from = rowsOf(base, key);
    if (key === 'members' && edit && Object.hasOwn(edit, 'byId')) {
      if (Object.keys(edit).length !== 1 || !Array.isArray(edit.byId)
          || !edit.byId.length || edit.byId.length > from.length) return null;
      const replacements = new Map();
      for (const row of edit.byId) {
        if (typeof row?.id !== 'string' || !row.id || replacements.has(row.id)) return null;
        replacements.set(row.id, row);
      }
      result.members = from.map(row => {
        const replacement = replacements.get(row.id);
        replacements.delete(row.id);
        return replacement ?? row;
      });
      if (replacements.size) return null;
      continue;
    }
    const { start, remove, rows } = edit ?? {};
    if (!Number.isSafeInteger(start) || start < 0 || start > from.length
      || !Number.isSafeInteger(remove) || remove < 0 || remove > from.length - start
      || !Array.isArray(rows)) return null;
    const target = inventory.includes(key) ? result.inventory : result;
    target[key] = from.slice(0, start).concat(rows, from.slice(start + remove));
  }
  return result;
}
