import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { startTestServer } from './helpers/server.js';
import { openSocket, closeAllClients, createSession, joinSession, setupRoom } from './helpers/wsClient.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const soon = () => Date.now() + 86_400_000;

function createTestJpeg() {
  const exifSegment = Buffer.from([
    0xff, 0xe1, 0x00, 0x12, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00,
  ]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    exifSegment,
    Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]),
    Buffer.from([0x11, 0x22]),
    Buffer.from([0xff, 0xd9]),
  ]);
}

// polls a server-side condition that settles asynchronously, such as a closed socket leaving the registry
async function eventually(check, { timeout = 1000 } = {}) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await wait(10);
  }
}

// everyone who gets a match and a gift: the guests, plus the host when they take part
const members = (room) => (room.host.pid ? [room.host, ...room.people] : room.people);

// each stage helper waits for the frame that proves the stage was reached, never for "the next" frame,
// which may be an older one still unread
async function drawRoom(room) {
  room.host.ws.send({ type: 'start_draw', deadline: soon() });
  for (const m of members(room)) await m.ws.waitFor('match', () => true);
  await room.host.ws.waitFor('board', (b) => b.state === 'drawn');
}

async function writeAll(room) {
  await drawRoom(room);
  const all = members(room);
  for (const m of all) m.ws.send({ type: 'write_gift', text: `gift from ${m.name}` });
  await room.host.ws.waitFor('board', (b) => b.state === 'drawn' && b.boxes.length === all.length);
}

async function openAll(room) {
  await writeAll(room);
  room.host.ws.send({ type: 'open_presents' });
  return room.host.ws.waitFor('board', (b) => b.state === 'opened');
}

async function unwrapAll(room) {
  const opened = await openAll(room);
  for (const box of opened.boxes) room.host.ws.send({ type: 'unwrap_gift', id: box.id });
  await room.host.ws.waitFor('board', (b) => b.state === 'opened' && b.boxes.every((box) => box.opened));
}

async function deliverAll(room) {
  await unwrapAll(room);
  room.host.ws.send({ type: 'deliver' });
  for (const m of members(room)) await m.ws.waitFor('own_gift', () => true);
}

