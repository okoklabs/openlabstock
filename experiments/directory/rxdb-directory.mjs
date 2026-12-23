// Isolated development probe. Use the same authenticated baseline and delta validation
// as a paired terminal. Never write to the stock ledger or persist an extra user DB.
import { randomUUID } from 'node:crypto';
import { createRxDatabase } from 'rxdb';
import { replicateRxCollection } from 'rxdb/plugins/replication';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { pullWarehouseBaseline } from '../../src/server/warehouse-sync.mjs';

const schema = {
  version: 0, primaryKey: 'id', type: 'object',
  properties: {
    id: { type: 'string', maxLength: 36 },
    name: { type: 'string' },
    groupId: { type: 'string' },
    active: { type: 'boolean' },
  },
  required: ['id', 'name', 'groupId', 'active'],
};

export async function openDirectoryReplica(config, {
  batchSize = 100, retryTime = 1000, storage = getRxStorageMemory(),
  name = 'directory' + randomUUID().replaceAll('-', ''), stopAfterFirstBatch = false,
} = {}) {
  const db = await createRxDatabase({
    name, storage, multiInstance: false,
  });
  try {
    const { members } = await db.addCollections({ members: { schema } });
    // Offsets address a transient list of differences, not the server snapshot.
    let page;
    async function handler(checkpoint, limit) {
      let start = checkpoint?.offset ?? 0;
      if (!page || page.revision !== checkpoint?.revision || checkpoint.offset >= page.rows.length) {
        // After a partial restart, compare the full directory against durable rows.
        // Sending the target revision would incorrectly acknowledge missing pages.
        const revision = checkpoint?.complete ? checkpoint.revision : '';
        start = 0;
        const view = { warehouseSync: {
          baselineRevision: () => revision, lastOperation: () => '', needsMemberDirectoryRefresh: () => false,
        } };
        let incoming;
        const status = await pullWarehouseBaseline(view, config, (update) => {
          incoming = update;
          return true;
        });
        if (status !== 'online') throw new Error('Directory pull: ' + (status.connection ?? status));
        if (!incoming.baseline) return { documents: [], checkpoint };
        const previous = new Map((await members.find().exec()).map(doc => [doc.id, doc]));
        const rows = [];
        for (const member of incoming.baseline.members) {
          const { id, name, group_id: groupId } = member;
          const active = member.active === 1;
          const old = previous.get(id);
          if (!old || name !== old.name || groupId !== old.groupId || active !== old.active) {
            rows.push({ id, name, groupId, active, _deleted: false });
          }
          previous.delete(id);
        }
        for (const doc of previous.values()) rows.push({ ...doc.toJSON(), _deleted: true });
        page = { revision: incoming.revision, rows };
      }
      const documents = page.rows.slice(start, start + limit);
      const offset = start + documents.length;
      const next = { revision: page.revision, offset, complete: offset === page.rows.length };
      if (next.complete) page = undefined;
      return { documents, checkpoint: next };
    }
    const state = replicateRxCollection({
      collection: members, replicationIdentifier: 'warehouse-directory',
      pull: {
        batchSize,
        // Model a clean stop at a durable batch boundary, before the next fetch.
        handler: (checkpoint, limit) => stopAfterFirstBatch && checkpoint
          ? Promise.resolve({ documents: [], checkpoint }) : handler(checkpoint, limit),
      },
      live: true, retryTime, waitForLeadership: false,
    });
    return { members, state, close: async () => { await state.cancel(); await db.close(); } };
  } catch (error) {
    await db.close();
    throw error;
  }
}
