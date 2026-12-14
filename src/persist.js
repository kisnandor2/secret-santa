// SQLite-backed persistence for store sessions — see plan-impl.md §6.7
//
// Subscribes to store events and mirrors each session's full state (including
// tokens, emails and assignments) into SQLite, so a restart can rehydrate
// sessions via store.restoreSessions(). The store itself stays synchronous and
// I/O-free; this module is the only thing that touches disk.
import { DatabaseSync } from 'node:sqlite';
import { tokenEquals } from './codes.js';

export const SCHEMA_VERSION = 1;

// Version 0: the open-join schema, as shipped before invite-only events. Created
// here too, so a fresh file and a version-0 file take the same migration path.
const V0_TABLES = `
  CREATE TABLE IF NOT EXISTS sessions (
    code TEXT PRIMARY KEY,
    host_token TEXT NOT NULL,
    host_participant_id TEXT,
    created_at INTEGER NOT NULL,
    state TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS participants (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL,
    seq INTEGER NOT NULL,
    token TEXT NOT NULL,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    fun_fact TEXT NOT NULL,
    is_host INTEGER NOT NULL,
    assigned_to TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_participants_code ON participants(code);

  -- Kept forever after a session closes, so a participant who still has their
  -- token can look their result up later. 'code' is NOT the key here: the
  -- 28,800-code space gets reused, so the same code can belong to many
  -- archived sessions over time.
  CREATE TABLE IF NOT EXISTS sessions_archive (
    archive_id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL,
    host_token TEXT NOT NULL,
    host_participant_id TEXT,
    created_at INTEGER NOT NULL,
    state TEXT NOT NULL,
    closed_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_archive_code ON sessions_archive(code);
  CREATE TABLE IF NOT EXISTS participants_archive (
    archive_id INTEGER NOT NULL,
    id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    token TEXT NOT NULL,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    fun_fact TEXT NOT NULL,
    is_host INTEGER NOT NULL,
    assigned_to TEXT,
    PRIMARY KEY (archive_id, id)
  );
`;

const V1_LIVE_TABLES = `
  CREATE TABLE sessions (
    code TEXT PRIMARY KEY,
    host_token TEXT NOT NULL,
    host_participant_id TEXT,
    created_at INTEGER NOT NULL,
    state TEXT NOT NULL,
    event_name TEXT NOT NULL,
    end_date TEXT NOT NULL,
    time_zone TEXT NOT NULL,
    ends_at INTEGER NOT NULL,
    theme TEXT NOT NULL,
    accent TEXT,
    emoji TEXT,
    banner TEXT,
    host_name TEXT NOT NULL,
    host_email TEXT NOT NULL,
    organiser_delivery TEXT,
    gift_order TEXT
  );
  CREATE TABLE participants (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL,
    seq INTEGER NOT NULL,
    token TEXT NOT NULL,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    email TEXT NOT NULL,
    email_key TEXT NOT NULL,
    fun_fact TEXT NOT NULL,
    is_host INTEGER NOT NULL,
    assigned_to TEXT,
    opened INTEGER NOT NULL,
    invite_delivery TEXT,
    draw_delivery TEXT,
    gift_delivery TEXT
  );
  CREATE INDEX idx_participants_code ON participants(code);
  CREATE TABLE gifts (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL,
    seq INTEGER NOT NULL,
    giver_id TEXT NOT NULL
  );
  CREATE INDEX idx_gifts_code ON gifts(code);
`;

