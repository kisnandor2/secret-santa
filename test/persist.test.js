import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createStore } from '../src/store.js';
import { createPersistence, SCHEMA_VERSION } from '../src/persist.js';
import { silentLog } from '../src/log.js';
import { fakeTimers } from './helpers/fakeTimers.js';
import { seededRandomInt } from './helpers/rng.js';
import { startTestServer } from './helpers/server.js';
import { openSocket, createSession, inviteGuest } from './helpers/wsClient.js';
import { DAY_MS, person, hostInput } from './helpers/fixtures.js';
import { createApp } from '../src/app.js';

const LIFETIME = 7 * DAY_MS;

let dir;
let dbPath;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-persist-'));
  dbPath = path.join(dir, 'sessions.db');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const makeStore = (timers, opts = {}) => createStore({
  maxSessions: 20, maxParticipants: 50,
  randomInt: seededRandomInt(42), timers, now: timers.now,
  onListenerError: (e) => { throw e; },
  ...opts,
});

const open = (store, timers) => createPersistence({ dbPath, store, log: silentLog, now: timers?.now });

const tokenOf = (store, code, participantId) =>
  store.exportSession(code).participants.find((p) => p.id === participantId).token;

// host + invited guests, each with their token
const room = (store, names, { participate = true } = {}) => {
  const host = store.createSession(hostInput({ participate }));
  const guests = names.map((name) => {
    const { participantId } = store.invite(host.code, host.hostToken, person(name, `${name} fact`));
    return { name, participantId, token: tokenOf(store, host.code, participantId) };
  });
  return { ...host, guests };
};

const query = (sql, ...params) => {
  const db = new DatabaseSync(dbPath);
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
};

const columns = (table) => query(`PRAGMA table_info(${table})`).map((c) => c.name);

