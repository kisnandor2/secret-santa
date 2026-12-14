import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createStore } from '../src/store.js';
import { createPersistence } from '../src/persist.js';
import { seededRandomInt } from './helpers/rng.js';
import { person, hostInput } from './helpers/fixtures.js';

// the store trusts its callers on the deadline; any instant will do here
const DEADLINE = 1000 + 7 * 86_400_000;

describe('persist', () => {
  const fakeLog = () => {
    const calls = { info: [], warn: [], error: [], debug: [] };
    return {
      info: (...args) => calls.info.push(args),
      warn: (...args) => calls.warn.push(args),
      error: (...args) => calls.error.push(args),
      debug: (...args) => calls.debug.push(args),
      calls,
    };
  };

  const fixedCode = (prefix = 'TEST') => {
    let n = 0;
    return () => `${prefix}-${String(++n).padStart(3, '0')}`;
  };

  const fixedToken = () => {
    let n = 0;
    return () => `token-${String(++n).padStart(3, '0')}`;
  };

  const fixedId = () => {
    let n = 0;
    return () => `id-${String(++n).padStart(3, '0')}`;
  };

  const makeStore = (opts = {}) => createStore({
    maxSessions: 20,
    maxParticipants: 50,
    randomInt: seededRandomInt(42),
    genCode: fixedCode(),
    genToken: fixedToken(),
    genId: fixedId(),
    now: () => 1000,
    onListenerError: (e) => { throw e; },
    ...opts,
  });

  it('mirrors create into sqlite with all session fields', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const log = fakeLog();
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log, now: () => 1000 });

    const { code, hostToken } = store.createSession(hostInput({ event: { name: 'Holiday Party', theme: 'winter', banner: 'snowflake' } }));

    const db = new DatabaseSync(dbPath);
    const [row] = db.prepare('SELECT * FROM sessions').all();
    assert.equal(row.code, code);
    assert.equal(row.host_token, hostToken);
    assert.equal(row.created_at, 1000);
    assert.equal(row.state, 'waiting');
    assert.equal(row.event_name, 'Holiday Party');
    assert.equal(row.theme, 'winter');
    assert.equal(row.banner, 'snowflake');
    assert.deepEqual(JSON.parse(row.board_order), []);
    db.close();
    persistence.close();
  });

  it('mirrors participants_changed on join', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const log = fakeLog();
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log, now: () => 1000 });

    const { code } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'likes cats'));

    const db = new DatabaseSync(dbPath);
    const participants = db.prepare('SELECT * FROM participants WHERE code = ? ORDER BY seq').all(code);
    assert.equal(participants.length, 2);
    assert.equal(participants[0].name, 'Host');
    assert.equal(participants[0].fun_fact, 'hf');
    assert.equal(participants[0].is_host, 1);
    assert.equal(participants[1].name, 'Bob');
    assert.equal(participants[1].fun_fact, 'likes cats');
    assert.equal(participants[1].is_host, 0);
    db.close();
    persistence.close();
  });

  it('mirrors removed on removeParticipant', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const log = fakeLog();
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log, now: () => 1000 });

    const { code, hostToken } = store.createSession(hostInput({ participate: true }));
    const { participantId: bobId } = store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.removeParticipant(code, hostToken, bobId);

    const db = new DatabaseSync(dbPath);
    const participants = db.prepare('SELECT * FROM participants WHERE code = ?').all(code);
    assert.equal(participants.length, 2);
    assert.ok(!participants.some((p) => p.name === 'Bob'));
    db.close();
    persistence.close();
  });

  it('mirrors drawn with assignments', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const log = fakeLog();
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log, now: () => 1000 });

    const { code, hostToken } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);

    const db = new DatabaseSync(dbPath);
    const [session] = db.prepare('SELECT * FROM sessions WHERE code = ?').all(code);
    assert.equal(session.state, 'drawn');
    const participants = db.prepare('SELECT * FROM participants WHERE code = ?').all(code);
    assert.ok(participants.every((p) => p.assigned_to !== null));
    db.close();
    persistence.close();
  });

  it('mirrors gift_written with gift text', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const log = fakeLog();
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log, now: () => 1000 });

    const { code, hostToken, participantId } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);

    const snap = store.exportSession(code);
    const hostParticipant = snap.participants.find((p) => p.id === participantId);
    store.writeGift(code, hostParticipant.token, 'A wonderful gift!');

    const db = new DatabaseSync(dbPath);
    const gifts = db.prepare('SELECT * FROM gifts WHERE code = ?').all(code);
    assert.equal(gifts.length, 1);
    assert.equal(gifts[0].text, 'A wonderful gift!');
    assert.equal(gifts[0].opened, 0);
    db.close();
    persistence.close();
  });

  it('mirrors opened with board order', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const log = fakeLog();
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log, now: () => 1000 });

    const { code, hostToken } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);

    const snap = store.exportSession(code);
    for (const p of snap.participants) {
      store.writeGift(code, p.token, `Gift from ${p.name}`);
    }
    store.openPresents(code, hostToken);

    const db = new DatabaseSync(dbPath);
    const [session] = db.prepare('SELECT * FROM sessions WHERE code = ?').all(code);
    assert.equal(session.state, 'opened');
    const boardOrder = JSON.parse(session.board_order);
    assert.equal(boardOrder.length, 3);
    db.close();
    persistence.close();
  });

  it('mirrors gift_unwrapped with opened flag', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const log = fakeLog();
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log, now: () => 1000 });

    const { code, hostToken } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);

    const snap = store.exportSession(code);
    for (const p of snap.participants) {
      store.writeGift(code, p.token, `Gift from ${p.name}`);
    }
    store.openPresents(code, hostToken);
    const board = store.board(code);
    store.unwrapGift(code, hostToken, board[0].id);

    const db = new DatabaseSync(dbPath);
    const gifts = db.prepare('SELECT * FROM gifts WHERE code = ?').all(code);
    assert.equal(gifts.filter((g) => g.opened === 1).length, 1);
    db.close();
    persistence.close();
  });

  it('mirrors delivered state', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const log = fakeLog();
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log, now: () => 1000 });

    const { code, hostToken } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);

    const snap = store.exportSession(code);
    for (const p of snap.participants) {
      store.writeGift(code, p.token, `Gift from ${p.name}`);
    }
    store.openPresents(code, hostToken);
    const board = store.board(code);
    for (const gift of board) {
      store.unwrapGift(code, hostToken, gift.id);
    }
    store.deliver(code, hostToken);

    const db = new DatabaseSync(dbPath);
    const [session] = db.prepare('SELECT * FROM sessions WHERE code = ?').all(code);
    assert.equal(session.state, 'delivered');
    db.close();
    persistence.close();
  });

  it('mirrors gift_claimed with claimed flag', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const log = fakeLog();
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log, now: () => 1000 });

    const { code, hostToken, participantId } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);

    const snap = store.exportSession(code);
    for (const p of snap.participants) {
      store.writeGift(code, p.token, `Gift from ${p.name}`);
    }
    store.openPresents(code, hostToken);
    const board = store.board(code);
    for (const gift of board) {
      store.unwrapGift(code, hostToken, gift.id);
    }
    store.deliver(code, hostToken);

    const hostParticipant = snap.participants.find((p) => p.id === participantId);
    store.claimGift(code, hostParticipant.token);

    const db = new DatabaseSync(dbPath);
    const participants = db.prepare('SELECT * FROM participants WHERE code = ?').all(code);
    assert.equal(participants.filter((p) => p.claimed === 1).length, 1);
    assert.equal(participants.find((p) => p.id === participantId).claimed, 1);
    db.close();
    persistence.close();
  });

  it('archives session on close and removes from live tables', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const log = fakeLog();
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log, now: () => 2000 });

    const { code, hostToken } = store.createSession(hostInput({ participate: true, event: { name: 'Party', theme: 'winter', banner: 'snowflake' } }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);

    const snap = store.exportSession(code);
    for (const p of snap.participants) {
      store.writeGift(code, p.token, `Gift for ${p.name}`);
    }

    store.close(code, hostToken);

    const db = new DatabaseSync(dbPath);
    assert.equal(db.prepare('SELECT * FROM sessions WHERE code = ?').all(code).length, 0);
    assert.equal(db.prepare('SELECT * FROM participants WHERE code = ?').all(code).length, 0);
    assert.equal(db.prepare('SELECT * FROM gifts WHERE code = ?').all(code).length, 0);

    const [archived] = db.prepare('SELECT * FROM sessions_archive WHERE code = ?').all(code);
    assert.equal(archived.code, code);
    assert.equal(archived.state, 'drawn');
    assert.equal(archived.event_name, 'Party');
    assert.equal(archived.theme, 'winter');
    assert.equal(archived.banner, 'snowflake');
    assert.equal(archived.closed_at, 2000);

    const archivedParticipants = db.prepare('SELECT * FROM participants_archive WHERE archive_id = ?').all(archived.archive_id);
    assert.equal(archivedParticipants.length, 3);

    const archivedGifts = db.prepare('SELECT * FROM gifts_archive WHERE archive_id = ?').all(archived.archive_id);
    assert.equal(archivedGifts.length, 3);
    db.close();
    persistence.close();
  });

  it('getArchivedResult returns the match and gift text for valid code and token', () => {
    const dbPath = ':memory:';
    const log = fakeLog();
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log, now: () => 2000 });

    const { code, hostToken, participantId } = store.createSession(hostInput({ participate: true }));
    const { participantId: bobId } = store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);

    const snap = store.exportSession(code);
    for (const p of snap.participants) {
      store.writeGift(code, p.token, `Gift text for ${p.assignedTo}`);
    }

    const hostParticipant = snap.participants.find((p) => p.id === participantId);
    const bobParticipant = snap.participants.find((p) => p.id === bobId);

    store.close(code, hostToken);

    // each gift names its receiver: the one you got names you, the one you sent names your match
    const hostMatch = snap.participants.find((p) => p.id === hostParticipant.assignedTo);
    assert.deepEqual(persistence.getArchivedResult(code, hostParticipant.token), {
      event: { name: null, game: null, theme: null, banner: null },
      assignedName: hostMatch.name, assignedFunFact: hostMatch.funFact,
      text: `Gift text for ${hostParticipant.id}`, image: false,
      sent: `Gift text for ${hostParticipant.assignedTo}`, sentImage: false,
    });

    const bobResult = persistence.getArchivedResult(code, bobParticipant.token);
    assert.deepEqual(bobResult.event, { name: null, game: null, theme: null, banner: null });
    assert.equal(bobResult.text, `Gift text for ${bobParticipant.id}`);
    assert.equal(bobResult.image, false);
    assert.equal(bobResult.sent, `Gift text for ${bobParticipant.assignedTo}`);
    assert.equal(bobResult.sentImage, false);
    persistence.close();
  });

  it('getArchivedResult returns the match when the session closed before any gift was written', () => {
    const store = makeStore();
    const persistence = createPersistence({ dbPath: ':memory:', store, log: fakeLog(), now: () => 2000 });
    const { code, hostToken } = store.createSession(hostInput({ participate: true }));
    const { participantId: bobId } = store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);
    const snap = store.exportSession(code);
    const bob = snap.participants.find((p) => p.id === bobId);
    const bobMatch = snap.participants.find((p) => p.id === bob.assignedTo);
    store.close(code, hostToken);

    assert.deepEqual(persistence.getArchivedResult(code, bob.token),
      { event: { name: null, game: null, theme: null, banner: null }, assignedName: bobMatch.name, assignedFunFact: bobMatch.funFact, text: null, image: false, sent: null, sentImage: false });
    persistence.close();
  });

  it('getArchivedResult returns null when the session closed before the draw', () => {
    const store = makeStore();
    const persistence = createPersistence({ dbPath: ':memory:', store, log: fakeLog(), now: () => 2000 });
    const { code, hostToken } = store.createSession(hostInput({ participate: true }));
    const { token } = store.join(code, person('Bob', 'bf'));
    store.close(code, hostToken);

    assert.equal(persistence.getArchivedResult(code, token), null);
    persistence.close();
  });

  it('getArchivedResult returns null for invalid or missing token', () => {
    const dbPath = ':memory:';
    const log = fakeLog();
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log, now: () => 2000 });

    const { code, hostToken } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);

    const snap = store.exportSession(code);
    for (const p of snap.participants) {
      store.writeGift(code, p.token, 'Gift text');
    }

    store.close(code, hostToken);

    assert.equal(persistence.getArchivedResult(code, 'invalid-token'), null);
    assert.equal(persistence.getArchivedResult(code, undefined), null);
    assert.equal(persistence.getArchivedResult(code, null), null);
    assert.equal(persistence.getArchivedResult(code, 123), null);
    assert.equal(persistence.getArchivedResult('WRONG-999', 'token-001'), null);
    persistence.close();
  });

  it('getArchivedResult handles multiple archived sessions with same code (newest first)', () => {
    const dbPath = ':memory:';
    const log = fakeLog();
    let codeCounter = 0;
    const sameCode = () => 'SAME-123';
    const store = makeStore({ genCode: sameCode });
    const persistence = createPersistence({ dbPath, store, log, now: () => 2000 + codeCounter * 1000 });

    const { code: code1, hostToken: ht1, participantId: pid1 } = store.createSession(hostInput({ participate: true }));
    store.join(code1, person('Bob', 'bf'));
    store.join(code1, person('Cy', 'cf'));
    store.draw(code1, ht1, DEADLINE);
    const snap1 = store.exportSession(code1);
    for (const p of snap1.participants) {
      store.writeGift(code1, p.token, `First session gift for ${p.id}`);
    }
    const p1 = snap1.participants.find((p) => p.id === pid1);
    codeCounter++;
    store.close(code1, ht1);

    store.dispose();
    codeCounter++;
    const { code: code2, hostToken: ht2, participantId: pid2 } = store.createSession(hostInput({ participate: true }));
    assert.equal(code2, code1);
    store.join(code2, person('Dee', 'df'));
    store.join(code2, person('Eve', 'ef'));
    store.draw(code2, ht2, DEADLINE);
    const snap2 = store.exportSession(code2);
    for (const p of snap2.participants) {
      store.writeGift(code2, p.token, `Second session gift for ${p.id}`);
    }
    const p2 = snap2.participants.find((p) => p.id === pid2);
    codeCounter++;
    store.close(code2, ht2);

    const result1 = persistence.getArchivedResult(code1, p1.token);
    assert.ok(result1.text.includes('First session'));

    const result2 = persistence.getArchivedResult(code2, p2.token);
    assert.ok(result2.text.includes('Second session'));

    persistence.close();
  });

  it('getArchivedResult returns the match with null text when participant has no giver', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const log = fakeLog();
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log, now: () => 2000 });

    const { code, hostToken, participantId } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);

    const snap = store.exportSession(code);
    for (const p of snap.participants) {
      store.writeGift(code, p.token, 'Gift text');
    }

    store.close(code, hostToken);
    persistence.close();

    const db = new DatabaseSync(dbPath);
    const [archived] = db.prepare('SELECT * FROM sessions_archive WHERE code = ?').all(code);
    db.prepare('DELETE FROM participants_archive WHERE archive_id = ? AND assigned_to = ?').run(archived.archive_id, participantId);
    db.close();

    const persistence2 = createPersistence({ dbPath, store, log, now: () => 3000 });
    const hostParticipant = snap.participants.find((p) => p.id === participantId);
    const result = persistence2.getArchivedResult(code, hostParticipant.token);
    assert.ok(result.event);
    assert.equal(result.text, null);
    assert.equal(result.assignedName, snap.participants.find((p) => p.id === hostParticipant.assignedTo).name);
    persistence2.close();
  });

  it('getArchivedResult returns the match with null text when giver has no gift', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    try {
      const log = fakeLog();
      const store = makeStore();
      const persistence = createPersistence({ dbPath, store, log, now: () => 2000 });

      const { code, hostToken, participantId } = store.createSession(hostInput({ participate: true }));
      store.join(code, person('Bob', 'bf'));
      store.join(code, person('Cy', 'cf'));
      store.draw(code, hostToken, DEADLINE);

      const snap = store.exportSession(code);
      for (const p of snap.participants) {
        store.writeGift(code, p.token, 'Gift text');
      }

      store.close(code, hostToken);
      persistence.close();

      const db = new DatabaseSync(dbPath);
      const [archived] = db.prepare('SELECT * FROM sessions_archive WHERE code = ?').all(code);
      const participants = db.prepare('SELECT * FROM participants_archive WHERE archive_id = ?').all(archived.archive_id);
      const me = participants.find((p) => p.id === participantId);
      const giver = participants.find((p) => p.assigned_to === me.id);
      db.prepare('DELETE FROM gifts_archive WHERE archive_id = ? AND giver_id = ?').run(archived.archive_id, giver.id);
      db.close();

      const persistence2 = createPersistence({ dbPath, store, log, now: () => 3000 });
      const hostParticipant = snap.participants.find((p) => p.id === participantId);
      const result = persistence2.getArchivedResult(code, hostParticipant.token);
      assert.ok(result.event);
      assert.equal(result.text, null);
      assert.equal(result.assignedName, snap.participants.find((p) => p.id === hostParticipant.assignedTo).name);
      persistence2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loadAll returns correct shape for store.restoreSessions', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const log = fakeLog();
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log, now: () => 1000 });

    const { code, hostToken } = store.createSession(hostInput({ participate: true, event: { name: 'Party', theme: 'winter', banner: 'snowflake' } }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);

    for (const p of store.exportSession(code).participants) store.writeGift(code, p.token, `gift from ${p.name}`);
    const snap = store.exportSession(code);

    const loaded = persistence.loadAll();
    assert.equal(loaded.length, 1);
    const [session] = loaded;

    assert.equal(session.code, snap.code);
    assert.equal(session.hostToken, snap.hostToken);
    assert.equal(session.hostParticipantId, snap.hostParticipantId);
    assert.equal(session.createdAt, snap.createdAt);
    assert.equal(session.state, snap.state);
    assert.deepEqual(session.event, snap.event);
    assert.deepEqual(session.boardOrder, snap.boardOrder);
    assert.deepEqual(session.claimed, snap.claimed);
    assert.deepEqual(session.participants, snap.participants);
    // gift rows carry no order of their own; compare them as a set
    const byGiver = (a, b) => (a.giverId < b.giverId ? -1 : 1);
    assert.deepEqual([...session.gifts].sort(byGiver), [...snap.gifts].sort(byGiver));
    assert.equal(session.gifts.length, 3);

    persistence.close();
  });

  it('round-trip: persist -> loadAll -> restore -> exportSession matches original', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const log = fakeLog();
    const store1 = makeStore();
    const persistence1 = createPersistence({ dbPath, store: store1, log, now: () => 1000 });

    const { code, hostToken } = store1.createSession(hostInput({ participate: true, event: { name: 'Holiday', theme: 'festive', banner: 'tree' } }));
    store1.join(code, person('Alice', 'af'));
    store1.join(code, person('Bob', 'bf'));
    store1.draw(code, hostToken, DEADLINE);

    const snap1 = store1.exportSession(code);
    for (const p of snap1.participants) {
      store1.writeGift(code, p.token, `Gift for ${p.name}`);
    }
    store1.openPresents(code, hostToken);
    const board = store1.board(code);
    store1.unwrapGift(code, hostToken, board[0].id);

    const original = store1.exportSession(code);
    persistence1.close();

    const store2 = makeStore();
    const persistence2 = createPersistence({ dbPath, store: store2, log, now: () => 1000 });
    const loaded = persistence2.loadAll();
    store2.restoreSessions(loaded);

    const restored = store2.exportSession(code);
    assert.deepEqual(restored, original);

    persistence2.close();
  });

  it('close() unsubscribes from store events', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const log = fakeLog();
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log, now: () => 1000 });

    const { code } = store.createSession(hostInput({ participate: false }));
    persistence.close();

    store.join(code, person('Bob', 'bf'));

    const db = new DatabaseSync(dbPath);
    const participants = db.prepare('SELECT * FROM participants WHERE code = ?').all(code);
    assert.equal(participants.length, 0);
    db.close();
  });

  it('close() closes database connection', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    try {
      const log = fakeLog();
      const store = makeStore();
      const persistence = createPersistence({ dbPath, store, log, now: () => 1000 });
      persistence.close();

      const db = new DatabaseSync(dbPath);
      db.prepare('SELECT * FROM sessions').all();
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persistSession rolls back on database error', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    try {
      const log = fakeLog();
      const store = makeStore();
      const persistence = createPersistence({ dbPath, store, log, now: () => 1000 });

      const { code, hostToken } = store.createSession(hostInput({ participate: true }));
      store.join(code, person('Bob', 'bf'));
      store.join(code, person('Cy', 'cf'));

      const db2 = new DatabaseSync(dbPath);
      db2.exec('DROP TABLE gifts');
      db2.close();

      store.draw(code, hostToken, DEADLINE);

      const snap = store.exportSession(code);
      for (const p of snap.participants) {
        store.writeGift(code, p.token, 'Gift text');
      }

      assert.ok(log.calls.error.length > 0);
      assert.ok(log.calls.error.some((args) => args[0] === 'persist_failed'));

      persistence.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('removeSession rolls back on archive error', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const log = fakeLog();
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log, now: () => 1000 });

    const { code, hostToken } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);

    const snap = store.exportSession(code);
    for (const p of snap.participants) {
      store.writeGift(code, p.token, 'Gift text');
    }

    const db2 = new DatabaseSync(dbPath);
    db2.exec('DROP TABLE gifts_archive');
    db2.close();

    store.close(code, hostToken);

    assert.ok(log.calls.error.length > 0);
    assert.ok(log.calls.error.some((args) => args[0] === 'archive_failed'));

    const db3 = new DatabaseSync(dbPath);
    const sessions = db3.prepare('SELECT * FROM sessions WHERE code = ?').all(code);
    assert.equal(sessions.length, 1);
    db3.close();

    persistence.close();
  });

  it('mirrors a photo on setGiftImage', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log: fakeLog(), now: () => 1000 });
    const { code, hostToken, participantId } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);
    const snap = store.exportSession(code);
    const hostParticipant = snap.participants.find((p) => p.id === participantId);
    const bytes = Buffer.from('fake-photo-bytes');
    store.setGiftImage(code, hostParticipant.token, { type: 'image/png', bytes });
    const db = new DatabaseSync(dbPath);
    const [row] = db.prepare('SELECT * FROM gift_images WHERE code = ? AND giver_id = ?').all(code, participantId);
    assert.equal(row.type, 'image/png');
    assert.deepEqual(Buffer.from(row.bytes), bytes);
    assert.ok(row.image_id);
    db.close();
    persistence.close();
  });

  it('replaces a photo on setGiftImage when one already exists', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log: fakeLog(), now: () => 1000 });
    const { code, hostToken, participantId } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);
    const snap = store.exportSession(code);
    const hostParticipant = snap.participants.find((p) => p.id === participantId);
    store.setGiftImage(code, hostParticipant.token, { type: 'image/png', bytes: Buffer.from('first') });
    const db = new DatabaseSync(dbPath);
    const before = db.prepare('SELECT * FROM gift_images WHERE code = ? AND giver_id = ?').all(code, participantId);
    assert.equal(before.length, 1);
    const imageId1 = before[0].image_id;
    db.close();
    store.setGiftImage(code, hostParticipant.token, { type: 'image/jpeg', bytes: Buffer.from('second') });
    const db2 = new DatabaseSync(dbPath);
    const after = db2.prepare('SELECT * FROM gift_images WHERE code = ? AND giver_id = ?').all(code, participantId);
    assert.equal(after.length, 1);
    assert.equal(after[0].type, 'image/jpeg');
    assert.deepEqual(Buffer.from(after[0].bytes), Buffer.from('second'));
    assert.notEqual(after[0].image_id, imageId1);
    db2.close();
    persistence.close();
  });

  it('removes a photo on setGiftImage(null)', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log: fakeLog(), now: () => 1000 });
    const { code, hostToken, participantId } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);
    const snap = store.exportSession(code);
    const hostParticipant = snap.participants.find((p) => p.id === participantId);
    store.writeGift(code, hostParticipant.token, 'text');
    store.setGiftImage(code, hostParticipant.token, { type: 'image/png', bytes: Buffer.from('photo') });
    const db = new DatabaseSync(dbPath);
    const before = db.prepare('SELECT * FROM gift_images WHERE code = ? AND giver_id = ?').all(code, participantId);
    assert.equal(before.length, 1);
    db.close();
    store.setGiftImage(code, hostParticipant.token, null);
    const db2 = new DatabaseSync(dbPath);
    const after = db2.prepare('SELECT * FROM gift_images WHERE code = ? AND giver_id = ?').all(code, participantId);
    assert.equal(after.length, 0);
    db2.close();
    persistence.close();
  });

  it('writeGift does not touch the photo row', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log: fakeLog(), now: () => 1000 });
    const { code, hostToken, participantId } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);
    const snap = store.exportSession(code);
    const hostParticipant = snap.participants.find((p) => p.id === participantId);
    store.setGiftImage(code, hostParticipant.token, { type: 'image/png', bytes: Buffer.from('photo') });
    const db = new DatabaseSync(dbPath);
    const [before] = db.prepare('SELECT * FROM gift_images WHERE code = ? AND giver_id = ?').all(code, participantId);
    const imageId1 = before.image_id;
    db.close();
    store.writeGift(code, hostParticipant.token, 'new text');
    const db2 = new DatabaseSync(dbPath);
    const [after] = db2.prepare('SELECT * FROM gift_images WHERE code = ? AND giver_id = ?').all(code, participantId);
    assert.equal(after.image_id, imageId1);
    assert.equal(after.type, 'image/png');
    assert.deepEqual(Buffer.from(after.bytes), Buffer.from('photo'));
    db2.close();
    persistence.close();
  });

  it('loadAll includes photos in the image field', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log: fakeLog(), now: () => 1000 });
    const { code, hostToken, participantId } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);
    const snap = store.exportSession(code);
    const hostParticipant = snap.participants.find((p) => p.id === participantId);
    const bytes = Buffer.from('loadAll-photo');
    store.setGiftImage(code, hostParticipant.token, { type: 'image/png', bytes });
    const [loaded] = persistence.loadAll();
    const gift = loaded.gifts.find((g) => g.giverId === participantId);
    assert.ok(gift.image);
    assert.equal(gift.image.type, 'image/png');
    assert.ok(Buffer.isBuffer(gift.image.bytes));
    assert.deepEqual(gift.image.bytes, bytes);
    persistence.close();
  });

  it('photos round-trip through store.restoreSessions', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store1 = makeStore();
    const persistence1 = createPersistence({ dbPath, store: store1, log: fakeLog(), now: () => 1000 });
    const { code, hostToken, participantId } = store1.createSession(hostInput({ participate: true }));
    store1.join(code, person('Bob', 'bf'));
    store1.join(code, person('Cy', 'cf'));
    store1.draw(code, hostToken, DEADLINE);
    const snap1 = store1.exportSession(code);
    const hostParticipant = snap1.participants.find((p) => p.id === participantId);
    const bytes = Buffer.from('round-trip');
    store1.setGiftImage(code, hostParticipant.token, { type: 'image/jpeg', bytes });
    const giftId = store1.sentGift(code, participantId).id;
    persistence1.close();
    const store2 = makeStore();
    const persistence2 = createPersistence({ dbPath, store: store2, log: fakeLog(), now: () => 1000 });
    const loaded = persistence2.loadAll();
    store2.restoreSessions(loaded);
    const retrieved = store2.giftImage(code, hostToken, giftId);
    assert.equal(retrieved.type, 'image/jpeg');
    assert.deepEqual(retrieved.bytes, bytes);
    persistence2.close();
  });

  it('archiving on close copies photos to archive and clears live rows', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log: fakeLog(), now: () => 2000 });
    const { code, hostToken, participantId } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);
    const snap = store.exportSession(code);
    const hostParticipant = snap.participants.find((p) => p.id === participantId);
    store.setGiftImage(code, hostParticipant.token, { type: 'image/png', bytes: Buffer.from('archive-photo') });
    store.close(code, hostToken);
    const db = new DatabaseSync(dbPath);
    const livePhotos = db.prepare('SELECT * FROM gift_images WHERE code = ?').all(code);
    assert.equal(livePhotos.length, 0);
    const [archived] = db.prepare('SELECT * FROM sessions_archive WHERE code = ?').all(code);
    const archivedPhotos = db.prepare('SELECT * FROM gift_images_archive WHERE archive_id = ?').all(archived.archive_id);
    assert.equal(archivedPhotos.length, 1);
    assert.equal(archivedPhotos[0].giver_id, participantId);
    assert.equal(archivedPhotos[0].type, 'image/png');
    assert.deepEqual(Buffer.from(archivedPhotos[0].bytes), Buffer.from('archive-photo'));
    db.close();
    persistence.close();
  });

  it('getArchivedResult flags when photos exist', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log: fakeLog(), now: () => 2000 });
    const { code, hostToken, participantId } = store.createSession(hostInput({ participate: true }));
    const { participantId: bobId } = store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);
    const snap = store.exportSession(code);
    for (const p of snap.participants) {
      if (p.id === participantId) store.setGiftImage(code, p.token, { type: 'image/png', bytes: Buffer.from('host-photo') });
      else store.writeGift(code, p.token, `text from ${p.name}`);
    }
    const bobParticipant = snap.participants.find((p) => p.id === bobId);
    store.close(code, hostToken);
    const result = persistence.getArchivedResult(code, bobParticipant.token);
    const bobGiver = snap.participants.find((p) => p.assignedTo === bobId);
    if (bobGiver.id === participantId) {
      assert.equal(result.image, true);
      assert.equal(result.text, null);
    } else {
      assert.equal(result.image, false);
      assert.ok(result.text);
    }
    if (bobParticipant.id === participantId) {
      assert.equal(result.sentImage, true);
      assert.equal(result.sent, null);
    } else {
      assert.equal(result.sentImage, false);
      assert.ok(result.sent);
    }
    persistence.close();
  });

  it('getArchivedImage returns the received photo', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log: fakeLog(), now: () => 2000 });
    const { code, hostToken, participantId } = store.createSession(hostInput({ participate: true }));
    const { participantId: bobId } = store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);
    const snap = store.exportSession(code);
    const hostParticipant = snap.participants.find((p) => p.id === participantId);
    const bobParticipant = snap.participants.find((p) => p.id === bobId);
    const bytes = Buffer.from('host-sent-photo');
    store.setGiftImage(code, hostParticipant.token, { type: 'image/png', bytes });
    store.writeGift(code, bobParticipant.token, 'bob text');
    store.close(code, hostToken);
    const bobReceiver = snap.participants.find((p) => p.id === hostParticipant.assignedTo);
    const receivedPhoto = persistence.getArchivedImage(code, bobReceiver.token, 'received');
    assert.equal(receivedPhoto.type, 'image/png');
    assert.ok(Buffer.isBuffer(receivedPhoto.bytes));
    assert.deepEqual(receivedPhoto.bytes, bytes);
    persistence.close();
  });

  it('getArchivedImage returns the sent photo', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log: fakeLog(), now: () => 2000 });
    const { code, hostToken, participantId } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);
    const snap = store.exportSession(code);
    const hostParticipant = snap.participants.find((p) => p.id === participantId);
    const bytes = Buffer.from('sent-photo');
    store.setGiftImage(code, hostParticipant.token, { type: 'image/jpeg', bytes });
    store.close(code, hostToken);
    const sentPhoto = persistence.getArchivedImage(code, hostParticipant.token, 'sent');
    assert.equal(sentPhoto.type, 'image/jpeg');
    assert.deepEqual(sentPhoto.bytes, bytes);
    persistence.close();
  });

  it('getArchivedImage returns null when no photo exists', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log: fakeLog(), now: () => 2000 });
    const { code, hostToken, participantId } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);
    const snap = store.exportSession(code);
    for (const p of snap.participants) store.writeGift(code, p.token, 'text only');
    const hostParticipant = snap.participants.find((p) => p.id === participantId);
    store.close(code, hostToken);
    assert.equal(persistence.getArchivedImage(code, hostParticipant.token, 'received'), null);
    assert.equal(persistence.getArchivedImage(code, hostParticipant.token, 'sent'), null);
    assert.equal(persistence.getArchivedImage(code, 'invalid-token', 'received'), null);
    persistence.close();
  });

  it('a photo-only gift persists and loads with text null', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log: fakeLog(), now: () => 1000 });
    const { code, hostToken, participantId } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);
    const snap = store.exportSession(code);
    const hostParticipant = snap.participants.find((p) => p.id === participantId);
    store.setGiftImage(code, hostParticipant.token, { type: 'image/png', bytes: Buffer.from('only-photo') });
    const db = new DatabaseSync(dbPath);
    const [giftRow] = db.prepare('SELECT * FROM gifts WHERE code = ? AND giver_id = ?').all(code, participantId);
    assert.equal(giftRow.text, null);
    db.close();
    const [loaded] = persistence.loadAll();
    const gift = loaded.gifts.find((g) => g.giverId === participantId);
    assert.equal(gift.text, null);
    assert.ok(gift.image);
    persistence.close();
  });

  it('a schema 3 database upgrades in place, keeps gifts, and accepts NULL text', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store1 = makeStore();
    const first = createPersistence({ dbPath, store: store1, log: fakeLog(), now: () => 1000 });
    const { code } = store1.createSession(hostInput({ participate: true }));
    store1.join(code, person('Bob', 'bf'));
    store1.join(code, person('Cy', 'cf'));
    first.close();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE gifts_v3 (code TEXT NOT NULL, giver_id TEXT NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL,
        opened INTEGER NOT NULL, PRIMARY KEY (code, giver_id));
      INSERT INTO gifts_v3 SELECT code, giver_id, id, text, opened FROM gifts WHERE text IS NOT NULL;
      DROP TABLE gifts;
      ALTER TABLE gifts_v3 RENAME TO gifts;
      CREATE TABLE gifts_archive_v3 (archive_id INTEGER NOT NULL, giver_id TEXT NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL,
        opened INTEGER NOT NULL, PRIMARY KEY (archive_id, giver_id));
      INSERT INTO gifts_archive_v3 SELECT archive_id, giver_id, id, text, opened FROM gifts_archive WHERE text IS NOT NULL;
      DROP TABLE gifts_archive;
      ALTER TABLE gifts_archive_v3 RENAME TO gifts_archive;
      DROP TABLE gift_images;
      DROP TABLE gift_images_archive;
      ALTER TABLE sessions DROP COLUMN game_name;
      ALTER TABLE sessions_archive DROP COLUMN game_name;
      PRAGMA user_version = 3;
    `);
    db.close();
    const persistence = createPersistence({ dbPath, store: makeStore(), log: fakeLog(), now: () => 1000 });
    const [session] = persistence.loadAll();
    assert.equal(session.code, code);
    persistence.close();
    const check = new DatabaseSync(dbPath);
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, 5);
    const insert = check.prepare('INSERT INTO gifts (code, giver_id, id, text, opened) VALUES (?, ?, ?, ?, ?)');
    insert.run('TEST-999', 'giver1', 'gift1', null, 0);
    const [row] = check.prepare('SELECT * FROM gifts WHERE code = ?').all('TEST-999');
    assert.equal(row.text, null);
    check.close();
  });

  it('startup fails with bad path', (t) => {
    // a regular file as the parent folder fails for every user, root included
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'not-a-folder'), '');
    const badPath = path.join(dir, 'not-a-folder', 'sessions.db');

    assert.throws(
      () => createPersistence({ dbPath: badPath, store: makeStore(), log: fakeLog(), now: () => 1000 }),
      (err) => err.message.includes('DB_PATH') && err.message.includes(badPath)
    );
  });

  it('startup creates a missing parent folder', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'nested', 'data', 'sessions.db');

    const persistence = createPersistence({ dbPath, store: makeStore(), log: fakeLog(), now: () => 1000 });
    persistence.close();
    assert.ok(fs.statSync(dbPath).isFile());
  });

  it('startup refuses a database from the invite-only build (schema 1)', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE sessions (code TEXT PRIMARY KEY)');
    db.exec('PRAGMA user_version = 1');
    db.close();

    assert.throws(
      () => createPersistence({ dbPath, store: makeStore(), log: fakeLog(), now: () => 1000 }),
      (err) => err.message.includes('older version') && err.message.includes('schema 1')
    );
  });

  it('startup upgrades a schema 2 database in place, keeping its sessions', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store1 = makeStore();
    const first = createPersistence({ dbPath, store: store1, log: fakeLog(), now: () => 1000 });
    const { code } = store1.createSession(hostInput({ participate: true }));
    first.close();
    // turn the file back into what the previous build wrote: no deadline columns, no photo tables, schema 2
    const db = new DatabaseSync(dbPath);
    db.exec(`
      ALTER TABLE sessions DROP COLUMN deadline; ALTER TABLE sessions_archive DROP COLUMN deadline;
      ALTER TABLE sessions DROP COLUMN game_name; ALTER TABLE sessions_archive DROP COLUMN game_name;
      DROP TABLE gift_images; DROP TABLE gift_images_archive; PRAGMA user_version = 2;
    `);
    db.close();

    const persistence = createPersistence({ dbPath, store: makeStore(), log: fakeLog(), now: () => 1000 });
    const [session] = persistence.loadAll();
    assert.equal(session.code, code);
    assert.equal(session.deadline, null);
    persistence.close();
    const check = new DatabaseSync(dbPath);
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, 5);
    check.close();
  });

  it('the deadline is mirrored, loaded back and archived', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log: fakeLog(), now: () => 1000 });
    const { code, hostToken } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Bob', 'bf'));
    store.join(code, person('Cy', 'cf'));
    store.draw(code, hostToken, DEADLINE);
    store.setDeadline(code, hostToken, DEADLINE + 60_000);
    assert.equal(persistence.loadAll()[0].deadline, DEADLINE + 60_000);
    store.close(code, hostToken);
    persistence.close();
    const db = new DatabaseSync(dbPath);
    assert.equal(db.prepare('SELECT deadline FROM sessions_archive').get().deadline, DEADLINE + 60_000);
    db.close();
  });

  it('startup refuses a database from the open-join build (schema 0)', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE sessions (code TEXT PRIMARY KEY)');
    db.close();

    assert.throws(
      () => createPersistence({ dbPath, store: makeStore(), log: fakeLog(), now: () => 1000 }),
      (err) => err.message.includes('older version') && err.message.includes('schema 0')
    );
  });

  it('startup fails on user_version mismatch with existing sessions table', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    try {
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE sessions (code TEXT PRIMARY KEY)');
      db.exec('PRAGMA user_version = 999');
      db.close();

      const log = fakeLog();
      const store = makeStore();

      assert.throws(
        () => createPersistence({ dbPath, store, log, now: () => 1000 }),
        (err) => err.message.includes('older version')
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('startup accepts fresh file and sets schema version', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    try {
      const log = fakeLog();
      const store = makeStore();
      const persistence = createPersistence({ dbPath, store, log, now: () => 1000 });

      const db = new DatabaseSync(dbPath);
      const { user_version } = db.prepare('PRAGMA user_version').get();
      assert.equal(user_version, 5);

      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
      const tableNames = tables.map((t) => t.name);
      assert.ok(tableNames.includes('sessions'));
      assert.ok(tableNames.includes('participants'));
      assert.ok(tableNames.includes('gifts'));
      assert.ok(tableNames.includes('sessions_archive'));
      assert.ok(tableNames.includes('participants_archive'));
      assert.ok(tableNames.includes('gifts_archive'));
      assert.ok(tableNames.includes('gift_images'));
      assert.ok(tableNames.includes('gift_images_archive'));

      db.close();
      persistence.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('startup fails on read-only file', { skip: process.getuid?.() === 0 }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    const dbPath = path.join(dir, 'test.db');

    try {
      const log = fakeLog();
      const store = makeStore();
      const persistence = createPersistence({ dbPath, store, log, now: () => 1000 });
      persistence.close();

      fs.chmodSync(dbPath, 0o444);

      assert.throws(
        () => createPersistence({ dbPath, store, log, now: () => 2000 }),
        (err) => err.message.includes('DB_PATH')
      );
    } finally {
      fs.chmodSync(dbPath, 0o644);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a schema 4 database upgrades in place and keeps its rows', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store1 = makeStore();
    const first = createPersistence({ dbPath, store: store1, log: fakeLog(), now: () => 1000 });
    const { code } = store1.createSession(hostInput({ participate: true, event: { name: 'Test Event', game: 'Test Game' } }));
    store1.join(code, person('Alice', 'af'));
    first.close();
    const db1 = new DatabaseSync(dbPath);
    db1.exec('ALTER TABLE sessions DROP COLUMN game_name');
    db1.exec('ALTER TABLE sessions_archive DROP COLUMN game_name');
    db1.exec('PRAGMA user_version = 4');
    db1.close();
    const persistence = createPersistence({ dbPath, store: makeStore(), log: fakeLog(), now: () => 1000 });
    const [session] = persistence.loadAll();
    assert.equal(session.code, code);
    assert.equal(session.event.name, 'Test Event');
    assert.equal(session.event.game, null);
    persistence.close();
    const check = new DatabaseSync(dbPath);
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, 5);
    const cols = check.prepare("SELECT * FROM pragma_table_info('sessions') WHERE name = 'game_name'").all();
    assert.equal(cols.length, 1);
    check.close();
  });

  it('game name round trip through loadAll and archive', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log: fakeLog(), now: () => 1000 });
    const { code, hostToken } = store.createSession(hostInput({ event: { game: 'Secret Valentine' } }));
    const [loaded] = persistence.loadAll();
    assert.equal(loaded.event.game, 'Secret Valentine');
    store.join(code, person('Alice'));
    store.join(code, person('Bob'));
    store.join(code, person('Charlie'));
    store.draw(code, hostToken, DEADLINE);
    store.close(code, hostToken);
    const archived = persistence.listArchived();
    assert.equal(archived[0].event.game, 'Secret Valentine');
    persistence.close();
  });

  it('event_changed is persisted and loadAll reflects the new event', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log: fakeLog(), now: () => 1000 });
    const { code } = store.createSession(hostInput({ event: { name: 'Old Event', game: 'Old Game', theme: 'winter', banner: 'old.png' } }));
    store.setEvent(code, { name: 'New Event', game: 'New Game', theme: 'festive', banner: 'new.png' });
    const [loaded] = persistence.loadAll();
    assert.equal(loaded.event.name, 'New Event');
    assert.equal(loaded.event.game, 'New Game');
    assert.equal(loaded.event.theme, 'festive');
    assert.equal(loaded.event.banner, 'new.png');
    persistence.close();
  });

  it('remove() purges live rows and leaves nothing in archive tables, while end() archives', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log: fakeLog(), now: () => 1000 });
    const { code: code1, hostToken: ht1 } = store.createSession(hostInput({ participate: true }));
    store.join(code1, person('Alice'));
    store.join(code1, person('Bob'));
    store.draw(code1, ht1, DEADLINE);
    const snap1 = store.exportSession(code1);
    for (const p of snap1.participants) store.writeGift(code1, p.token, 'gift');
    store.setGiftImage(code1, snap1.participants[0].token, { type: 'image/png', bytes: Buffer.from('x') });
    store.remove(code1);
    const db = new DatabaseSync(dbPath);
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM sessions WHERE code = ?').get(code1).cnt, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM participants WHERE code = ?').get(code1).cnt, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM gifts WHERE code = ?').get(code1).cnt, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM gift_images WHERE code = ?').get(code1).cnt, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM sessions_archive').get().cnt, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM participants_archive').get().cnt, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM gifts_archive').get().cnt, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM gift_images_archive').get().cnt, 0);
    db.close();
    const { code: code2, hostToken: ht2 } = store.createSession(hostInput({ participate: true }));
    store.join(code2, person('Charlie'));
    store.join(code2, person('Dana'));
    store.draw(code2, ht2, DEADLINE);
    const snap2 = store.exportSession(code2);
    for (const p of snap2.participants) store.writeGift(code2, p.token, 'gift2');
    store.end(code2);
    const db2 = new DatabaseSync(dbPath);
    assert.equal(db2.prepare('SELECT COUNT(*) AS cnt FROM sessions WHERE code = ?').get(code2).cnt, 0);
    assert.equal(db2.prepare('SELECT COUNT(*) AS cnt FROM sessions_archive').get().cnt, 1);
    assert.ok(db2.prepare('SELECT COUNT(*) AS cnt FROM participants_archive').get().cnt > 0);
    assert.ok(db2.prepare('SELECT COUNT(*) AS cnt FROM gifts_archive').get().cnt > 0);
    db2.close();
    persistence.close();
  });

  it('listArchived returns correct counts and order with two archived sessions', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store = makeStore();
    let nowValue = 1000;
    const persistence = createPersistence({ dbPath, store, log: fakeLog(), now: () => nowValue });
    const { code: code1, hostToken: ht1 } = store.createSession(hostInput({ participate: true, event: { name: 'First' } }));
    store.join(code1, person('Alice'));
    store.join(code1, person('Bob'));
    store.draw(code1, ht1, DEADLINE);
    const snap1 = store.exportSession(code1);
    for (const p of snap1.participants) store.writeGift(code1, p.token, 'gift1');
    nowValue = 2000;
    store.close(code1, ht1);
    const { code: code2, hostToken: ht2 } = store.createSession(hostInput({ participate: true, event: { name: 'Second' } }));
    store.join(code2, person('Charlie'));
    store.join(code2, person('Dana'));
    store.draw(code2, ht2, DEADLINE);
    const snap2 = store.exportSession(code2);
    for (const p of snap2.participants) store.writeGift(code2, p.token, 'gift2');
    store.openPresents(code2, ht2);
    store.board(code2).forEach((box) => store.unwrapGift(code2, ht2, box.id));
    store.deliver(code2, ht2);
    store.claimGift(code2, snap2.participants[0].token);
    nowValue = 3000;
    store.close(code2, ht2);
    const archived = persistence.listArchived();
    assert.equal(archived.length, 2);
    assert.equal(archived[0].code, code2);
    assert.equal(archived[0].closedAt, 3000);
    assert.equal(archived[0].event.name, 'Second');
    assert.equal(archived[0].participants, 3);
    assert.equal(archived[0].gifts, 3);
    assert.equal(archived[0].opened, 3);
    assert.equal(archived[0].claimed, 1);
    assert.equal(archived[1].code, code1);
    assert.equal(archived[1].closedAt, 2000);
    assert.equal(archived[1].event.name, 'First');
    assert.equal(archived[1].participants, 3);
    assert.equal(archived[1].gifts, 3);
    assert.equal(archived[1].opened, 0);
    assert.equal(archived[1].claimed, 0);
    persistence.close();
  });

  it('deleteArchived returns true then false and removes photo rows', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log: fakeLog(), now: () => 2000 });
    const { code, hostToken } = store.createSession(hostInput({ participate: true }));
    store.join(code, person('Alice'));
    store.join(code, person('Bob'));
    store.draw(code, hostToken, DEADLINE);
    const snap = store.exportSession(code);
    for (const p of snap.participants) {
      store.writeGift(code, p.token, 'gift');
      store.setGiftImage(code, p.token, { type: 'image/png', bytes: Buffer.from('photo') });
    }
    store.close(code, hostToken);
    const archived = persistence.listArchived();
    assert.equal(archived.length, 1);
    const archiveId = archived[0].archiveId;
    const db = new DatabaseSync(dbPath);
    assert.ok(db.prepare('SELECT COUNT(*) AS cnt FROM gift_images_archive WHERE archive_id = ?').get(archiveId).cnt > 0);
    db.close();
    assert.equal(persistence.deleteArchived(archiveId), true);
    assert.equal(persistence.deleteArchived(archiveId), false);
    const db2 = new DatabaseSync(dbPath);
    assert.equal(db2.prepare('SELECT COUNT(*) AS cnt FROM sessions_archive WHERE archive_id = ?').get(archiveId).cnt, 0);
    assert.equal(db2.prepare('SELECT COUNT(*) AS cnt FROM participants_archive WHERE archive_id = ?').get(archiveId).cnt, 0);
    assert.equal(db2.prepare('SELECT COUNT(*) AS cnt FROM gifts_archive WHERE archive_id = ?').get(archiveId).cnt, 0);
    assert.equal(db2.prepare('SELECT COUNT(*) AS cnt FROM gift_images_archive WHERE archive_id = ?').get(archiveId).cnt, 0);
    db2.close();
    persistence.close();
  });

  it('getArchivedResult includes event field with all event properties', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'test.db');
    const store = makeStore();
    const persistence = createPersistence({ dbPath, store, log: fakeLog(), now: () => 2000 });
    const { code, hostToken, participantId } = store.createSession(hostInput({
      participate: true,
      event: { name: 'Holiday Party', game: 'Secret Valentine', theme: 'festive', banner: 'tree.png' },
    }));
    store.join(code, person('Alice'));
    store.join(code, person('Bob'));
    store.draw(code, hostToken, DEADLINE);
    const snap = store.exportSession(code);
    for (const p of snap.participants) store.writeGift(code, p.token, 'gift');
    const hostParticipant = snap.participants.find((p) => p.id === participantId);
    store.close(code, hostToken);
    const result = persistence.getArchivedResult(code, hostParticipant.token);
    assert.deepEqual(result.event, { name: 'Holiday Party', game: 'Secret Valentine', theme: 'festive', banner: 'tree.png' });
    persistence.close();
  });
});