// The archive keeps what an archived result is shown with (event name and
// decoration, gifts), but never email addresses.
const V1_ARCHIVE_CHANGES = `
  ALTER TABLE sessions_archive ADD COLUMN event_name TEXT;
  ALTER TABLE sessions_archive ADD COLUMN end_date TEXT;
  ALTER TABLE sessions_archive ADD COLUMN time_zone TEXT;
  ALTER TABLE sessions_archive ADD COLUMN ends_at INTEGER;
  ALTER TABLE sessions_archive ADD COLUMN theme TEXT;
  ALTER TABLE sessions_archive ADD COLUMN accent TEXT;
  ALTER TABLE sessions_archive ADD COLUMN emoji TEXT;
  ALTER TABLE sessions_archive ADD COLUMN banner TEXT;
  ALTER TABLE sessions_archive ADD COLUMN host_name TEXT;
  ALTER TABLE sessions_archive ADD COLUMN gift_order TEXT;
  CREATE TABLE gifts_archive (
    archive_id INTEGER NOT NULL,
    id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    giver_id TEXT NOT NULL,
    PRIMARY KEY (archive_id, id)
  );
  CREATE TABLE app_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

// Open-join sessions have no emails and no end date, so they can't live on in
// the invite-only model: they are archived as closed, which keeps every
// participant's result retrievable with the token they already hold.
function migrateFromV0(db, closedAt) {
  db.exec(V0_TABLES);
  const insertSession = db.prepare(`
    INSERT INTO sessions_archive (code, host_token, host_participant_id, created_at, state, closed_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const insertParticipant = db.prepare(`
    INSERT INTO participants_archive (archive_id, id, seq, token, name, name_key, fun_fact, is_host, assigned_to)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const selectParticipants = db.prepare('SELECT * FROM participants WHERE code = ? ORDER BY seq ASC');
  for (const row of db.prepare('SELECT * FROM sessions').all()) {
    const { lastInsertRowid } = insertSession.run(
      row.code, row.host_token, row.host_participant_id, row.created_at, row.state, closedAt);
    for (const p of selectParticipants.all(row.code)) {
      insertParticipant.run(lastInsertRowid, p.id, p.seq, p.token, p.name, p.name_key, p.fun_fact, p.is_host, p.assigned_to);
    }
  }
  db.exec('DROP TABLE participants; DROP TABLE sessions;');
  db.exec(V1_LIVE_TABLES);
  db.exec(V1_ARCHIVE_CHANGES);
}

const MIGRATIONS = [migrateFromV0];

function migrate(db, now) {
  const { user_version: version } = db.prepare('PRAGMA user_version').get();
  if (version > SCHEMA_VERSION) {
    throw new Error(`database schema version ${version} is newer than this app supports (${SCHEMA_VERSION})`);
  }
  db.exec('BEGIN');
  try {
    for (let v = version; v < SCHEMA_VERSION; v++) MIGRATIONS[v](db, now());
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    // a real write on every start, so a read-only file fails here rather than on the first event
    db.prepare(`INSERT INTO app_meta (key, value) VALUES ('opened_at', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(now()));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

const parseOrder = (json) => (json === null ? null : JSON.parse(json));

export function createPersistence({ dbPath, store, log, now = Date.now }) {
  // Fail fast at startup if the SQLite backend can't be opened, migrated and
  // written to (missing directory, read-only filesystem, wrong permissions,
  // a database from a newer version, ...), rather than starting with
  // persistence silently broken.
  let db;
  try {
    db = new DatabaseSync(dbPath);
    migrate(db, now);
  } catch (err) {
    throw new Error(`Cannot open session database at DB_PATH=${JSON.stringify(dbPath)}: ${err.message}`, { cause: err });
  }

  const upsertSession = db.prepare(`
    INSERT INTO sessions (code, host_token, host_participant_id, created_at, state, event_name, end_date, time_zone,
      ends_at, theme, accent, emoji, banner, host_name, host_email, organiser_delivery, gift_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(code) DO UPDATE SET
      host_token = excluded.host_token,
      host_participant_id = excluded.host_participant_id,
      state = excluded.state,
      organiser_delivery = excluded.organiser_delivery,
      gift_order = excluded.gift_order
  `);
  const deleteParticipantsForCode = db.prepare('DELETE FROM participants WHERE code = ?');
  const insertParticipant = db.prepare(`
    INSERT INTO participants (id, code, seq, token, name, name_key, email, email_key, fun_fact, is_host, assigned_to,
      opened, invite_delivery, draw_delivery, gift_delivery)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const deleteGiftsForCode = db.prepare('DELETE FROM gifts WHERE code = ?');
  const insertGift = db.prepare('INSERT INTO gifts (id, code, seq, giver_id) VALUES (?, ?, ?, ?)');
  const deleteSession = db.prepare('DELETE FROM sessions WHERE code = ?');
  const selectSession = db.prepare('SELECT * FROM sessions WHERE code = ?');
  const selectSessions = db.prepare('SELECT * FROM sessions');
  const selectParticipants = db.prepare('SELECT * FROM participants WHERE code = ? ORDER BY seq ASC');
  const selectGifts = db.prepare('SELECT * FROM gifts WHERE code = ? ORDER BY seq ASC');

  const insertArchiveSession = db.prepare(`
    INSERT INTO sessions_archive (code, host_token, host_participant_id, created_at, state, closed_at, event_name,
      end_date, time_zone, ends_at, theme, accent, emoji, banner, host_name, gift_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertArchiveParticipant = db.prepare(`
    INSERT INTO participants_archive (archive_id, id, seq, token, name, name_key, fun_fact, is_host, assigned_to)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertArchiveGift = db.prepare('INSERT INTO gifts_archive (archive_id, id, seq, giver_id) VALUES (?, ?, ?, ?)');
  const selectArchiveSessionsByCode = db.prepare('SELECT * FROM sessions_archive WHERE code = ? ORDER BY archive_id DESC');
  const selectArchiveParticipants = db.prepare('SELECT * FROM participants_archive WHERE archive_id = ?');

  function persistSession(code) {
    const snap = store.exportSession(code);
    if (!snap) return;
    const { event: e, host } = snap;
    try {
      db.exec('BEGIN');
      upsertSession.run(snap.code, snap.hostToken, snap.hostParticipantId, snap.createdAt, snap.state, e.name,
        e.endDate, e.timeZone, e.endsAt, e.theme, e.accent, e.emoji, e.banner, host.name, host.email, host.delivery,
        snap.giftOrder && JSON.stringify(snap.giftOrder));
      deleteParticipantsForCode.run(snap.code);
      snap.participants.forEach((p, seq) => {
        insertParticipant.run(p.id, snap.code, seq, p.token, p.name, p.nameKey, p.email, p.emailKey, p.funFact,
          p.isHost ? 1 : 0, p.assignedTo, p.opened ? 1 : 0, p.delivery.invite, p.delivery.draw, p.delivery.gift);
      });
      deleteGiftsForCode.run(snap.code);
      snap.gifts.forEach((g, seq) => insertGift.run(g.id, snap.code, seq, g.giverId));
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      log.error('persist_failed', { err, code });
    }
  }

  // Archives whatever is currently on disk for `code` (there may be nothing,
  // e.g. a session that expired while the process was down and was never
  // loaded back into the live store), then removes the live rows. Used both
  // for a normal close/expiry and for app.js's startup cleanup of sessions
  // that expired while down — both end up here so both get archived.
  function removeSession(code) {
    try {
      db.exec('BEGIN');
      const row = selectSession.get(code);
      if (row) {
        const { lastInsertRowid } = insertArchiveSession.run(
          row.code, row.host_token, row.host_participant_id, row.created_at, row.state, now(), row.event_name,
          row.end_date, row.time_zone, row.ends_at, row.theme, row.accent, row.emoji, row.banner, row.host_name,
          row.gift_order);
        for (const p of selectParticipants.all(code)) {
          insertArchiveParticipant.run(
            lastInsertRowid, p.id, p.seq, p.token, p.name, p.name_key, p.fun_fact, p.is_host, p.assigned_to);
        }
        for (const g of selectGifts.all(code)) insertArchiveGift.run(lastInsertRowid, g.id, g.seq, g.giver_id);
      }
      deleteParticipantsForCode.run(code);
      deleteGiftsForCode.run(code);
      deleteSession.run(code);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      log.error('archive_failed', { err, code });
    }
  }

  // One token → one result, never a list: finds the one archived session (there
  // may be several over time, since codes get reused) whose participants include
  // a token match, using the same constant-time comparison as store.authenticate.
  function getArchivedResult(code, token) {
    if (typeof token !== 'string') return null;
    for (const session of selectArchiveSessionsByCode.all(code)) {
      const participants = selectArchiveParticipants.all(session.archive_id);
      const me = participants.find((p) => tokenEquals(token, p.token));
      if (!me || !me.assigned_to) continue;
      const target = participants.find((p) => p.id === me.assigned_to);
      if (target) return { assignedName: target.name, assignedFunFact: target.fun_fact };
    }
    return null;
  }

  const unsubscribe = store.on((event) => {
    switch (event.type) {
      case 'created':
      case 'participants_changed':
      case 'removed':
      case 'drawn':
      case 'submissions_closed':
      case 'concluded':
        persistSession(event.code);
        break;
      case 'closed':
        removeSession(event.code);
        break;
    }
  });

  function loadAll() {
    return selectSessions.all().map((row) => ({
      code: row.code,
      hostToken: row.host_token,
      hostParticipantId: row.host_participant_id,
      createdAt: row.created_at,
      state: row.state,
      event: {
        name: row.event_name, endDate: row.end_date, timeZone: row.time_zone, endsAt: row.ends_at,
        theme: row.theme, accent: row.accent, emoji: row.emoji, banner: row.banner,
      },
      host: { name: row.host_name, email: row.host_email, delivery: row.organiser_delivery },
      giftOrder: parseOrder(row.gift_order),
      participants: selectParticipants.all(row.code).map((p) => ({
        id: p.id, token: p.token, name: p.name, nameKey: p.name_key, email: p.email, emailKey: p.email_key,
        funFact: p.fun_fact, isHost: !!p.is_host, assignedTo: p.assigned_to, opened: !!p.opened,
        delivery: { invite: p.invite_delivery, draw: p.draw_delivery, gift: p.gift_delivery },
      })),
      gifts: selectGifts.all(row.code).map((g) => ({ id: g.id, giverId: g.giver_id })),
    }));
  }

  return {
    loadAll,
    removeSession,
    getArchivedResult,
    close: () => { unsubscribe(); db.close(); },
  };
}