describe('ws hub', () => {
  let srv;
  before(async () => { srv = await startTestServer(); });
  after(async () => { await srv.close(); });
  afterEach(() => closeAllClients());

  describe('auth', () => {
    it('missing auth message closes 4001', async () => {
      const c = await openSocket(srv.wsUrl);
      c.send({ type: 'start_draw', deadline: soon() });
      const { code, reason } = await c.closed;
      assert.equal(code, 4001);
      assert.equal(reason, 'auth required');
      assert.equal(c.messages.length, 0);
    });

    it('bad code closes 4004', async () => {
      const c = await openSocket(srv.wsUrl);
      c.send({ type: 'auth', code: 'not-a-code', token: 'x' });
      const { code } = await c.closed;
      assert.equal(code, 4004);
      assert.equal(c.messages.length, 0);
    });

    it('unknown code closes 4004', async () => {
      const c = await openSocket(srv.wsUrl);
      c.send({ type: 'auth', code: 'FROSTY-999', token: 'x' });
      const { code } = await c.closed;
      assert.equal(code, 4004);
      assert.equal(c.messages.length, 0);
    });

    it('wrong token closes 4001', async () => {
      const { body } = await createSession(srv.base);
      const c = await openSocket(srv.wsUrl);
      c.send({ type: 'auth', code: body.code, token: 'wrong' });
      const { code } = await c.closed;
      assert.equal(code, 4001);
      assert.equal(c.messages.length, 0);
    });

    it('auth timeout closes 1008', async () => {
      const c = await openSocket(srv.wsUrl);
      const { code, reason } = await c.closed;
      assert.equal(code, 1008);
      assert.equal(reason, 'auth timeout');
    });

    it('valid host gets welcome with correct role and participantId', async () => {
      const { body } = await createSession(srv.base);
      const c = await openSocket(srv.wsUrl, { auth: { code: body.code, token: body.hostToken } });
      const w = await c.next('welcome');
      assert.equal(w.role, 'host');
      assert.equal(w.code, body.code);
      assert.equal(w.participantId, body.participantId);
      assert.equal(w.name, 'Host');
      assert.equal(w.state, 'waiting');
      assert.ok(w.event);
      assert.deepEqual(await c.next('stage'), { type: 'stage', state: 'waiting', deadline: null });
      await c.next('participants_update');
      await c.next('board');
    });

    it('valid participant gets welcome with correct role and participantId', async () => {
      const { body } = await createSession(srv.base);
      const joined = await joinSession(srv.base, body.code, { name: 'Alice', funFact: 'fact' });
      const c = await openSocket(srv.wsUrl, { auth: { code: body.code, token: joined.body.token } });
      const w = await c.next('welcome');
      assert.equal(w.role, 'participant');
      assert.equal(w.participantId, joined.body.participantId);
      assert.equal(w.name, 'Alice');
      assert.deepEqual(await c.next('stage'), { type: 'stage', state: 'waiting', deadline: null });
      await c.none('board');
      await c.none('participants_update');
    });

    it('message before auth is treated as auth', async () => {
      const { body } = await createSession(srv.base);
      const c = await openSocket(srv.wsUrl);
      c.send({ type: 'auth', code: body.code, token: body.hostToken });
      const w = await c.next('welcome');
      assert.equal(w.role, 'host');
    });

    it('invalid JSON before auth closes with 4001', async () => {
      const c = await openSocket(srv.wsUrl);
      c.send('{not json');
      const { code } = await c.closed;
      assert.equal(code, 4001);
    });

    it('non-auth message object before auth closes with 4001', async () => {
      const c = await openSocket(srv.wsUrl);
      c.send({ type: 'start_draw', deadline: soon() });
      const { code } = await c.closed;
      assert.equal(code, 4001);
    });
  });

  describe('after auth: bad frames', () => {
    it('non-JSON gives INVALID_INPUT', async () => {
      const room = await setupRoom(srv, { guests: 1 });
      room.host.ws.send('{not json');
      const e = await room.host.ws.next('error');
      assert.equal(e.error, 'INVALID_INPUT');
      assert.equal(e.re, null);
      assert.equal(room.host.ws.ws.readyState, WebSocket.OPEN);
    });

    it('non-object gives INVALID_INPUT', async () => {
      const room = await setupRoom(srv, { guests: 1 });
      room.host.ws.send('"text"');
      const e = await room.host.ws.next('error');
      assert.equal(e.error, 'INVALID_INPUT');
      assert.equal(e.re, null);
    });

    it('array gives INVALID_INPUT', async () => {
      const room = await setupRoom(srv, { guests: 1 });
      room.host.ws.send([1, 2, 3]);
      const e = await room.host.ws.next('error');
      assert.equal(e.error, 'INVALID_INPUT');
      assert.equal(e.re, null);
    });

    it('JSON without type gives INVALID_INPUT', async () => {
      const room = await setupRoom(srv, { guests: 1 });
      room.host.ws.send({ foo: 'bar' });
      const e = await room.host.ws.next('error');
      assert.equal(e.error, 'INVALID_INPUT');
      assert.equal(e.re, null);
    });

    it('binary frame gives INVALID_INPUT', async () => {
      const room = await setupRoom(srv, { guests: 1 });
      room.host.ws.ws.send(Buffer.from('binary'), { binary: true });
      const e = await room.host.ws.next('error');
      assert.equal(e.error, 'INVALID_INPUT');
      assert.equal(e.re, null);
    });

    it('unknown type gives INVALID_INPUT', async () => {
      const room = await setupRoom(srv, { guests: 1 });
      room.host.ws.send({ type: 'dance' });
      const e = await room.host.ws.next('error');
      assert.equal(e.error, 'INVALID_INPUT');
      assert.equal(e.re, 'dance');
    });
  });

  describe('authz', () => {
    it('participant sending start_draw gets FORBIDDEN', async () => {
      const room = await setupRoom(srv, { guests: 3 });
      room.people[0].ws.send({ type: 'start_draw', deadline: soon() });
      const e = await room.people[0].ws.next('error');
      assert.equal(e.error, 'FORBIDDEN');
      assert.equal(e.re, 'start_draw');
    });

    it('participant sending open_presents gets FORBIDDEN', async () => {
      const room = await setupRoom(srv, { guests: 3 });
      room.people[0].ws.send({ type: 'open_presents' });
      const e = await room.people[0].ws.next('error');
      assert.equal(e.error, 'FORBIDDEN');
      assert.equal(e.re, 'open_presents');
    });

    it('participant sending unwrap_gift gets FORBIDDEN', async () => {
      const room = await setupRoom(srv, { guests: 3 });
      room.people[0].ws.send({ type: 'unwrap_gift', id: 'x' });
      const e = await room.people[0].ws.next('error');
      assert.equal(e.error, 'FORBIDDEN');
      assert.equal(e.re, 'unwrap_gift');
    });

    it('participant sending deliver gets FORBIDDEN', async () => {
      const room = await setupRoom(srv, { guests: 3 });
      room.people[0].ws.send({ type: 'deliver' });
      const e = await room.people[0].ws.next('error');
      assert.equal(e.error, 'FORBIDDEN');
      assert.equal(e.re, 'deliver');
    });

    it('participant sending close_session gets FORBIDDEN', async () => {
      const room = await setupRoom(srv, { guests: 3 });
      room.people[0].ws.send({ type: 'close_session' });
      const e = await room.people[0].ws.next('error');
      assert.equal(e.error, 'FORBIDDEN');
      assert.equal(e.re, 'close_session');
    });

    it('participant sending remove_participant gets FORBIDDEN', async () => {
      const room = await setupRoom(srv, { guests: 3 });
      room.people[0].ws.send({ type: 'remove_participant', id: 'x' });
      const e = await room.people[0].ws.next('error');
      assert.equal(e.error, 'FORBIDDEN');
      assert.equal(e.re, 'remove_participant');
    });
  });

  describe('start_draw', () => {
    it('success: at least 3 participants', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await drawRoom(room);
    });

    it('TOO_FEW with less than 3 participants', async () => {
      const room = await setupRoom(srv, { guests: 1 });
      room.host.ws.send({ type: 'start_draw', deadline: soon() });
      const e = await room.host.ws.next('error');
      assert.equal(e.error, 'TOO_FEW');
      assert.equal(e.re, 'start_draw');
    });

    it('ALREADY_DRAWN after first draw', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await drawRoom(room);
      room.host.ws.send({ type: 'start_draw', deadline: soon() });
      const e = await room.host.ws.next('error');
      assert.equal(e.error, 'ALREADY_DRAWN');
      assert.equal(e.re, 'start_draw');
    });
  });

  describe('write_gift', () => {
    it('success: participant writes gift', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await drawRoom(room);
      room.people[0].ws.send({ type: 'write_gift', text: 'my gift' });
      const sent = await room.people[0].ws.next('sent_gift');
      assert.equal(sent.text, 'my gift');
      assert.equal(sent.image, null);
      const b = await room.host.ws.waitFor('board', (x) => x.boxes.length === 1);
      assert.equal(b.boxes[0].opened, false);
      assert.equal(b.boxes[0].text, null);
      assert.equal(b.boxes[0].image, null);
    });

    it('WRONG_STAGE before draw', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      room.people[0].ws.send({ type: 'write_gift', text: 'too early' });
      const e = await room.people[0].ws.next('error');
      assert.equal(e.error, 'WRONG_STAGE');
      assert.equal(e.re, 'write_gift');
    });

    it('INVALID_INPUT for non-string text', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await drawRoom(room);
      room.people[0].ws.send({ type: 'write_gift', text: 123 });
      const e = await room.people[0].ws.next('error');
      assert.equal(e.error, 'INVALID_INPUT');
      assert.equal(e.re, 'write_gift');
    });

    it('GIFT_EMPTY when text is blank and no photo uploaded', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await drawRoom(room);
      room.people[0].ws.send({ type: 'write_gift', text: '' });
      const e = await room.people[0].ws.next('error');
      assert.equal(e.error, 'GIFT_EMPTY');
      assert.equal(e.re, 'write_gift');
    });

    it('GIFT_EMPTY when text is missing and no photo uploaded', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await drawRoom(room);
      room.people[0].ws.send({ type: 'write_gift' });
      const e = await room.people[0].ws.next('error');
      assert.equal(e.error, 'GIFT_EMPTY');
      assert.equal(e.re, 'write_gift');
    });
  });

  describe('open_presents', () => {
    it('success: all gifts written', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      const b = await openAll(room);
      assert.equal(b.boxes.length, members(room).length);
      assert.ok(b.boxes.every((box) => !box.opened && box.text === null));
    });

    it('WRONG_STAGE before draw', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      room.host.ws.send({ type: 'open_presents' });
      const e = await room.host.ws.next('error');
      assert.equal(e.error, 'WRONG_STAGE');
      assert.equal(e.re, 'open_presents');
    });

    it('GIFTS_MISSING when not all gifts written', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await drawRoom(room);
      room.host.ws.send({ type: 'open_presents' });
      const e = await room.host.ws.next('error');
      assert.equal(e.error, 'GIFTS_MISSING');
      assert.equal(e.re, 'open_presents');
    });
  });

  describe('unwrap_gift', () => {
    it('success: unwrap a gift', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      const opened = await openAll(room);
      const { id } = opened.boxes[0];
      room.host.ws.send({ type: 'unwrap_gift', id });
      const b = await room.host.ws.waitFor('board', (x) => x.boxes.find((box) => box.id === id)?.opened);
      assert.match(b.boxes.find((box) => box.id === id).text, /^gift from /);
    });

    it('WRONG_STAGE before opened', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      room.host.ws.send({ type: 'unwrap_gift', id: 'x' });
      const e = await room.host.ws.next('error');
      assert.equal(e.error, 'WRONG_STAGE');
      assert.equal(e.re, 'unwrap_gift');
    });

    it('UNKNOWN_GIFT for bad id', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await openAll(room);
      room.host.ws.send({ type: 'unwrap_gift', id: 'nonexistent' });
      const e = await room.host.ws.next('error');
      assert.equal(e.error, 'UNKNOWN_GIFT');
      assert.equal(e.re, 'unwrap_gift');
    });

    it('INVALID_INPUT for non-string id', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await openAll(room);
      room.host.ws.send({ type: 'unwrap_gift', id: 123 });
      const e = await room.host.ws.next('error');
      assert.equal(e.error, 'INVALID_INPUT');
      assert.equal(e.re, 'unwrap_gift');
    });
  });

  describe('deliver', () => {
    it('success: all gifts unwrapped', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await unwrapAll(room);
      room.host.ws.send({ type: 'deliver' });
      const b = await room.host.ws.waitFor('board', (x) => x.state === 'delivered');
      assert.deepEqual(b.boxes, []);
    });

    it('WRONG_STAGE before opened', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      room.host.ws.send({ type: 'deliver' });
      const e = await room.host.ws.next('error');
      assert.equal(e.error, 'WRONG_STAGE');
      assert.equal(e.re, 'deliver');
    });

    it('NOT_ALL_OPENED when gifts remain wrapped', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await openAll(room);
      room.host.ws.send({ type: 'deliver' });
      const e = await room.host.ws.next('error');
      assert.equal(e.error, 'NOT_ALL_OPENED');
      assert.equal(e.re, 'deliver');
    });
  });

  describe('claim_gift', () => {
    it('success: participant claims gift', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await deliverAll(room);
      room.people[0].ws.send({ type: 'claim_gift' });
      const og = await room.people[0].ws.waitFor('own_gift', (g) => g.claimed);
      assert.match(og.text, /^gift from /);
    });

    it('NOT_DELIVERED before delivery', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      room.people[0].ws.send({ type: 'claim_gift' });
      const e = await room.people[0].ws.next('error');
      assert.equal(e.error, 'NOT_DELIVERED');
      assert.equal(e.re, 'claim_gift');
    });
  });

  describe('remove_participant', () => {
    it('success: removes participant', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      room.host.ws.send({ type: 'remove_participant', id: room.people[0].pid });
      await room.people[0].ws.next('removed');
      const { code } = await room.people[0].ws.closed;
      assert.equal(code, 4011);
    });

    it('INVALID_INPUT for non-string id', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      room.host.ws.send({ type: 'remove_participant', id: 123 });
      const e = await room.host.ws.next('error');
      assert.equal(e.error, 'INVALID_INPUT');
      assert.equal(e.re, 'remove_participant');
    });

    it('UNKNOWN_PARTICIPANT for bad id', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      room.host.ws.send({ type: 'remove_participant', id: 'nonexistent' });
      const e = await room.host.ws.next('error');
      assert.equal(e.error, 'UNKNOWN_PARTICIPANT');
      assert.equal(e.re, 'remove_participant');
    });
  });

  describe('close_session', () => {
    it('success: closes session', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      room.host.ws.send({ type: 'close_session' });
      for (const p of [room.host, ...room.people]) {
        const f = await p.ws.next('session_closed');
        assert.equal(f.reason, 'host');
        const { code } = await p.ws.closed;
        assert.equal(code, 4010);
      }
    });
  });

  describe('broadcasts: drawn', () => {
    it('sends match and stage to members, board and participants_update to hosts', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      const deadline = soon();
      room.host.ws.send({ type: 'start_draw', deadline });
      await room.host.ws.waitFor('participants_update', (u) => u.state === 'drawn');
      await room.host.ws.waitFor('board', (b) => b.state === 'drawn' && b.boxes.length === 0);
      for (const m of members(room)) {
        const match = await m.ws.waitFor('match', () => true);
        assert.equal(typeof match.assignedName, 'string');
        assert.notEqual(match.assignedName, m.name);
        await m.ws.waitFor('stage', (x) => x.state === 'drawn' && x.deadline === deadline);
      }
      for (const p of room.people) await p.ws.none('board');
    });

    it('an opted-out host gets the board but no match', async () => {
      const room = await setupRoom(srv, { hostParticipates: false, guests: 3 });
      await drawRoom(room);
      await room.host.ws.none('match');
    });
  });

  describe('broadcasts: gift_written, opened, gift_unwrapped', () => {
    it('gift_written sends the board to hosts and the text back to its giver only', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await drawRoom(room);
      room.people[0].ws.send({ type: 'write_gift', text: 'my gift' });
      await room.host.ws.waitFor('board', (b) => b.boxes.length === 1);
      const sent = await room.people[0].ws.next('sent_gift');
      assert.equal(sent.text, 'my gift');
      assert.equal(sent.image, null);
      await room.people[1].ws.none('sent_gift');
      await room.host.ws.none('sent_gift');
      for (const p of room.people) await p.ws.none('board');
    });

    it('opened sends the board to hosts and only the stage to participants', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await openAll(room);
      for (const p of room.people) {
        await p.ws.waitFor('stage', (x) => x.state === 'opened');
        await p.ws.none('board');
      }
    });

    it('gift_unwrapped sends the opened text to hosts and nothing to participants', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      const opened = await openAll(room);
      const { id } = opened.boxes[0];
      const frames = room.people.map((p) => p.ws.messages.length);
      room.host.ws.send({ type: 'unwrap_gift', id });
      const b = await room.host.ws.waitFor('board', (x) => x.boxes.find((box) => box.id === id)?.opened);
      assert.match(b.boxes.find((box) => box.id === id).text, /^gift from /);
      await wait(150); // a negative check needs a window
      room.people.forEach((p, i) => assert.equal(p.ws.messages.length, frames[i]));
    });
  });

  describe('deadline', () => {
    it('start_draw without a deadline gives INVALID_INPUT and does not draw', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      room.host.ws.send({ type: 'start_draw' });
      const e = await room.host.ws.next('error');
      assert.equal(e.error, 'INVALID_INPUT');
      assert.equal(e.re, 'start_draw');
      await room.people[0].ws.none('match');
    });

    it('start_draw with a past deadline gives INVALID_INPUT', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      room.host.ws.send({ type: 'start_draw', deadline: Date.now() - 1000 });
      assert.equal((await room.host.ws.next('error')).error, 'INVALID_INPUT');
    });

    it('a reconnecting member gets the stage with its deadline', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      const deadline = soon();
      room.host.ws.send({ type: 'start_draw', deadline });
      await room.people[0].ws.waitFor('stage', (x) => x.state === 'drawn');
      const again = await openSocket(srv.wsUrl, { auth: { code: room.code, token: room.people[0].token } });
      await again.next('welcome');
      assert.deepEqual(await again.next('stage'), { type: 'stage', state: 'drawn', deadline });
    });

    it('set_deadline moves the deadline for everyone', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await drawRoom(room);
      const later = soon() + 86_400_000;
      room.host.ws.send({ type: 'set_deadline', deadline: later });
      for (const m of [room.host, ...room.people]) await m.ws.waitFor('stage', (x) => x.deadline === later);
    });

    it('set_deadline errors: FORBIDDEN for a participant, WRONG_STAGE outside writing, INVALID_INPUT for a bad value', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      room.host.ws.send({ type: 'set_deadline', deadline: soon() });
      assert.equal((await room.host.ws.next('error')).error, 'WRONG_STAGE');
      await drawRoom(room);
      room.people[0].ws.send({ type: 'set_deadline', deadline: soon() });
      assert.equal((await room.people[0].ws.next('error')).error, 'FORBIDDEN');
      room.host.ws.send({ type: 'set_deadline', deadline: 'tomorrow' });
      const e = await room.host.ws.next('error');
      assert.equal(e.error, 'INVALID_INPUT');
      assert.equal(e.re, 'set_deadline');
    });
  });

  describe('sent_gift', () => {
    it('a reconnecting giver gets their own gift text back', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await drawRoom(room);
      room.people[0].ws.send({ type: 'write_gift', text: 'line one\nline two' });
      await room.people[0].ws.next('sent_gift');
      const again = await openSocket(srv.wsUrl, { auth: { code: room.code, token: room.people[0].token } });
      await again.next('welcome');
      const sent = await again.next('sent_gift');
      assert.equal(sent.text, 'line one\nline two');
      assert.equal(sent.image, null);
    });

    it('nobody gets a sent_gift before writing', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await drawRoom(room);
      const again = await openSocket(srv.wsUrl, { auth: { code: room.code, token: room.people[0].token } });
      await again.next('welcome');
      await again.next('match');
      await again.none('sent_gift');
    });
  });

  describe('broadcasts: delivered', () => {
    it('sends own_gift (claimed false) to every participant', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await deliverAll(room);
      for (const m of members(room)) {
        const [og] = m.ws.all('own_gift');
        assert.equal(og.claimed, false);
        assert.equal(og.text, null);
        assert.equal(og.image, null);
      }
    });
  });

  describe('broadcasts: gift_claimed', () => {
    it('sends own_gift (claimed true, with text) to that participant only and participants_update to hosts', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await deliverAll(room);
      await room.people[1].ws.next('own_gift'); // the unclaimed frame from delivery
      room.people[0].ws.send({ type: 'claim_gift' });
      const og = await room.people[0].ws.waitFor('own_gift', (g) => g.claimed);
      assert.match(og.text, /^gift from /);
      await room.host.ws.waitFor('participants_update', (u) => u.participants.find((p) => p.id === room.people[0].pid)?.claimed);
      await room.people[1].ws.none('own_gift');
    });

    it('claiming again sends nothing new', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await deliverAll(room);
      room.people[0].ws.send({ type: 'claim_gift' });
      await room.people[0].ws.waitFor('own_gift', (g) => g.claimed);
      const frames = room.people[0].ws.all('own_gift').length;
      room.people[0].ws.send({ type: 'claim_gift' });
      await wait(150); // a negative check needs a window; nothing is expected back
      assert.equal(room.people[0].ws.all('own_gift').length, frames);
    });

    it('a reconnecting receiver gets their own gift state again', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await deliverAll(room);
      room.people[0].ws.send({ type: 'claim_gift' });
      const claimed = await room.people[0].ws.waitFor('own_gift', (g) => g.claimed);
      const again = await openSocket(srv.wsUrl, { auth: { code: room.code, token: room.people[0].token } });
      await again.next('welcome');
      assert.deepEqual(await again.next('own_gift'), claimed);
    });

    it('a participating host gets match and own gift again after reconnecting', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await deliverAll(room);
      const again = await openSocket(srv.wsUrl, { auth: { code: room.code, token: room.host.token } });
      await again.next('welcome');
      assert.equal(typeof (await again.next('match')).assignedName, 'string');
      const og = await again.next('own_gift');
      assert.equal(og.claimed, false);
      assert.equal(og.image, null);
    });
  });

  describe('broadcasts: removed', () => {
    it('sends removed then closes 4011 to that participant only', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      room.host.ws.send({ type: 'remove_participant', id: room.people[0].pid });
      await room.people[0].ws.next('removed');
      const { code } = await room.people[0].ws.closed;
      assert.equal(code, 4011);
      await room.people[1].ws.none('removed');
    });
  });

  describe('broadcasts: closed', () => {
    it('sends session_closed with reason host then 4010 to everyone', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      room.host.ws.send({ type: 'close_session' });
      for (const p of [room.host, ...room.people]) {
        const f = await p.ws.next('session_closed');
        assert.equal(f.reason, 'host');
        const { code } = await p.ws.closed;
        assert.equal(code, 4010);
      }
    });

    it('store.end sends session_closed with reason host then 4010 to everyone', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      srv.app.store.end(room.code);
      for (const p of [room.host, ...room.people]) {
        const f = await p.ws.next('session_closed');
        assert.equal(f.reason, 'host');
        const { code } = await p.ws.closed;
        assert.equal(code, 4010);
      }
    });

    it('store.remove sends session_closed with reason deleted then 4010 to everyone', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      srv.app.store.remove(room.code);
      for (const p of [room.host, ...room.people]) {
        const f = await p.ws.next('session_closed');
        assert.equal(f.reason, 'deleted');
        const { code } = await p.ws.closed;
        assert.equal(code, 4010);
      }
    });
  });

  describe('broadcasts: event_changed', () => {
    it('sends event frame to all sockets (hosts and members) after store.setEvent', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      const newEvent = { name: 'Updated Party', game: 'Secret Valentine', theme: 'classic', banner: 'tree.png' };
      srv.app.store.setEvent(room.code, newEvent);
      for (const p of [room.host, ...room.people]) {
        const f = await p.ws.next('event');
        assert.equal(f.type, 'event');
        assert.deepEqual(f.event, newEvent);
      }
    });

    it('event frame carries a copy from store.eventOf', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      const newEvent = { name: 'Office Party', game: null, theme: 'frost', banner: 'snow.png' };
      srv.app.store.setEvent(room.code, newEvent);
      const f = await room.host.ws.next('event');
      assert.deepEqual(f.event, srv.app.store.eventOf(room.code));
    });

    it('participating host gets event frame too', async () => {
      const room = await setupRoom(srv, { hostParticipates: true, guests: 2 });
      const newEvent = { name: 'Team Event', game: 'Gift Swap', theme: 'celebration', banner: 'party.png' };
      srv.app.store.setEvent(room.code, newEvent);
      const f = await room.host.ws.next('event');
      assert.deepEqual(f.event, newEvent);
    });
  });

  describe('fun facts', () => {
    it('never reach the host, only the giver who drew that person', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await drawRoom(room);
      // setupRoom gives every guest a fun fact like 'fact 1'; the host's own is 'hosts'
      for (const frame of room.host.ws.messages.filter((m) => m.type !== 'match')) {
        const json = JSON.stringify(frame);
        assert.ok(!json.includes('funFact') && !/fact \d/.test(json), `host frame ${frame.type} carries a fun fact`);
      }
      const { assignedName, assignedFunFact } = await room.people[0].ws.waitFor('match', () => true);
      const drawn = room.people.find((p) => p.name === assignedName);
      assert.equal(assignedFunFact, drawn ? `fact ${drawn.name.slice(1)}` : 'hosts');
    });
  });

  describe('broadcasts: participants_changed', () => {
    it('updates hosts when participant joins', async () => {
      const room = await setupRoom(srv, { guests: 1 });
      await joinSession(srv.base, room.code, { name: 'Newcomer', funFact: '' });
      const u = await room.host.ws.waitFor('participants_update', (x) => x.participants.some((p) => p.name === 'Newcomer'));
      assert.equal(u.participants.find((p) => p.name === 'Newcomer').connected, false);
      await room.people[0].ws.none('participants_update');
    });
  });

  describe('socket close', () => {
    it('participants_update to hosts with connected false once the last socket leaves', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      const second = await openSocket(srv.wsUrl, { auth: { code: room.code, token: room.people[0].token } });
      await second.next('welcome');
      // updates from before this guest joined do not list them at all
      const connectedOf = (u) => u.participants.find((x) => x.id === room.people[0].pid)?.connected;
      const before = room.host.ws.all('participants_update').length;
      await room.people[0].ws.close();
      await room.host.ws.waitFor('participants_update', (u, i) => i >= before);
      assert.equal(connectedOf(room.host.ws.all('participants_update').at(-1)), true);
      await second.close();
      await room.host.ws.waitFor('participants_update', (u) => connectedOf(u) === false);
    });

    it('terminal socket does not trigger participants_update', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      room.host.ws.send({ type: 'remove_participant', id: room.people[0].pid });
      await room.host.ws.waitFor('participants_update', (u) => !u.participants.some((p) => p.id === room.people[0].pid));
      await room.people[0].ws.closed;
      const frames = room.host.ws.all('participants_update').length;
      await wait(150); // a negative check needs a window; the removal update was the last one
      assert.equal(room.host.ws.all('participants_update').length, frames);
    });
  });

  describe('closeAll', () => {
    // its own server: closeAll stops the hub for good, which would break every later test on a shared one
    it('sends close 1001 to every socket', async () => {
      const own = await startTestServer();
      try {
        const room = await setupRoom(own, { guests: 2 });
        own.app.hub.closeAll();
        for (const p of [room.host, ...room.people]) {
          const { code } = await p.ws.closed;
          assert.equal(code, 1001);
        }
      } finally {
        await own.close();
      }
    });
  });

  describe('heartbeat', () => {
    it('socket that does not answer pings is terminated', async () => {
      const room = await setupRoom(srv, { guests: 1 });
      const mute = await openSocket(srv.wsUrl, {
        auth: { code: room.code, token: room.people[0].token },
        autoPong: false,
      });
      await mute.next('welcome');
      const start = Date.now();
      await mute.closed;
      assert.ok(Date.now() - start < 1500);
    });
  });

  describe('stats', () => {
    // its own server: sockets of earlier tests leave the shared registry asynchronously
    it('reports sockets and sessions', async () => {
      const own = await startTestServer();
      try {
        const room = await setupRoom(own, { guests: 2 });
        assert.deepEqual(own.app.hub.stats(), { sockets: 3, sessions: 1 });
        await room.host.ws.close();
        await eventually(() => own.app.hub.stats().sockets === 2);
        assert.equal(own.app.hub.stats().sessions, 1);
      } finally {
        await own.close();
      }
    });
  });

  describe('handleUpgrade', () => {
    it('covered through real server', async () => {
      const { body } = await createSession(srv.base);
      const c = await openSocket(srv.wsUrl, { auth: { code: body.code, token: body.hostToken } });
      await c.next('welcome');
      assert.equal(c.ws.readyState, WebSocket.OPEN);
    });
  });

  describe('non-AppError in handler', () => {
    it('logs ws_handler_error and returns INTERNAL', async () => {
      const logs = [];
      const mockLog = { debug: () => {}, warn: () => {}, info: () => {}, error: (evt, ctx) => logs.push({ evt, ctx }) };
      const mockStore = {
        on: () => () => {},
        dispose: () => {},
        authenticate: () => ({ role: 'host', participantId: null }),
        hostView: () => ({ state: 'waiting', expected: 0, participants: [] }),
        stageOf: () => ({ state: 'waiting', deadline: null }),
        board: () => [],
        eventOf: () => ({ name: null, theme: null, banner: null }),
        draw: () => { throw new Error('boom'); },
      };
      const srv = await startTestServer({ store: mockStore, persistence: null, log: mockLog });
      try {
        const c = await openSocket(srv.wsUrl, { auth: { code: 'FROSTY-100', token: 'any-token' } });
        await c.next('welcome');
        c.send({ type: 'start_draw', deadline: soon() });
        const e = await c.next('error');
        assert.equal(e.error, 'INTERNAL');
        assert.equal(e.message, 'Something went wrong.');
        assert.equal(logs.length, 1);
        assert.equal(logs[0].evt, 'ws_handler_error');
        assert.ok(logs[0].ctx.err instanceof Error);
        assert.equal(logs[0].ctx.err.message, 'boom');
      } finally {
        await srv.close();
      }
    });
  });

  describe('gift photos', () => {
    it('after HTTP photo upload, sent_gift has non-null image and board shows the box', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await drawRoom(room);
      await fetch(`${srv.base}/api/sessions/${room.code}/gift-image`, {
        method: 'PUT',
        headers: { 'X-Santa-Token': room.people[0].token, 'Content-Type': 'image/jpeg' },
        body: createTestJpeg(),
      });
      const sent = await room.people[0].ws.waitFor('sent_gift', (g) => g.image !== null);
      assert.equal(typeof sent.image, 'string');
      assert.equal(sent.text, null);
      const board = await room.host.ws.waitFor('board', (b) => b.boxes.length === 1);
      assert.equal(board.boxes[0].image, null);
    });

    it('photo-only gift allows open_presents to succeed', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await drawRoom(room);
      await fetch(`${srv.base}/api/sessions/${room.code}/gift-image`, {
        method: 'PUT',
        headers: { 'X-Santa-Token': room.people[0].token, 'Content-Type': 'image/jpeg' },
        body: createTestJpeg(),
      });
      await fetch(`${srv.base}/api/sessions/${room.code}/gift-image`, {
        method: 'PUT',
        headers: { 'X-Santa-Token': room.people[1].token, 'Content-Type': 'image/jpeg' },
        body: createTestJpeg(),
      });
      await fetch(`${srv.base}/api/sessions/${room.code}/gift-image`, {
        method: 'PUT',
        headers: { 'X-Santa-Token': room.host.token, 'Content-Type': 'image/jpeg' },
        body: createTestJpeg(),
      });
      await room.people[0].ws.waitFor('sent_gift', (g) => g.image !== null);
      await room.people[1].ws.waitFor('sent_gift', (g) => g.image !== null);
      await room.host.ws.waitFor('sent_gift', (g) => g.image !== null);
      room.host.ws.send({ type: 'open_presents' });
      const board = await room.host.ws.waitFor('board', (b) => b.state === 'opened');
      assert.equal(board.boxes.length, 3);
    });

    it('after unwrap, board box carries image id and host can GET the photo', async () => {
      const room = await setupRoom(srv, { guests: 2 });
      await drawRoom(room);
      await fetch(`${srv.base}/api/sessions/${room.code}/gift-image`, {
        method: 'PUT',
        headers: { 'X-Santa-Token': room.people[0].token, 'Content-Type': 'image/jpeg' },
        body: createTestJpeg(),
      });
      // wrapped boxes never show their photo id; the giver's own sent_gift names the gift
      const photoBox = await room.people[0].ws.waitFor('sent_gift', (g) => g.image !== null);
      room.people[0].ws.send({ type: 'write_gift', text: 'gift text' });
      room.people[1].ws.send({ type: 'write_gift', text: 'gift text 2' });
      room.host.ws.send({ type: 'write_gift', text: 'host gift' });
      await room.host.ws.waitFor('board', (b) => b.boxes.length === 3);
      room.host.ws.send({ type: 'open_presents' });
      await room.host.ws.waitFor('board', (b) => b.state === 'opened');
      room.host.ws.send({ type: 'unwrap_gift', id: photoBox.id });
      const unwrapped = await room.host.ws.waitFor('board', (b) => {
        const box = b.boxes.find((x) => x.id === photoBox.id);
        return box && box.opened && box.image !== null;
      });
      const imageId = unwrapped.boxes.find((x) => x.id === photoBox.id).image;
      assert.equal(typeof imageId, 'string');
      const res = await fetch(`${srv.base}/api/sessions/${room.code}/gifts/${photoBox.id}/image`, {
        headers: { 'X-Santa-Token': room.host.token },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/jpeg');
      const bytes = Buffer.from(await res.arrayBuffer());
      assert.ok(!bytes.includes(0xe1));
    });

    it('after delivery and claim, receiver gets own_gift with image and can GET it, another participant gets 403', async () => {
      // three guests, so one is left who neither gave nor got the photo
      const room = await setupRoom(srv, { guests: 3 });
      await drawRoom(room);
      await fetch(`${srv.base}/api/sessions/${room.code}/gift-image`, {
        method: 'PUT',
        headers: { 'X-Santa-Token': room.people[0].token, 'Content-Type': 'image/jpeg' },
        body: createTestJpeg(),
      });
      await room.people[0].ws.waitFor('sent_gift', (g) => g.image !== null);
      room.people[0].ws.send({ type: 'write_gift', text: 'gift text' });
      room.people[1].ws.send({ type: 'write_gift', text: 'gift text 2' });
      room.people[2].ws.send({ type: 'write_gift', text: 'gift text 3' });
      room.host.ws.send({ type: 'write_gift', text: 'host gift' });
      await room.host.ws.waitFor('board', (b) => b.boxes.length === 4);
      room.host.ws.send({ type: 'open_presents' });
      await room.host.ws.waitFor('board', (b) => b.state === 'opened');
      const boxes = room.host.ws.all('board').find((b) => b.state === 'opened').boxes;
      for (const box of boxes) room.host.ws.send({ type: 'unwrap_gift', id: box.id });
      await room.host.ws.waitFor('board', (b) => b.boxes.every((box) => box.opened));
      room.host.ws.send({ type: 'deliver' });
      for (const m of members(room)) await m.ws.waitFor('own_gift', () => true);
      // the photo's receiver is whoever its giver drew; an unclaimed own_gift hides the photo id
      const giver = room.people[0];
      const receiverName = giver.ws.all('match')[0].assignedName;
      const receiver = members(room).find((m) => m.name === receiverName);
      receiver.ws.send({ type: 'claim_gift' });
      const claimed = await receiver.ws.waitFor('own_gift', (g) => g.claimed);
      assert.equal(typeof claimed.image, 'string');
      assert.equal(typeof claimed.id, 'string');
      const res = await fetch(`${srv.base}/api/sessions/${room.code}/gifts/${claimed.id}/image`, {
        headers: { 'X-Santa-Token': receiver.token },
      });
      assert.equal(res.status, 200);
      // a guest who neither gave nor got it; the host may see every unwrapped photo, so not them
      const other = room.people.find((m) => m !== giver && m !== receiver);
      const forbidden = await fetch(`${srv.base}/api/sessions/${room.code}/gifts/${claimed.id}/image`, {
        headers: { 'X-Santa-Token': other.token },
      });
      assert.equal(forbidden.status, 403);
    });
  });
});
