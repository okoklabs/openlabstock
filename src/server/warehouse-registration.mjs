// The caller owns the write transaction. Each batch shares one live inventory
// snapshot for tracked units; ordinary quantities use direct repository writes.
export function createWarehouseRegistration({ registerQuantity, registerInventoryUnit }) {
  function createWarehouseLineWriter() {
    let store;
    return async (view, user, batch, line, occurredAt) => {
      const input = { type: batch.type, quantity: line.quantity, unit: line.unit, counterparty: line.counterparty ?? batch.counterparty, note: batch.note, occurredAt };
      let result;
      if (line.kind === 'material') {
        result = await registerQuantity(view, user, { ...input, materialId: line.id });
      } else {
        const ownerUserId = line.accessScope === 'user' ? user.id : '';
        const selection = batch.type === 'out'
          ? { fromStatusId: line.statusId, fromAccessScope: line.accessScope, fromOwnerUserId: ownerUserId, fromPositionCode: line.positionCode }
          : { toStatusId: line.statusId, toAccessScope: line.accessScope, toOwnerUserId: ownerUserId, toPositionCode: line.positionCode };
        store ??= view.readCurrentInventoryStore();
        result = await registerInventoryUnit(store, user, line.id,
          { ...input, ...selection, operation: batch.type }, { receiptOnly: true });
      }
      if (!result.transaction?.id) throw new Error('Warehouse registration did not produce a transaction');
      return result.transaction.id;
    };
  }

  async function registerWarehouseWorkbench(view, user, { kind, id, input }, occurredAt, options) {
    const payload = kind === 'quantity'
      ? await registerQuantity(view, user, { ...input, materialId: id, occurredAt })
      : await registerInventoryUnit(view.readCurrentInventoryStore(), user, id, { ...input, occurredAt }, options);
    const recordId = payload.transaction?.id ?? payload.inventoryEvent?.id;
    if (!recordId) throw new Error('Warehouse registration did not produce an inventory record');
    return { payload, recordId };
  }

  return { createWarehouseLineWriter, registerWarehouseWorkbench };
}
