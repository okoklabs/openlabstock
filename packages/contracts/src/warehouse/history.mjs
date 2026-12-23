import { createHash } from 'node:crypto';
import { ledgerColumns } from './migration.mjs';

// Only on explicit first-pair review. At most ~4.1 MiB of JSON; normal pulls
// never carry an index. Neither a matching row nor the index authorizes writes.
export const historyReviewLimit = 32768;
const tables = Object.entries(ledgerColumns).map(([table, columns]) => [table, columns.split(',')]);
const hash = value => createHash('sha256').update(value).digest('hex');
const keyOf = (table, row) => hash(table + ':' + row.id);
const encode = (columns, row) => JSON.stringify(row, columns);

// Readers supply rows in id order, using the same projection on both stores.
export function historyEvidence(readRows, includeIndex = false) {
  const digest = createHash('sha256');
  let index = includeIndex ? [] : undefined;
  for (const [table, columns] of tables) {
    digest.update(table);
    for (const row of readRows(table)) {
      const encoded = encode(columns, row);
      digest.update(encoded);
      if (index?.length === historyReviewLimit) index = null;
      if (index) index.push(keyOf(table, row) + hash(encoded));
    }
  }
  return { historyProof: digest.digest('hex'), ...(includeIndex ? { historyIndex: index } : {}) };
}

export function compareHistory(readRows, index, onLocal) {
  if (index === null) return { state: 'limit' };
  if (!Array.isArray(index) || index.length > historyReviewLimit) return { state: 'unavailable' };
  const remaining = new Map();
  for (const entry of index) {
    if (typeof entry !== 'string' || !/^[a-f0-9]{128}$/.test(entry)) return { state: 'unavailable' };
    const key = entry.slice(0, 64);
    if (remaining.has(key)) return { state: 'unavailable' };
    remaining.set(key, entry.slice(64));
  }
  const examples = [];
  let same = 0, changed = 0;
  for (const [table, columns] of tables) {
    for (const row of readRows(table)) {
      if (same + examples.length === historyReviewLimit) return { state: 'limit' };
      const key = keyOf(table, row);
      const remote = remaining.get(key);
      remaining.delete(key);
      if (remote && remote === hash(encode(columns, row))) {
        same++;
        continue;
      }
      if (remote) changed++;
      const example = {
        name: row.material_name, occurredAt: row.occurred_at, kind: remote ? 'changed' : 'onlyLocal',
        type: row.event_type ?? row.type, quantity: row.quantity, unit: row.unit ?? '',
      };
      if (!remote) onLocal?.(table, row, example);
      examples.push(example);
    }
  }
  examples.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  return { state: 'ready', same, changed, onlyLocal: examples.length - changed, onlyRemote: remaining.size, examples };
}
