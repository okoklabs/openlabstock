import { migrateWarehouseSync } from './warehouse-sync.mjs';

export function createSchema(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      app_name TEXT NOT NULL,
      lab_name TEXT NOT NULL,
      brand_icon TEXT NOT NULL DEFAULT '',
      show_out_of_stock_alerts INTEGER NOT NULL DEFAULT 1 CHECK (show_out_of_stock_alerts IN (0, 1)),
      show_low_stock_alerts INTEGER NOT NULL DEFAULT 1 CHECK (show_low_stock_alerts IN (0, 1)),
      show_expiry_alerts INTEGER NOT NULL DEFAULT 1 CHECK (show_expiry_alerts IN (0, 1))
    ) STRICT;

    CREATE TABLE IF NOT EXISTS groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      is_default INTEGER NOT NULL CHECK (is_default IN (0, 1))
    ) STRICT;

    CREATE UNIQUE INDEX IF NOT EXISTS one_default_group
      ON groups(is_default) WHERE is_default = 1;

    CREATE TABLE IF NOT EXISTS tags (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE
    ) STRICT;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      name TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL CHECK (role IN ('admin', 'inventory', 'member')),
      group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE RESTRICT,
      active INTEGER NOT NULL CHECK (active IN (0, 1)),
      salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      last_login_at TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS materials (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      category TEXT NOT NULL,
      quantity REAL NOT NULL CHECK (quantity >= 0),
      safety_stock REAL NOT NULL CHECK (safety_stock >= 0),
      expiry_warning_days INTEGER NOT NULL DEFAULT 30 CHECK (expiry_warning_days >= 0 AND expiry_warning_days <= 3650),
      unit TEXT NOT NULL,
      spec TEXT NOT NULL DEFAULT '',
      tracking_mode TEXT NOT NULL DEFAULT 'quantity' CHECK (tracking_mode IN ('quantity', 'stateful', 'tracked')),
      position_code_help TEXT NOT NULL DEFAULT '',
      usage_context_help TEXT NOT NULL DEFAULT '',
      storage_location TEXT NOT NULL DEFAULT '',
      material_note TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS inventory_statuses (
      id TEXT PRIMARY KEY,
      material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      usable INTEGER NOT NULL CHECK (usable IN (0, 1)),
      terminal INTEGER NOT NULL CHECK (terminal IN (0, 1)),
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      sort_order INTEGER NOT NULL DEFAULT 0,
      UNIQUE(material_id, code),
      UNIQUE(material_id, name)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS inventory_units (
      id TEXT PRIMARY KEY,
      material_id TEXT NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
      unit_type TEXT NOT NULL CHECK (unit_type IN ('aggregate', 'lot', 'container', 'position')),
      label TEXT NOT NULL DEFAULT '',
      position_code TEXT NOT NULL DEFAULT '',
      capacity REAL NOT NULL DEFAULT 0 CHECK (capacity >= 0),
      expiry_date TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(material_id, label, position_code)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS inventory_unit_balances (
      inventory_unit_id TEXT NOT NULL REFERENCES inventory_units(id) ON DELETE CASCADE,
      status_id TEXT NOT NULL REFERENCES inventory_statuses(id) ON DELETE RESTRICT,
      access_scope TEXT NOT NULL CHECK (access_scope IN ('shared', 'user')),
      owner_user_id TEXT NOT NULL DEFAULT '',
      position_code TEXT NOT NULL DEFAULT '',
      quantity REAL NOT NULL CHECK (quantity > 0),
      PRIMARY KEY (inventory_unit_id, status_id, access_scope, owner_user_id, position_code),
      CHECK ((access_scope = 'shared' AND owner_user_id = '') OR (access_scope = 'user' AND owner_user_id <> ''))
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS inventory_events (
      id TEXT PRIMARY KEY,
      material_id TEXT NOT NULL,
      material_name TEXT NOT NULL,
      inventory_unit_id TEXT NOT NULL,
      inventory_unit_label TEXT NOT NULL DEFAULT '',
      quantity REAL NOT NULL CHECK (quantity > 0),
      event_type TEXT NOT NULL CHECK (event_type IN ('use', 'use_correction', 'state_change', 'access_change', 'transfer', 'dispose', 'adjustment')),
      from_status_id TEXT NOT NULL DEFAULT '',
      from_status_name TEXT NOT NULL DEFAULT '',
      to_status_id TEXT NOT NULL DEFAULT '',
      to_status_name TEXT NOT NULL DEFAULT '',
      from_access_scope TEXT NOT NULL DEFAULT '',
      from_owner_user_id TEXT NOT NULL DEFAULT '',
      from_owner_name TEXT NOT NULL DEFAULT '',
      from_position_code TEXT NOT NULL DEFAULT '',
      to_access_scope TEXT NOT NULL DEFAULT '',
      to_owner_user_id TEXT NOT NULL DEFAULT '',
      to_owner_name TEXT NOT NULL DEFAULT '',
      to_position_code TEXT NOT NULL DEFAULT '',
      user_id TEXT NOT NULL,
      user_name TEXT NOT NULL,
      group_id TEXT NOT NULL DEFAULT '',
      group_name TEXT NOT NULL DEFAULT '',
      counterparty TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      correction_of_id TEXT NOT NULL DEFAULT '',
      occurred_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL CHECK (type IN ('in', 'out')),
      material_id TEXT NOT NULL,
      material_name TEXT NOT NULL,
      quantity REAL NOT NULL CHECK (quantity > 0),
      unit TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_name TEXT NOT NULL,
      group_id TEXT NOT NULL DEFAULT '',
      group_name TEXT NOT NULL DEFAULT '',
      source_type TEXT NOT NULL DEFAULT 'manual' CHECK (source_type IN ('manual', 'inventory_adjustment')),
      counterparty TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      occurred_at TEXT NOT NULL,
      operation TEXT NOT NULL DEFAULT 'stock' CHECK (operation IN ('stock', 'dispose')),
      inventory_unit_id TEXT NOT NULL DEFAULT '',
      inventory_unit_label TEXT NOT NULL DEFAULT '',
      status_id TEXT NOT NULL DEFAULT '',
      status_name TEXT NOT NULL DEFAULT '',
      access_scope TEXT NOT NULL DEFAULT '',
      owner_user_id TEXT NOT NULL DEFAULT '',
      owner_name TEXT NOT NULL DEFAULT '',
      position_code TEXT NOT NULL DEFAULT '',
      correction_of_id TEXT NOT NULL DEFAULT ''
    ) STRICT;

    CREATE INDEX IF NOT EXISTS transactions_occurred_at
      ON transactions(occurred_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS transactions_material_id
      ON transactions(material_id);
    CREATE INDEX IF NOT EXISTS transactions_user_id
      ON transactions(user_id);
    CREATE INDEX IF NOT EXISTS inventory_statuses_material_id
      ON inventory_statuses(material_id, sort_order, name);
    CREATE INDEX IF NOT EXISTS inventory_units_material_id
      ON inventory_units(material_id, active, label, position_code);
    CREATE INDEX IF NOT EXISTS inventory_unit_balances_status_id
      ON inventory_unit_balances(status_id);
    CREATE INDEX IF NOT EXISTS inventory_events_occurred_at
      ON inventory_events(occurred_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS inventory_events_material_id
      ON inventory_events(material_id, occurred_at DESC);

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      actor_user_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      actor_role TEXT NOT NULL CHECK (actor_role IN ('owner', 'admin', 'inventory', 'member', 'system')),
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL DEFAULT '',
      target_name TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL,
      before_json TEXT NOT NULL DEFAULT '',
      after_json TEXT NOT NULL DEFAULT '',
      source_ip TEXT NOT NULL DEFAULT '',
      request_id TEXT NOT NULL,
      occurred_at TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS audit_logs_occurred_at
      ON audit_logs(occurred_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS audit_logs_actor
      ON audit_logs(actor_user_id, occurred_at DESC);
    CREATE INDEX IF NOT EXISTS audit_logs_target
      ON audit_logs(target_type, target_id, occurred_at DESC);

    CREATE TABLE IF NOT EXISTS stocktakes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open', 'completed', 'cancelled')),
      created_by_user_id TEXT NOT NULL,
      created_by_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      completed_by_user_id TEXT NOT NULL DEFAULT '',
      completed_by_name TEXT NOT NULL DEFAULT '',
      completed_at TEXT NOT NULL DEFAULT '',
      cancelled_by_user_id TEXT NOT NULL DEFAULT '',
      cancelled_by_name TEXT NOT NULL DEFAULT '',
      cancelled_at TEXT NOT NULL DEFAULT '',
      cancellation_reason TEXT NOT NULL DEFAULT ''
    ) STRICT;

    CREATE TABLE IF NOT EXISTS stocktake_items (
      id TEXT PRIMARY KEY,
      stocktake_id TEXT NOT NULL REFERENCES stocktakes(id) ON DELETE CASCADE,
      scope_type TEXT NOT NULL CHECK (scope_type IN ('material', 'inventory_unit')),
      material_id TEXT NOT NULL,
      material_name TEXT NOT NULL,
      material_unit TEXT NOT NULL,
      tracking_mode TEXT NOT NULL CHECK (tracking_mode IN ('quantity', 'stateful', 'tracked')),
      inventory_unit_id TEXT NOT NULL DEFAULT '',
      inventory_unit_label TEXT NOT NULL DEFAULT '',
      expected_quantity REAL NOT NULL CHECK (expected_quantity >= 0),
      counted_quantity REAL CHECK (counted_quantity IS NULL OR counted_quantity >= 0),
      reason TEXT NOT NULL DEFAULT '',
      resolution_note TEXT NOT NULL DEFAULT '',
      counted_by_user_id TEXT NOT NULL DEFAULT '',
      counted_by_name TEXT NOT NULL DEFAULT '',
      counted_at TEXT NOT NULL DEFAULT '',
      adjustment_transaction_id TEXT NOT NULL DEFAULT '',
      resolved_at TEXT NOT NULL DEFAULT '',
      UNIQUE(stocktake_id, scope_type, material_id, inventory_unit_id)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS stocktakes_created_at
      ON stocktakes(created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS stocktake_items_stocktake
      ON stocktake_items(stocktake_id, material_name, inventory_unit_label);
    CREATE TABLE IF NOT EXISTS user_tags (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, tag_id)
    ) STRICT, WITHOUT ROWID;

    CREATE INDEX IF NOT EXISTS user_tags_tag_id ON user_tags(tag_id);

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS warehouse_badges (
      user_id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE
    ) STRICT;

    CREATE TABLE IF NOT EXISTS warehouse_receipts (
      user_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      input_hash TEXT NOT NULL,
      result TEXT NOT NULL,
      PRIMARY KEY (user_id, request_id)
    ) STRICT;
  `);
}

import { migrateEquipment } from './sqlite-equipment.mjs';

export function migrateSchema(database, schemaVersion) {
  migrateEquipment(database);
  migrateWarehouseSync(database);
  const badgeColumns = database.prepare('PRAGMA table_info(warehouse_badges)').all();
  if (!badgeColumns.some(({ name }) => name === 'nonce')) {
    database.exec('ALTER TABLE warehouse_badges ADD COLUMN nonce TEXT');
  }
  if (!badgeColumns.some(({ name }) => name === 'revoked')) {
    database.exec('ALTER TABLE warehouse_badges ADD COLUMN revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1))');
  }
  const previousSchemaVersion = Number(database.prepare("SELECT value FROM metadata WHERE key = 'schema_version'").get()?.value ?? 0);
  const usersSql = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get()?.sql ?? '';
  if (!usersSql.includes("'inventory'")) {
    database.exec(`
      CREATE TABLE users_v2 (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL COLLATE NOCASE UNIQUE,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'inventory', 'member')),
        group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE RESTRICT,
        active INTEGER NOT NULL CHECK (active IN (0, 1)),
        salt TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        last_login_at TEXT
      ) STRICT;

      INSERT INTO users_v2 (id, username, name, role, group_id, active, salt, password_hash, last_login_at)
        SELECT id, username, name, role, group_id, active, salt, password_hash, last_login_at FROM users;
      DROP TABLE users;
      ALTER TABLE users_v2 RENAME TO users;
    `);
  }
  const userColumns = database.prepare('PRAGMA table_info(users)').all();
  if (!userColumns.some((column) => column.name === 'note')) {
    database.exec("ALTER TABLE users ADD COLUMN note TEXT NOT NULL DEFAULT ''");
  }
  const settingsColumns = database.prepare('PRAGMA table_info(settings)').all();
  const settingsColumnMigrations = [
    ['show_out_of_stock_alerts', "ALTER TABLE settings ADD COLUMN show_out_of_stock_alerts INTEGER NOT NULL DEFAULT 1 CHECK (show_out_of_stock_alerts IN (0, 1))"],
    ['show_low_stock_alerts', "ALTER TABLE settings ADD COLUMN show_low_stock_alerts INTEGER NOT NULL DEFAULT 1 CHECK (show_low_stock_alerts IN (0, 1))"],
    ['show_expiry_alerts', "ALTER TABLE settings ADD COLUMN show_expiry_alerts INTEGER NOT NULL DEFAULT 1 CHECK (show_expiry_alerts IN (0, 1))"],
  ];
  for (const [columnName, sql] of settingsColumnMigrations) {
    if (!settingsColumns.some((column) => column.name === columnName)) database.exec(sql);
  }
  const materialColumns = database.prepare('PRAGMA table_info(materials)').all();
  if (!materialColumns.some((column) => column.name === 'tracking_mode')) {
    database.exec("ALTER TABLE materials ADD COLUMN tracking_mode TEXT NOT NULL DEFAULT 'quantity' CHECK (tracking_mode IN ('quantity', 'stateful', 'tracked'))");
  }
  if (!materialColumns.some((column) => column.name === 'active')) {
    database.exec('ALTER TABLE materials ADD COLUMN active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))');
  }
  if (!materialColumns.some((column) => column.name === 'position_code_help')) {
    database.exec("ALTER TABLE materials ADD COLUMN position_code_help TEXT NOT NULL DEFAULT ''");
  }
  for (const name of ['storage_location', 'material_note']) {
    if (!materialColumns.some((column) => column.name === name)) {
      database.exec(`ALTER TABLE materials ADD COLUMN ${name} TEXT NOT NULL DEFAULT ''`);
    }
  }
  if (!materialColumns.some((column) => column.name === 'usage_context_help')) {
    database.exec("ALTER TABLE materials ADD COLUMN usage_context_help TEXT NOT NULL DEFAULT ''");
  }
  if (!materialColumns.some((column) => column.name === 'expiry_warning_days')) {
    database.exec('ALTER TABLE materials ADD COLUMN expiry_warning_days INTEGER NOT NULL DEFAULT 30 CHECK (expiry_warning_days >= 0 AND expiry_warning_days <= 3650)');
  }
  const inventoryUnitColumns = database.prepare('PRAGMA table_info(inventory_units)').all();
  if (inventoryUnitColumns.length && !inventoryUnitColumns.some((column) => column.name === 'expiry_date')) {
    database.exec("ALTER TABLE inventory_units ADD COLUMN expiry_date TEXT NOT NULL DEFAULT ''");
  }
  database.exec('CREATE INDEX IF NOT EXISTS inventory_units_expiry_date ON inventory_units(expiry_date, active)');
  const balanceColumns = database.prepare('PRAGMA table_info(inventory_unit_balances)').all();
  if (balanceColumns.length && !balanceColumns.some((column) => column.name === 'position_code')) {
    database.exec(`
      CREATE TABLE inventory_unit_balances_v2 (
        inventory_unit_id TEXT NOT NULL REFERENCES inventory_units(id) ON DELETE CASCADE,
        status_id TEXT NOT NULL REFERENCES inventory_statuses(id) ON DELETE RESTRICT,
        access_scope TEXT NOT NULL CHECK (access_scope IN ('shared', 'user')),
        owner_user_id TEXT NOT NULL DEFAULT '',
        position_code TEXT NOT NULL DEFAULT '',
        quantity REAL NOT NULL CHECK (quantity > 0),
        PRIMARY KEY (inventory_unit_id, status_id, access_scope, owner_user_id, position_code),
        CHECK ((access_scope = 'shared' AND owner_user_id = '') OR (access_scope = 'user' AND owner_user_id <> ''))
      ) STRICT, WITHOUT ROWID;
      INSERT INTO inventory_unit_balances_v2 (inventory_unit_id, status_id, access_scope, owner_user_id, position_code, quantity)
        SELECT inventory_unit_id, status_id, access_scope, owner_user_id, '', quantity FROM inventory_unit_balances;
      DROP TABLE inventory_unit_balances;
      ALTER TABLE inventory_unit_balances_v2 RENAME TO inventory_unit_balances;
      CREATE INDEX inventory_unit_balances_status_id ON inventory_unit_balances(status_id);
    `);
  }
  const inventoryEventColumns = database.prepare('PRAGMA table_info(inventory_events)').all();
  const inventoryEventsSql = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'inventory_events'").get()?.sql ?? '';
  const inventoryEventsNeedRebuild = inventoryEventColumns.length && (
    !inventoryEventsSql.includes("'use'")
    || !inventoryEventColumns.some((column) => column.name === 'from_position_code')
    || !inventoryEventColumns.some((column) => column.name === 'to_position_code')
    || !inventoryEventColumns.some((column) => column.name === 'counterparty')
    || !inventoryEventColumns.some((column) => column.name === 'correction_of_id')
  );
  if (inventoryEventsNeedRebuild) {
    const existingColumns = new Set(inventoryEventColumns.map((column) => column.name));
    const source = (columnName) => existingColumns.has(columnName) ? columnName : "''";
    database.exec(`
      CREATE TABLE inventory_events_v9 (
        id TEXT PRIMARY KEY,
        material_id TEXT NOT NULL,
        material_name TEXT NOT NULL,
        inventory_unit_id TEXT NOT NULL,
        inventory_unit_label TEXT NOT NULL DEFAULT '',
        quantity REAL NOT NULL CHECK (quantity > 0),
        event_type TEXT NOT NULL CHECK (event_type IN ('use', 'use_correction', 'state_change', 'access_change', 'transfer', 'dispose', 'adjustment')),
        from_status_id TEXT NOT NULL DEFAULT '',
        from_status_name TEXT NOT NULL DEFAULT '',
        to_status_id TEXT NOT NULL DEFAULT '',
        to_status_name TEXT NOT NULL DEFAULT '',
        from_access_scope TEXT NOT NULL DEFAULT '',
        from_owner_user_id TEXT NOT NULL DEFAULT '',
        from_owner_name TEXT NOT NULL DEFAULT '',
        from_position_code TEXT NOT NULL DEFAULT '',
        to_access_scope TEXT NOT NULL DEFAULT '',
        to_owner_user_id TEXT NOT NULL DEFAULT '',
        to_owner_name TEXT NOT NULL DEFAULT '',
        to_position_code TEXT NOT NULL DEFAULT '',
        user_id TEXT NOT NULL,
        user_name TEXT NOT NULL,
        group_id TEXT NOT NULL DEFAULT '',
        group_name TEXT NOT NULL DEFAULT '',
        counterparty TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        correction_of_id TEXT NOT NULL DEFAULT '',
        occurred_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO inventory_events_v9 (
        id, material_id, material_name, inventory_unit_id, inventory_unit_label, quantity, event_type,
        from_status_id, from_status_name, to_status_id, to_status_name,
        from_access_scope, from_owner_user_id, from_owner_name, from_position_code,
        to_access_scope, to_owner_user_id, to_owner_name, to_position_code,
        user_id, user_name, group_id, group_name, counterparty, note, correction_of_id, occurred_at
      )
      SELECT
        id, material_id, material_name, inventory_unit_id, inventory_unit_label, quantity, event_type,
        from_status_id, from_status_name, to_status_id, to_status_name,
        from_access_scope, from_owner_user_id, from_owner_name, ${source('from_position_code')},
        to_access_scope, to_owner_user_id, to_owner_name, ${source('to_position_code')},
        user_id, user_name, group_id, group_name, ${source('counterparty')}, note, ${source('correction_of_id')}, occurred_at
      FROM inventory_events;
      DROP TABLE inventory_events;
      ALTER TABLE inventory_events_v9 RENAME TO inventory_events;
    `);
  }
  if (previousSchemaVersion < 11) {
    database.exec(`
      DROP INDEX IF EXISTS inventory_events_occurred_at;
      CREATE INDEX inventory_events_occurred_at ON inventory_events(occurred_at DESC, id DESC);
    `);
  }
  database.exec(`
    CREATE INDEX IF NOT EXISTS inventory_events_occurred_at ON inventory_events(occurred_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS inventory_events_material_id ON inventory_events(material_id, occurred_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS inventory_events_one_correction
      ON inventory_events(correction_of_id)
      WHERE correction_of_id <> '';
  `);
  const transactionColumns = database.prepare('PRAGMA table_info(transactions)').all();
  if (!transactionColumns.some((column) => column.name === 'group_id')) {
    database.exec("ALTER TABLE transactions ADD COLUMN group_id TEXT NOT NULL DEFAULT ''");
  }
  if (!transactionColumns.some((column) => column.name === 'group_name')) {
    database.exec("ALTER TABLE transactions ADD COLUMN group_name TEXT NOT NULL DEFAULT ''");
  }
  if (!transactionColumns.some((column) => column.name === 'source_type')) {
    database.exec("ALTER TABLE transactions ADD COLUMN source_type TEXT NOT NULL DEFAULT 'manual' CHECK (source_type IN ('manual', 'inventory_adjustment'))");
  }
  const transactionColumnMigrations = [
    ["operation", "ALTER TABLE transactions ADD COLUMN operation TEXT NOT NULL DEFAULT 'stock' CHECK (operation IN ('stock', 'dispose'))"],
    ['inventory_unit_id', "ALTER TABLE transactions ADD COLUMN inventory_unit_id TEXT NOT NULL DEFAULT ''"],
    ['inventory_unit_label', "ALTER TABLE transactions ADD COLUMN inventory_unit_label TEXT NOT NULL DEFAULT ''"],
    ['status_id', "ALTER TABLE transactions ADD COLUMN status_id TEXT NOT NULL DEFAULT ''"],
    ['status_name', "ALTER TABLE transactions ADD COLUMN status_name TEXT NOT NULL DEFAULT ''"],
    ['access_scope', "ALTER TABLE transactions ADD COLUMN access_scope TEXT NOT NULL DEFAULT ''"],
    ['owner_user_id', "ALTER TABLE transactions ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT ''"],
    ['owner_name', "ALTER TABLE transactions ADD COLUMN owner_name TEXT NOT NULL DEFAULT ''"],
    ['position_code', "ALTER TABLE transactions ADD COLUMN position_code TEXT NOT NULL DEFAULT ''"],
    ['correction_of_id', "ALTER TABLE transactions ADD COLUMN correction_of_id TEXT NOT NULL DEFAULT ''"],
  ];
  const refreshedTransactionColumns = database.prepare('PRAGMA table_info(transactions)').all();
  for (const [columnName, sql] of transactionColumnMigrations) {
    if (!refreshedTransactionColumns.some((column) => column.name === columnName)) database.exec(sql);
  }
  if (previousSchemaVersion < 11) {
    database.exec(`
      DROP INDEX IF EXISTS transactions_occurred_at;
      CREATE INDEX transactions_occurred_at ON transactions(occurred_at DESC, id DESC);
    `);
  }
  database.exec(`
    CREATE INDEX IF NOT EXISTS transactions_occurred_at ON transactions(occurred_at DESC, id DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS transactions_one_correction
      ON transactions(correction_of_id)
      WHERE correction_of_id <> '';
  `);
  database.exec(`
    UPDATE transactions
    SET group_id = COALESCE((SELECT users.group_id FROM users WHERE users.id = transactions.user_id), '')
    WHERE group_id = '';
    UPDATE transactions
    SET group_name = COALESCE((
      SELECT groups.name
      FROM users JOIN groups ON groups.id = users.group_id
      WHERE users.id = transactions.user_id
    ), '')
    WHERE group_name = '';
    UPDATE transactions
    SET source_type = 'inventory_adjustment'
    WHERE counterparty = 'Excel 批量导入';
  `);
  database.exec(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      actor_user_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      actor_role TEXT NOT NULL CHECK (actor_role IN ('owner', 'admin', 'inventory', 'member', 'system')),
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL DEFAULT '',
      target_name TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL,
      before_json TEXT NOT NULL DEFAULT '',
      after_json TEXT NOT NULL DEFAULT '',
      source_ip TEXT NOT NULL DEFAULT '',
      request_id TEXT NOT NULL,
      occurred_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS audit_logs_occurred_at ON audit_logs(occurred_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS audit_logs_actor ON audit_logs(actor_user_id, occurred_at DESC);
    CREATE INDEX IF NOT EXISTS audit_logs_target ON audit_logs(target_type, target_id, occurred_at DESC);
  `);
  database.exec(`
    CREATE TABLE IF NOT EXISTS stocktakes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open', 'completed', 'cancelled')),
      created_by_user_id TEXT NOT NULL,
      created_by_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      completed_by_user_id TEXT NOT NULL DEFAULT '',
      completed_by_name TEXT NOT NULL DEFAULT '',
      completed_at TEXT NOT NULL DEFAULT '',
      cancelled_by_user_id TEXT NOT NULL DEFAULT '',
      cancelled_by_name TEXT NOT NULL DEFAULT '',
      cancelled_at TEXT NOT NULL DEFAULT '',
      cancellation_reason TEXT NOT NULL DEFAULT ''
    ) STRICT;
    CREATE TABLE IF NOT EXISTS stocktake_items (
      id TEXT PRIMARY KEY,
      stocktake_id TEXT NOT NULL REFERENCES stocktakes(id) ON DELETE CASCADE,
      scope_type TEXT NOT NULL CHECK (scope_type IN ('material', 'inventory_unit')),
      material_id TEXT NOT NULL,
      material_name TEXT NOT NULL,
      material_unit TEXT NOT NULL,
      tracking_mode TEXT NOT NULL CHECK (tracking_mode IN ('quantity', 'stateful', 'tracked')),
      inventory_unit_id TEXT NOT NULL DEFAULT '',
      inventory_unit_label TEXT NOT NULL DEFAULT '',
      expected_quantity REAL NOT NULL CHECK (expected_quantity >= 0),
      counted_quantity REAL CHECK (counted_quantity IS NULL OR counted_quantity >= 0),
      reason TEXT NOT NULL DEFAULT '',
      resolution_note TEXT NOT NULL DEFAULT '',
      counted_by_user_id TEXT NOT NULL DEFAULT '',
      counted_by_name TEXT NOT NULL DEFAULT '',
      counted_at TEXT NOT NULL DEFAULT '',
      adjustment_transaction_id TEXT NOT NULL DEFAULT '',
      resolved_at TEXT NOT NULL DEFAULT '',
      UNIQUE(stocktake_id, scope_type, material_id, inventory_unit_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS stocktakes_created_at ON stocktakes(created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS stocktake_items_stocktake ON stocktake_items(stocktake_id, material_name, inventory_unit_label);
    CREATE TABLE IF NOT EXISTS warehouse_cards (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      card_hash TEXT NOT NULL UNIQUE
    ) STRICT;
  `);
  database.prepare("INSERT INTO metadata (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(schemaVersion));
}
