import { equipmentConflict } from '../server/equipment.mjs';

export function migrateEquipment(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS equipment (
      id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, version INTEGER NOT NULL CHECK(version > 0),
      retired INTEGER NOT NULL CHECK(retired IN (0,1)), updated_at TEXT NOT NULL,
      search TEXT NOT NULL, summary TEXT NOT NULL CHECK(json_valid(summary)), photo TEXT
    );
    CREATE INDEX IF NOT EXISTS equipment_recent ON equipment(retired, updated_at DESC, id);
    CREATE TABLE IF NOT EXISTS equipment_events (
      equipment_id TEXT REFERENCES equipment(id), version INTEGER NOT NULL,
      event TEXT NOT NULL CHECK(json_valid(event)), PRIMARY KEY(equipment_id, version)
    );
  `);
}

export function equipmentReader(db) {
  return {
    list: (q, retired, offset) => db.prepare(`SELECT summary FROM equipment
      WHERE retired = ? AND instr(search, ?) > 0 ORDER BY updated_at DESC, id LIMIT 31 OFFSET ?`)
      .all(Number(retired), q, offset).map(row => JSON.parse(row.summary)),
    get(id) {
      const row = db.prepare('SELECT summary, photo FROM equipment WHERE id = ?').get(id);
      if (!row) return null;
      const history = db.prepare('SELECT event FROM equipment_events WHERE equipment_id = ? ORDER BY version DESC LIMIT 25')
        .all(id).map(entry => JSON.parse(entry.event));
      return { ...JSON.parse(row.summary), photo: row.photo, history };
    },
  };
}

export function saveEquipment(db, { summary, search, photo, event }) {
  const { id, code, version, state, updatedAt } = summary;
  const values = [version, Number(state === 'retired'), updatedAt, search, JSON.stringify(summary), photo];
  const saved = version === 1
    ? db.prepare('INSERT INTO equipment(id,code,version,retired,updated_at,search,summary,photo) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING')
      .run(id, code, ...values)
    : db.prepare('UPDATE equipment SET version=?,retired=?,updated_at=?,search=?,summary=?,photo=? WHERE id=? AND version=?')
      .run(...values, id, version - 1);
  if (saved.changes !== 1) equipmentConflict();
  db.prepare('INSERT INTO equipment_events(equipment_id,version,event) VALUES(?,?,?)').run(id, version, JSON.stringify(event));
}
