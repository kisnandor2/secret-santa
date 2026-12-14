// SQLite mirror of store sessions, restored on startup and archived on close — see plan-impl.md §6.7
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tokenEquals } from './codes.js';

// 0 was the open-join build and 1 the invite-only build: other layouts, refused rather than migrated
const SCHEMA_VERSION = 5;

// version -> the statements that lift it one step; applied in order, in one transaction
const UPGRADES = Object.freeze({
  2: 'ALTER TABLE sessions ADD COLUMN deadline INTEGER; ALTER TABLE sessions_archive ADD COLUMN deadline INTEGER;',
  // a gift may now be a photo alone: its text becomes optional, which sqlite only allows by rebuilding the table
  3: `
    CREATE TABLE gifts_v4 (code TEXT NOT NULL, giver_id TEXT NOT NULL, id TEXT NOT NULL, text TEXT,
      opened INTEGER NOT NULL, PRIMARY KEY (code, giver_id));
    INSERT INTO gifts_v4 SELECT code, giver_id, id, text, opened FROM gifts;
    DROP TABLE gifts;
    ALTER TABLE gifts_v4 RENAME TO gifts;
    CREATE TABLE gifts_archive_v4 (archive_id INTEGER NOT NULL, giver_id TEXT NOT NULL, id TEXT NOT NULL, text TEXT,
      opened INTEGER NOT NULL, PRIMARY KEY (archive_id, giver_id));
    INSERT INTO gifts_archive_v4 SELECT archive_id, giver_id, id, text, opened FROM gifts_archive;
    DROP TABLE gifts_archive;
    ALTER TABLE gifts_archive_v4 RENAME TO gifts_archive;
  `,
  4: 'ALTER TABLE sessions ADD COLUMN game_name TEXT; ALTER TABLE sessions_archive ADD COLUMN game_name TEXT;',
});

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS sessions (
    code TEXT PRIMARY KEY,
    host_token TEXT NOT NULL,
    host_participant_id TEXT,
    created_at INTEGER NOT NULL,
    state TEXT NOT NULL,
    event_name TEXT,
    theme TEXT,
    banner TEXT,
    board_order TEXT NOT NULL,
    deadline INTEGER,
    game_name TEXT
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
    assigned_to TEXT,
    claimed INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_participants_code ON participants(code);
  CREATE TABLE IF NOT EXISTS gifts (
    code TEXT NOT NULL,
    giver_id TEXT NOT NULL,
    id TEXT NOT NULL,
    text TEXT,
    opened INTEGER NOT NULL,
    PRIMARY KEY (code, giver_id)
  );

  -- Kept forever after a session closes, so a receiver who still has their token
  -- can open their gift later. 'code' is NOT the key: codes get reused over time.
  CREATE TABLE IF NOT EXISTS sessions_archive (
    archive_id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL,
    host_token TEXT NOT NULL,
    host_participant_id TEXT,
    created_at INTEGER NOT NULL,
    state TEXT NOT NULL,
    event_name TEXT,
    theme TEXT,
    banner TEXT,
    board_order TEXT NOT NULL,
    closed_at INTEGER NOT NULL,
    deadline INTEGER,
    game_name TEXT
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
    claimed INTEGER NOT NULL,
    PRIMARY KEY (archive_id, id)
  );
  CREATE TABLE IF NOT EXISTS gifts_archive (
    archive_id INTEGER NOT NULL,
    giver_id TEXT NOT NULL,
    id TEXT NOT NULL,
    text TEXT,
    opened INTEGER NOT NULL,
    PRIMARY KEY (archive_id, giver_id)
  );

  -- photos live apart from the gift rows, which are rewritten on every change; a photo only when it changes
  CREATE TABLE IF NOT EXISTS gift_images (
    code TEXT NOT NULL,
    giver_id TEXT NOT NULL,
    image_id TEXT NOT NULL,
    type TEXT NOT NULL,
    bytes BLOB NOT NULL,
    PRIMARY KEY (code, giver_id)
  );
  CREATE TABLE IF NOT EXISTS gift_images_archive (
    archive_id INTEGER NOT NULL,
    giver_id TEXT NOT NULL,
    image_id TEXT NOT NULL,
    type TEXT NOT NULL,
    bytes BLOB NOT NULL,
    PRIMARY KEY (archive_id, giver_id)
  );
`;

export function createPersistence({ dbPath, store, log, now = Date.now }) {
  // fail fast at startup if the database can't be opened and written to; sqlite creates the file but not its folder
  let db;
  try {
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    db = new DatabaseSync(dbPath);
  } catch (err) {
    throw new Error(`Cannot open session database at DB_PATH=${JSON.stringify(dbPath)}: ${err.message}`, { cause: err });
  }
  try {
    let { user_version: version } = db.prepare('PRAGMA user_version').get();
    const hasSessions = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get();
    if (hasSessions && version !== SCHEMA_VERSION && !Object.hasOwn(UPGRADES, version)) {
      throw new Error(`it was written by an older version of the app (schema ${version}). Move it away before starting.`);
    }
    db.exec('BEGIN');
    try {
      if (hasSessions) for (; version < SCHEMA_VERSION; version++) db.exec(UPGRADES[version]);
      db.exec(SCHEMA);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`); // a real write: proves the file is writable
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } catch (err) {
    db.close();
    throw new Error(`Cannot prepare session database at DB_PATH=${JSON.stringify(dbPath)}: ${err.message}`, { cause: err });
  }

  const upsertSession = db.prepare(`
    INSERT INTO sessions (code, host_token, host_participant_id, created_at, state, event_name, theme, banner, board_order, deadline, game_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(code) DO UPDATE SET
      host_token = excluded.host_token,
      host_participant_id = excluded.host_participant_id,
      state = excluded.state,
      event_name = excluded.event_name,
      theme = excluded.theme,
      banner = excluded.banner,
      board_order = excluded.board_order,
      deadline = excluded.deadline,
      game_name = excluded.game_name
  `);
  const deleteParticipantsForCode = db.prepare('DELETE FROM participants WHERE code = ?');
  const deleteGiftsForCode = db.prepare('DELETE FROM gifts WHERE code = ?');
  const insertParticipant = db.prepare(`
    INSERT INTO participants (id, code, seq, token, name, name_key, fun_fact, is_host, assigned_to, claimed)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertGift = db.prepare('INSERT INTO gifts (code, giver_id, id, text, opened) VALUES (?, ?, ?, ?, ?)');
  const deleteSession = db.prepare('DELETE FROM sessions WHERE code = ?');
  const selectSession = db.prepare('SELECT * FROM sessions WHERE code = ?');
  const selectSessions = db.prepare('SELECT * FROM sessions');
  const selectParticipants = db.prepare('SELECT * FROM participants WHERE code = ? ORDER BY seq ASC');
  const selectGifts = db.prepare('SELECT * FROM gifts WHERE code = ?');

  const insertArchiveSession = db.prepare(`
    INSERT INTO sessions_archive (code, host_token, host_participant_id, created_at, state, event_name, theme, banner, board_order, closed_at, deadline, game_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertArchiveParticipant = db.prepare(`
    INSERT INTO participants_archive (archive_id, id, seq, token, name, name_key, fun_fact, is_host, assigned_to, claimed)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertArchiveGift = db.prepare(`
    INSERT INTO gifts_archive (archive_id, giver_id, id, text, opened) VALUES (?, ?, ?, ?, ?)
  `);
  const selectArchiveSessionsByCode = db.prepare('SELECT * FROM sessions_archive WHERE code = ? ORDER BY archive_id DESC');
  const selectArchiveParticipants = db.prepare('SELECT * FROM participants_archive WHERE archive_id = ?');
  const selectArchiveGift = db.prepare('SELECT * FROM gifts_archive WHERE archive_id = ? AND giver_id = ?');

  const upsertImage = db.prepare(`
    INSERT INTO gift_images (code, giver_id, image_id, type, bytes) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(code, giver_id) DO UPDATE SET image_id = excluded.image_id, type = excluded.type, bytes = excluded.bytes
  `);
  const deleteImage = db.prepare('DELETE FROM gift_images WHERE code = ? AND giver_id = ?');
  const deleteImagesForCode = db.prepare('DELETE FROM gift_images WHERE code = ?');
  const selectImages = db.prepare('SELECT * FROM gift_images WHERE code = ?');
  const insertArchiveImage = db.prepare(`
    INSERT INTO gift_images_archive (archive_id, giver_id, image_id, type, bytes) VALUES (?, ?, ?, ?, ?)
  `);
  const selectArchiveImage = db.prepare('SELECT * FROM gift_images_archive WHERE archive_id = ? AND giver_id = ?');
  const selectArchiveSummaries = db.prepare(`
    SELECT s.archive_id, s.code, s.created_at, s.closed_at, s.state, s.deadline, s.event_name, s.theme, s.banner, s.game_name,
      (SELECT COUNT(*) FROM participants_archive p WHERE p.archive_id = s.archive_id) AS participants,
      (SELECT COUNT(*) FROM gifts_archive g WHERE g.archive_id = s.archive_id) AS gifts,
      (SELECT COUNT(*) FROM gifts_archive g WHERE g.archive_id = s.archive_id AND g.opened = 1) AS opened,
      (SELECT COUNT(*) FROM participants_archive p WHERE p.archive_id = s.archive_id AND p.claimed = 1) AS claimed
    FROM sessions_archive s ORDER BY s.closed_at DESC, s.archive_id DESC
  `);
  const deleteArchivedRows = [
    'DELETE FROM gift_images_archive WHERE archive_id = ?',
    'DELETE FROM gifts_archive WHERE archive_id = ?',
    'DELETE FROM participants_archive WHERE archive_id = ?',
    'DELETE FROM sessions_archive WHERE archive_id = ?',
  ].map((sql) => db.prepare(sql));

  // photoOf: the giver whose photo changed with this event, if any; their photo row is written in the same transaction
  function persistSession(code, { photoOf = null } = {}) {
    const snap = store.exportSession(code);
    if (!snap) return;
    const claimed = new Set(snap.claimed);
    try {
      db.exec('BEGIN');
      upsertSession.run(snap.code, snap.hostToken, snap.hostParticipantId, snap.createdAt, snap.state,
        snap.event.name, snap.event.theme, snap.event.banner, JSON.stringify(snap.boardOrder), snap.deadline, snap.event.game);
      deleteParticipantsForCode.run(snap.code);
      deleteGiftsForCode.run(snap.code);
      snap.participants.forEach((p, seq) => {
        insertParticipant.run(p.id, snap.code, seq, p.token, p.name, p.nameKey, p.funFact,
          p.isHost ? 1 : 0, p.assignedTo, claimed.has(p.id) ? 1 : 0);
      });
      for (const g of snap.gifts) insertGift.run(snap.code, g.giverId, g.id, g.text, g.opened ? 1 : 0);
      if (photoOf !== null) {
        const image = snap.gifts.find((g) => g.giverId === photoOf)?.image;
        if (image) upsertImage.run(snap.code, photoOf, image.id, image.type, image.bytes);
        else deleteImage.run(snap.code, photoOf);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      log.error('persist_failed', { err, code });
    }
  }

  // a session deleted for good: its live rows go and nothing is archived
  function purgeSession(code) {
    try {
      db.exec('BEGIN');
      deleteParticipantsForCode.run(code);
      deleteGiftsForCode.run(code);
      deleteImagesForCode.run(code);
      deleteSession.run(code);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      log.error('purge_failed', { err, code });
    }
  }

  // reads the rows from disk rather than the store: by the time 'closed' fires, the store has dropped the session
  function removeSession(code) {
    try {
      db.exec('BEGIN');
      const row = selectSession.get(code);
      if (row) {
        const { lastInsertRowid } = insertArchiveSession.run(row.code, row.host_token, row.host_participant_id,
          row.created_at, row.state, row.event_name, row.theme, row.banner, row.board_order, now(), row.deadline, row.game_name);
        for (const p of selectParticipants.all(code)) {
          insertArchiveParticipant.run(lastInsertRowid, p.id, p.seq, p.token, p.name, p.name_key, p.fun_fact,
            p.is_host, p.assigned_to, p.claimed);
        }
        for (const g of selectGifts.all(code)) {
          insertArchiveGift.run(lastInsertRowid, g.giver_id, g.id, g.text, g.opened);
        }
        for (const i of selectImages.all(code)) {
          insertArchiveImage.run(lastInsertRowid, i.giver_id, i.image_id, i.type, i.bytes);
        }
      }
      deleteParticipantsForCode.run(code);
      deleteGiftsForCode.run(code);
      deleteImagesForCode.run(code);
      deleteSession.run(code);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      log.error('archive_failed', { err, code });
    }
  }

  // The archived session (there may be several over time, since codes get reused) where this token took part:
  // the person, their match, and the giver who wrote for them. Null when the token is unknown or never drawn.
  function archivedSelf(code, token) {
    if (typeof token !== 'string') return null;
    for (const session of selectArchiveSessionsByCode.all(code)) {
      const participants = selectArchiveParticipants.all(session.archive_id);
      const me = participants.find((p) => tokenEquals(token, p.token));
      if (!me) continue;
      const match = participants.find((p) => p.id === me.assigned_to);
      if (!match) return null;
      return { session, me, match, giver: participants.find((p) => p.assigned_to === me.id) };
    }
    return null;
  }

  // One token -> one result, never a list: the match, the gift received and the gift sent, each null when missing.
  // Photos are only flagged here; getArchivedImage serves them.
  function getArchivedResult(code, token) {
    const self = archivedSelf(code, token);
    if (!self) return null;
    const { session, me, match, giver } = self;
    const archiveId = session.archive_id;
    const gift = giver ? selectArchiveGift.get(archiveId, giver.id) : undefined;
    const sent = selectArchiveGift.get(archiveId, me.id);
    return {
      event: { name: session.event_name, game: session.game_name, theme: session.theme, banner: session.banner },
      assignedName: match.name,
      assignedFunFact: match.fun_fact,
      text: gift?.text ?? null,
      image: giver ? Boolean(selectArchiveImage.get(archiveId, giver.id)) : false,
      sent: sent?.text ?? null,
      sentImage: Boolean(selectArchiveImage.get(archiveId, me.id)),
    };
  }

  // ended sessions for the overview: counts only, never names, tokens or gifts
  function listArchived() {
    return selectArchiveSummaries.all().map((r) => ({
      archiveId: r.archive_id, code: r.code, createdAt: r.created_at, closedAt: r.closed_at, state: r.state,
      deadline: r.deadline, event: { name: r.event_name, game: r.game_name, theme: r.theme, banner: r.banner },
      participants: r.participants, gifts: r.gifts, opened: r.opened, claimed: r.claimed,
    }));
  }

  // an ended session gone for good, photos and all; false when there was no such session
  function deleteArchived(archiveId) {
    db.exec('BEGIN');
    try {
      const changes = deleteArchivedRows.map((stmt) => stmt.run(archiveId).changes);
      db.exec('COMMIT');
      return changes[3] > 0;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // which: 'received' for the photo someone gave this token, 'sent' for the one it gave
  function getArchivedImage(code, token, which) {
    const self = archivedSelf(code, token);
    const giverId = which === 'sent' ? self?.me.id : self?.giver?.id;
    const row = giverId ? selectArchiveImage.get(self.session.archive_id, giverId) : undefined;
    return row ? { type: row.type, bytes: Buffer.from(row.bytes) } : null;
  }

  const unsubscribe = store.on((event) => {
    switch (event.type) {
      case 'gift_written':
        persistSession(event.code, { photoOf: event.image ? event.participantId : null });
        break;
      case 'created':
      case 'participants_changed':
      case 'removed':
      case 'drawn':
      case 'opened':
      case 'gift_unwrapped':
      case 'delivered':
      case 'gift_claimed':
      case 'deadline_changed':
      case 'event_changed':
        persistSession(event.code);
        break;
      case 'closed':
        if (event.reason === 'deleted') purgeSession(event.code);
        else removeSession(event.code);
        break;
    }
  });

  function loadAll() {
    return selectSessions.all().map((row) => {
      const participants = selectParticipants.all(row.code);
      const images = new Map(selectImages.all(row.code).map((i) => [i.giver_id, { id: i.image_id, type: i.type, bytes: Buffer.from(i.bytes) }]));
      return {
        code: row.code,
        hostToken: row.host_token,
        hostParticipantId: row.host_participant_id,
        createdAt: row.created_at,
        state: row.state,
        event: { name: row.event_name, game: row.game_name, theme: row.theme, banner: row.banner },
        boardOrder: JSON.parse(row.board_order),
        deadline: row.deadline,
        participants: participants.map((p) => ({
          id: p.id, token: p.token, name: p.name, nameKey: p.name_key,
          funFact: p.fun_fact, isHost: !!p.is_host, assignedTo: p.assigned_to,
        })),
        gifts: selectGifts.all(row.code).map((g) => ({
          giverId: g.giver_id, id: g.id, text: g.text, image: images.get(g.giver_id) ?? null, opened: !!g.opened,
        })),
        claimed: participants.filter((p) => p.claimed).map((p) => p.id),
      };
    });
  }

  return {
    loadAll,
    getArchivedResult,
    getArchivedImage,
    listArchived,
    deleteArchived,
    close: () => { unsubscribe(); db.close(); },
  };
}
