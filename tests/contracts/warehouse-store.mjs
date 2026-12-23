export const makeStore = (paired) => ({
  settings: { appName: 'OpenLabStock', labName: 'Test lab', brandIcon: '', alertPreferences: { showOutOfStock: true, showLowStock: true, showExpiry: true } },
  groups: [{ id: 'group-1', name: 'Group', isDefault: true }], tags: [],
  users: [
    { id: 'owner-1', username: 'owner', name: 'Owner', note: '', role: 'admin', groupId: 'group-1', tagIds: [], active: true, salt: 'salt', passwordHash: 'hash', lastLoginAt: null },
    ...(paired ? [] : [{ id: 'member-1', username: 'member', name: 'Member', note: '', role: 'member', groupId: 'group-1', tagIds: [], active: true, salt: 'salt', passwordHash: 'hash', lastLoginAt: null }]),
  ], materials: [], transactions: [], inventoryStatuses: [], inventoryUnits: [], inventoryUnitBalances: [], inventoryEvents: [],
});