describe('persist', () => {
  it('mirrors create, invite, remove and draw into sqlite with every field', () => {
    const timers = fakeTimers();
    const store = makeStore(timers);
    const persistence = open(store, timers);

    const r = room(store, ['Bob', 'Cy', 'Dee']);
    store.removeParticipant(r.code, r.hostToken, r.guests[1].participantId);
    store.markOpened(r.code, r.guests[0].participantId);
    store.markDelivery(r.code, { kind: 'invite', participantId: r.guests[0].participantId, status: 'sent' });
    store.markDelivery(r.code, { kind: 'organiser', status: 'failed' });
    store.draw(r.code, r.hostToken);

    assert.deepEqual(persistence.loadAll(), [store.exportSession(r.code)]);
    const [row] = persistence.loadAll();
    assert.equal(row.state, 'submitting');
    assert.equal(row.host.delivery, 'failed');
    assert.deepEqual(row.participants.map((p) => p.name), ['Host', 'Bob', 'Dee']);
    assert.ok(row.participants.every((p) => p.assignedTo && p.email));
    assert.equal(row.participants[1].opened, true);
    assert.equal(row.gifts.length, 3);
    persistence.close();
  });

  it('mirrors each later stage: the gift order and the gift emails', () => {
    const timers = fakeTimers();
    const store = makeStore(timers);
    const persistence = open(store, timers);
    const r = room(store, ['Bob', 'Cy']);
    store.draw(r.code, r.hostToken);

    store.closeSubmissions(r.code, r.hostToken);
    let [row] = persistence.loadAll();
    assert.equal(row.state, 'presenting');
    assert.deepEqual(row.giftOrder, store.exportSession(r.code).giftOrder);

    store.closePresentation(r.code, r.hostToken);
    [row] = persistence.loadAll();
    assert.equal(row.state, 'concluded');
    assert.ok(row.participants.every((p) => p.delivery.gift === 'pending'));
    assert.deepEqual(row, store.exportSession(r.code));
    persistence.close();
  });

  it('a fun fact change is mirrored', () => {
    const timers = fakeTimers();
    const store = makeStore(timers);
    const persistence = open(store, timers);
    const r = room(store, ['Bob']);
    store.setFunFact(r.code, r.guests[0].token, 'juggles');
    assert.equal(persistence.loadAll()[0].participants[1].funFact, 'juggles');
    persistence.close();
  });

  it('removes a session from the live tables when it is closed or expires', () => {
    const timers = fakeTimers();
    const store = makeStore(timers);
    const persistence = open(store, timers);

    const a = room(store, []);
    room(store, []);
    assert.equal(persistence.loadAll().length, 2);
    store.close(a.code, a.hostToken);
    assert.equal(persistence.loadAll().length, 1);
    timers.advance(LIFETIME);
    assert.equal(persistence.loadAll().length, 0);
    assert.equal(query('SELECT * FROM participants').length, 0);
    assert.equal(query('SELECT * FROM gifts').length, 0);
    persistence.close();
  });

  it('archives a drawn session on close: each token gets only its own result', () => {
    const timers = fakeTimers();
    const store = makeStore(timers);
    const persistence = open(store, timers);

    const r = room(store, ['Bob', 'Cy']);
    store.draw(r.code, r.hostToken);
    const expected = new Map([[r.hostToken, store.resultFor(r.code, r.participantId)],
      ...r.guests.map((g) => [g.token, store.resultFor(r.code, g.participantId)])]);
    store.close(r.code, r.hostToken);

    for (const [token, result] of expected) assert.deepEqual(persistence.getArchivedResult(r.code, token), result);
    assert.equal(persistence.getArchivedResult(r.code, 'not-a-real-token'), null);
    assert.equal(persistence.getArchivedResult(r.code, undefined), null);
    assert.equal(persistence.getArchivedResult('NOPE-999', r.guests[0].token), null);
    persistence.close();
  });

  it('an early close is archived as concluded, with the event, its decoration and the gifts', () => {
    const timers = fakeTimers();
    const store = makeStore(timers);
    const persistence = open(store, timers);
    const r = room(store, ['Bob', 'Cy']);
    store.draw(r.code, r.hostToken);
    store.closeSubmissions(r.code, r.hostToken);
    const snap = store.exportSession(r.code);
    timers.advance(1000);
    store.close(r.code, r.hostToken);

    const [archived] = query('SELECT * FROM sessions_archive');
    assert.equal(archived.state, 'concluded');
    assert.equal(archived.closed_at, 1000);
    assert.deepEqual(
      [archived.event_name, archived.end_date, archived.time_zone, archived.ends_at, archived.theme, archived.host_name],
      [snap.event.name, snap.event.endDate, snap.event.timeZone, snap.event.endsAt, snap.event.theme, 'Host']);
    assert.deepEqual(JSON.parse(archived.gift_order), snap.giftOrder);
    const gifts = query('SELECT id, giver_id FROM gifts_archive WHERE archive_id = ? ORDER BY seq', archived.archive_id);
    assert.deepEqual(gifts.map((g) => ({ id: g.id, giverId: g.giver_id })), snap.gifts);
    persistence.close();
  });

  it('the archive never keeps email addresses', () => {
    const timers = fakeTimers();
    const store = makeStore(timers);
    const persistence = open(store, timers);
    const r = room(store, ['Bob', 'Cy']);
    store.draw(r.code, r.hostToken);
    store.close(r.code, r.hostToken);

    for (const table of ['sessions_archive', 'participants_archive', 'gifts_archive']) {
      assert.ok(!columns(table).some((c) => c.includes('email')), table);
      const dump = JSON.stringify(query(`SELECT * FROM ${table}`));
      assert.ok(!dump.includes('@example.com'), `${table} contains an email address`);
    }
    persistence.close();
  });

  it('a session that closed before the draw is archived with no result', () => {
    const timers = fakeTimers();
    const store = makeStore(timers);
    const persistence = open(store, timers);
    const r = room(store, ['Bob'], { participate: false });
    store.close(r.code, r.hostToken);
    assert.equal(persistence.getArchivedResult(r.code, r.guests[0].token), null);
    assert.equal(query('SELECT state FROM sessions_archive')[0].state, 'waiting');
    persistence.close();
  });

  it('reusing a closed session code does not leak the old archive into the new one', () => {
    const timers = fakeTimers();
    const store = makeStore(timers, { genCode: () => 'SAME-123' });
    const persistence = open(store, timers);

    const first = room(store, ['Bob', 'Cy']);
    store.draw(first.code, first.hostToken);
    const firstBob = store.resultFor(first.code, first.guests[0].participantId);
    store.close(first.code, first.hostToken);

    const second = room(store, ['Bob', 'Dee']);
    assert.equal(second.code, first.code);
    store.draw(second.code, second.hostToken);
    const secondBob = store.resultFor(second.code, second.guests[0].participantId);
    store.close(second.code, second.hostToken);

    assert.deepEqual(persistence.getArchivedResult(first.code, first.guests[0].token), firstBob);
    assert.deepEqual(persistence.getArchivedResult(first.code, second.guests[0].token), secondBob);
    persistence.close();
  });

  it('a fresh store restores every session from the same file, independently', () => {
    const timers = fakeTimers();
    const store = makeStore(timers);
    const persistence = open(store, timers);
    const a = room(store, ['Bob', 'Cy']);
    store.draw(a.code, a.hostToken);
    store.closeSubmissions(a.code, a.hostToken);
    const b = room(store, ['Dee', 'Eve']);
    const c = room(store, ['Fay']);
    store.close(c.code, c.hostToken);
    const expected = [store.exportSession(a.code), store.exportSession(b.code)];
    persistence.close(); // simulates a crash: no 'closed' event, rows stay on disk

    const store2 = makeStore(timers);
    const persistence2 = open(store2, timers);
    const { restored, expired } = store2.restoreSessions(persistence2.loadAll());
    assert.deepEqual(restored.sort(), [a.code, b.code].sort());
    assert.deepEqual(expired, []);
    for (const snap of expected) assert.deepEqual(store2.exportSession(snap.code), snap);
    assert.deepEqual(store2.authenticate(a.code, a.hostToken), { role: 'host', participantId: a.participantId });
    persistence2.close();
  });

  describe('opening the database', () => {
    it('fails fast with a clear error if the file cannot be created', () => {
      const store = makeStore(fakeTimers());
      const badPath = path.join(dir, 'missing-subdir', 'sessions.db');
      assert.throws(
        () => createPersistence({ dbPath: badPath, store, log: silentLog }),
        (err) => err.message.includes('DB_PATH') && err.message.includes(badPath),
      );
    });

    // root ignores file permissions, e.g. in the Docker test stage
    it('fails fast if an existing file is read-only', { skip: process.getuid?.() === 0 }, () => {
      open(makeStore(fakeTimers())).close();
      fs.chmodSync(dbPath, 0o444);
      assert.throws(() => open(makeStore(fakeTimers())), /DB_PATH/);
    });

    it('fails fast on a database from a newer version of the app', () => {
      const db = new DatabaseSync(dbPath);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
      db.close();
      assert.throws(() => open(makeStore(fakeTimers())), (err) => err.message.includes('DB_PATH') && err.message.includes('newer'));
    });

    it('createApp refuses to start (never listens) if DB_PATH is not writable', () => {
      const badPath = path.join(dir, 'missing-subdir', 'sessions.db');
      assert.throws(() => createApp({ PORT: 0, DB_PATH: badPath, log: silentLog }), (err) => err.message.includes('DB_PATH'));
    });

    it('a fresh file gets the current schema, and every open is recorded', () => {
      const timers = fakeTimers();
      open(makeStore(timers), timers).close();
      assert.equal(query('PRAGMA user_version')[0].user_version, SCHEMA_VERSION);
      assert.ok(columns('participants').includes('email'));
      assert.deepEqual(query('SELECT value FROM app_meta WHERE key = ?', 'opened_at'), [{ value: '0' }]);
      timers.advance(5000);
      open(makeStore(timers), timers).close();
      assert.equal(query('PRAGMA user_version')[0].user_version, SCHEMA_VERSION);
      assert.deepEqual(query('SELECT value FROM app_meta WHERE key = ?', 'opened_at'), [{ value: '5000' }]);
    });
  });

  describe('migration from the open-join schema (version 0)', () => {
    const V0 = `
      CREATE TABLE sessions (code TEXT PRIMARY KEY, host_token TEXT NOT NULL, host_participant_id TEXT,
        created_at INTEGER NOT NULL, state TEXT NOT NULL);
      CREATE TABLE participants (id TEXT PRIMARY KEY, code TEXT NOT NULL, seq INTEGER NOT NULL, token TEXT NOT NULL,
        name TEXT NOT NULL, name_key TEXT NOT NULL, fun_fact TEXT NOT NULL, is_host INTEGER NOT NULL, assigned_to TEXT);
      CREATE INDEX idx_participants_code ON participants(code);
      CREATE TABLE sessions_archive (archive_id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL,
        host_token TEXT NOT NULL, host_participant_id TEXT, created_at INTEGER NOT NULL, state TEXT NOT NULL,
        closed_at INTEGER NOT NULL);
      CREATE INDEX idx_sessions_archive_code ON sessions_archive(code);
      CREATE TABLE participants_archive (archive_id INTEGER NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL,
        token TEXT NOT NULL, name TEXT NOT NULL, name_key TEXT NOT NULL, fun_fact TEXT NOT NULL,
        is_host INTEGER NOT NULL, assigned_to TEXT, PRIMARY KEY (archive_id, id));
    `;

    function writeV0({ breakIt = false } = {}) {
      const db = new DatabaseSync(dbPath);
      db.exec(V0);
      // a live, drawn open-join session: host -> bob -> cy -> host
      db.prepare("INSERT INTO sessions VALUES ('LIVE-111', 'tok-host', 'p-host', 1000, 'drawn')").run();
      const p = db.prepare('INSERT INTO participants VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
      p.run('p-host', 'LIVE-111', 0, 'tok-host', 'Host', 'host', 'hf', 1, 'p-bob');
      p.run('p-bob', 'LIVE-111', 1, 'tok-bob', 'Bob', 'bob', 'bf', 0, 'p-cy');
      p.run('p-cy', 'LIVE-111', 2, 'tok-cy', 'Cy', 'cy', 'cf', 0, 'p-host');
      // an already archived one
      db.prepare("INSERT INTO sessions_archive (code, host_token, host_participant_id, created_at, state, closed_at) VALUES ('OLD-222', 'tok-old', NULL, 1, 'drawn', 2)").run();
      const a = db.prepare('INSERT INTO participants_archive VALUES (1, ?, ?, ?, ?, ?, ?, 0, ?)');
      a.run('o-ann', 0, 'tok-ann', 'Ann', 'ann', 'af', 'o-ben');
      a.run('o-ben', 1, 'tok-ben', 'Ben', 'ben', 'bf2', 'o-ann');
      if (breakIt) db.exec('CREATE VIEW gifts_archive AS SELECT 1');
      db.close();
    }

    it('archives live open-join sessions, so their results stay retrievable, and upgrades the schema', () => {
      writeV0();
      const timers = fakeTimers();
      timers.advance(9000);
      const persistence = open(makeStore(timers), timers);

      assert.equal(query('PRAGMA user_version')[0].user_version, SCHEMA_VERSION);
      assert.deepEqual(persistence.loadAll(), []);
      assert.deepEqual(persistence.getArchivedResult('LIVE-111', 'tok-host'), { assignedName: 'Bob', assignedFunFact: 'bf' });
      assert.deepEqual(persistence.getArchivedResult('LIVE-111', 'tok-bob'), { assignedName: 'Cy', assignedFunFact: 'cf' });
      assert.deepEqual(persistence.getArchivedResult('LIVE-111', 'tok-cy'), { assignedName: 'Host', assignedFunFact: 'hf' });
      assert.deepEqual(persistence.getArchivedResult('OLD-222', 'tok-ann'), { assignedName: 'Ben', assignedFunFact: 'bf2' });
      const migrated = query("SELECT state, closed_at, event_name FROM sessions_archive WHERE code = 'LIVE-111'");
      assert.deepEqual(migrated, [{ state: 'drawn', closed_at: 9000, event_name: null }]);
      for (const table of ['sessions', 'participants', 'gifts']) assert.equal(query(`SELECT * FROM ${table}`).length, 0);
      assert.ok(columns('sessions').includes('ends_at'));
      assert.ok(columns('participants').includes('email_key'));
      assert.ok(columns('sessions_archive').includes('gift_order'));
      persistence.close();
    });

    it('the upgraded file works like a fresh one', () => {
      writeV0();
      const timers = fakeTimers();
      const store = makeStore(timers);
      const persistence = open(store, timers);
      const r = room(store, ['Bob', 'Cy']);
      store.draw(r.code, r.hostToken);
      assert.deepEqual(persistence.loadAll(), [store.exportSession(r.code)]);
      store.close(r.code, r.hostToken);
      assert.ok(persistence.getArchivedResult(r.code, r.guests[0].token));
      persistence.close();
    });

    it('a failed migration is rolled back and leaves the file as it was', () => {
      writeV0({ breakIt: true });
      assert.throws(() => open(makeStore(fakeTimers())), /DB_PATH/);
      assert.equal(query('PRAGMA user_version')[0].user_version, 0);
      assert.deepEqual(query('SELECT code, state FROM sessions'), [{ code: 'LIVE-111', state: 'drawn' }]);
      assert.equal(query('SELECT * FROM participants').length, 3);
      assert.equal(query('SELECT * FROM sessions_archive').length, 1);
    });
  });

  describe('through the app', () => {
    async function drawnRoom(srv) {
      const { body: { code, hostToken, participantId } } = await createSession(srv.base);
      const bob = inviteGuest(srv.app.store, code, hostToken, 'Bob', 'bf');
      inviteGuest(srv.app.store, code, hostToken, 'Cy', 'cf');
      const hostWs = await openSocket(srv.wsUrl, { auth: { code, token: hostToken } });
      await hostWs.next('welcome');
      hostWs.send({ type: 'start_draw' });
      await hostWs.next('draw_complete');
      const hostResult = await hostWs.next('draw_result');
      await hostWs.close();
      return { code, hostToken, hostPid: participantId, bob, hostResult };
    }

    const endInThePast = (code) => {
      const db = new DatabaseSync(dbPath);
      db.prepare('UPDATE sessions SET ends_at = ? WHERE code = ?').run(Date.now() - 1000, code);
      db.close();
    };

    it('a session survives a full app restart against the same DB_PATH', async () => {
      const serverA = await startTestServer({ DB_PATH: dbPath });
      const { code, hostToken, hostPid, bob, hostResult } = await drawnRoom(serverA);
      // a crash, not a clean shutdown: no 'closed' event, so the rows must survive
      await serverA.app.close();

      const serverB = await startTestServer({ DB_PATH: dbPath });
      try {
        const bobWs = await openSocket(serverB.wsUrl, { auth: { code, token: bob.token } });
        assert.equal((await bobWs.next('welcome')).state, 'submitting');
        assert.notEqual((await bobWs.next('draw_result')).assignedName, 'Bob');
        await bobWs.close();

        const hostWs = await openSocket(serverB.wsUrl, { auth: { code, token: hostToken } });
        assert.equal((await hostWs.next('welcome')).participantId, hostPid);
        assert.equal((await hostWs.next('draw_result')).assignedName, hostResult.assignedName);
        await hostWs.close();
      } finally {
        await serverB.close();
      }
    });

    it('a session whose end date passed while down is archived, not just dropped', async () => {
      const serverA = await startTestServer({ DB_PATH: dbPath });
      const { code, bob } = await drawnRoom(serverA);
      const bobExpected = serverA.app.store.resultFor(code, bob.pid);
      await serverA.app.close();
      endInThePast(code);

      const serverB = await startTestServer({ DB_PATH: dbPath });
      try {
        assert.equal(serverB.app.store.size(), 0);
        assert.equal(serverB.app.persistence.loadAll().length, 0);
        const res = await fetch(`${serverB.base}/api/sessions/${code}/result?token=${encodeURIComponent(bob.token)}`);
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), bobExpected);
      } finally {
        await serverB.close();
      }
    });

    it('GET /api/sessions/:code/result is 404 for a wrong or missing token, and when persistence is disabled', async () => {
      const serverA = await startTestServer({ DB_PATH: dbPath });
      const { code, bob } = await drawnRoom(serverA);
      await serverA.app.close();
      endInThePast(code);

      const serverB = await startTestServer({ DB_PATH: dbPath });
      try {
        assert.equal((await fetch(`${serverB.base}/api/sessions/${code}/result?token=wrong-token`)).status, 404);
        assert.equal((await fetch(`${serverB.base}/api/sessions/${code}/result`)).status, 404);
      } finally {
        await serverB.close();
      }

      const serverC = await startTestServer({}); // no DB_PATH: persistence disabled
      try {
        const res = await fetch(`${serverC.base}/api/sessions/${code}/result?token=${encodeURIComponent(bob.token)}`);
        assert.equal(res.status, 404);
      } finally {
        await serverC.close();
      }
    });
  });
});
