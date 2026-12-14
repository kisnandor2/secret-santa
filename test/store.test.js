import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createStore, MAX_TIMER_MS, STAGES, DELIVERY_KINDS, DELIVERY_STATUSES } from '../src/store.js';
import { fakeTimers } from './helpers/fakeTimers.js';
import { seededRandomInt } from './helpers/rng.js';
import { DAY_MS, eventSettings, person, hostInput } from './helpers/fixtures.js';

const LIFETIME = 7 * DAY_MS; // eventSettings() ends 7 days after fake-timer time 0

const counter = (prefix) => { let n = 0; return () => `${prefix}${++n}`; };
const codeSeq = () => { let n = 0; return () => `W${n++}-${100 + n}`; };

let timers;
let events;
let listenerErrors;

const make = (opts = {}) => {
  const store = createStore({
    maxSessions: 20,
    maxParticipants: 50,
    randomInt: seededRandomInt(42),
    genCode: codeSeq(),
    genToken: counter('tok'),
    genId: counter('id'),
    timers,
    now: timers.now,
    onListenerError: (e) => listenerErrors.push(e),
    ...opts,
  });
  store.on((e) => events.push(e));
  return store;
};

const throwsCode = (fn, errCode) => assert.throws(fn, (e) => e.code === errCode, `expected ${errCode}`);

const tokenOf = (store, code, participantId) =>
  store.exportSession(code).participants.find((p) => p.id === participantId).token;

// host (participating unless told otherwise) + invited guests named by list
const room = (store, { participate = true, names = [], event } = {}) => {
  const created = store.createSession(hostInput({ participate, event }));
  const guests = names.map((name) => {
    const { participantId } = store.invite(created.code, created.hostToken, person(name, `fact ${name}`));
    return { name, participantId, token: tokenOf(store, created.code, participantId) };
  });
  return { c: created.code, hostToken: created.hostToken, hostPid: created.participantId, guests };
};

const toStage = (store, r, stage) => {
  if (STAGES.indexOf(stage) >= 1) store.draw(r.c, r.hostToken);
  if (STAGES.indexOf(stage) >= 2) store.closeSubmissions(r.c, r.hostToken);
  if (STAGES.indexOf(stage) >= 3) store.closePresentation(r.c, r.hostToken);
};

const snapshot = (store, c) => store.hostView(c).participants.map((p) => [p.id, store.resultFor(c, p.id)]);
const types = () => events.map((e) => e.type);

describe('store', () => {
  beforeEach(() => {
    timers = fakeTimers();
    events = [];
    listenerErrors = [];
  });

  it('exports its stages and delivery vocabularies, frozen', () => {
    assert.deepEqual(STAGES, ['waiting', 'submitting', 'presenting', 'concluded']);
    assert.deepEqual(DELIVERY_KINDS, ['organiser', 'invite', 'draw', 'gift']);
    assert.deepEqual(DELIVERY_STATUSES, ['pending', 'sent', 'failed']);
    for (const list of [STAGES, DELIVERY_KINDS, DELIVERY_STATUSES]) assert.ok(Object.isFrozen(list));
  });

  describe('createSession', () => {
    it('with a participating host', () => {
      const store = make();
      const out = store.createSession(hostInput({ funFact: 'likes tea' }));
      assert.ok(out.participantId);
      assert.deepEqual(store.hostView(out.code), {
        state: 'waiting',
        event: eventSettings(),
        organiser: { name: 'Host', email: 'host@example.com', delivery: 'pending' },
        participants: [{
          id: out.participantId, name: 'Host', email: 'host@example.com', funFact: 'likes tea', isHost: true,
          opened: false, delivery: { invite: null, draw: null, gift: null },
        }],
      });
      assert.deepEqual(store.authenticate(out.code, out.hostToken), { role: 'host', participantId: out.participantId });
      assert.equal(store.size(), 1);
      assert.equal(timers.pending(), 1);
      assert.deepEqual(events, [{ type: 'created', code: out.code }]);
    });

    it('the host participant token is the hostToken', () => {
      const store = make();
      const out = store.createSession(hostInput());
      assert.equal(tokenOf(store, out.code, out.participantId), out.hostToken);
    });

    it('with an opted-out host: no participant, organiser still known', () => {
      const store = make();
      const out = store.createSession(hostInput({ participate: false }));
      assert.equal(out.participantId, null);
      const view = store.hostView(out.code);
      assert.deepEqual(view.participants, []);
      assert.deepEqual(view.organiser, { name: 'Host', email: 'host@example.com', delivery: 'pending' });
      assert.deepEqual(store.authenticate(out.code, out.hostToken), { role: 'host', participantId: null });
    });

    it('copies the event settings', () => {
      const store = make();
      const event = eventSettings({ emoji: '🎄' });
      const out = store.createSession(hostInput({ event }));
      event.name = 'changed';
      assert.equal(store.hostView(out.code).event.name, 'Office party');
    });

    it('code collision retries', () => {
      const codes = ['A-100', 'A-100', 'B-200'];
      const store = make({ genCode: () => codes.shift() });
      const a = store.createSession(hostInput({ participate: false }));
      const b = store.createSession(hostInput({ participate: false }));
      assert.equal(a.code, 'A-100');
      assert.equal(b.code, 'B-200');
      assert.equal(store.size(), 2);
    });

    it('always-colliding generator throws SESSION_LIMIT after 10 attempts', () => {
      let calls = 0;
      const store = make({ genCode: () => { calls++; return 'A-100'; } });
      store.createSession(hostInput({ participate: false }));
      calls = 0;
      throwsCode(() => store.createSession(hostInput({ participate: false })), 'SESSION_LIMIT');
      assert.equal(calls, 10);
      assert.equal(store.size(), 1);
    });

    it('maxSessions enforced as SESSION_LIMIT', () => {
      const store = make({ maxSessions: 2 });
      store.createSession(hostInput({ participate: false }));
      const second = store.createSession(hostInput({ participate: false }));
      throwsCode(() => store.createSession(hostInput({ participate: false })), 'SESSION_LIMIT');
      store.close(second.code, second.hostToken);
      store.createSession(hostInput({ participate: false }));
      assert.equal(store.size(), 2);
    });
  });

  describe('invite', () => {
    it('adds a guest with a pending invite and emits invited then participants_changed', () => {
      const store = make();
      const r = room(store);
      events.length = 0;
      const out = store.invite(r.c, r.hostToken, person('Bob', 'pre-filled'));
      assert.deepEqual(Object.keys(out), ['participantId']);
      assert.deepEqual(events, [
        { type: 'invited', code: r.c, participantId: out.participantId },
        { type: 'participants_changed', code: r.c },
      ]);
      const bob = store.hostView(r.c).participants.find((p) => p.id === out.participantId);
      assert.deepEqual(bob, {
        id: out.participantId, name: 'Bob', email: 'bob@example.com', funFact: 'pre-filled', isHost: false,
        opened: false, delivery: { invite: 'pending', draw: null, gift: null },
      });
      const token = tokenOf(store, r.c, out.participantId);
      assert.notEqual(token, r.hostToken);
      assert.deepEqual(store.authenticate(r.c, token), { role: 'participant', participantId: out.participantId });
      assert.equal(store.participantName(r.c, out.participantId), 'Bob');
    });

    it('error precedence: NOT_FOUND, FORBIDDEN, ALREADY_DRAWN, SESSION_FULL, NAME_TAKEN, EMAIL_TAKEN', () => {
      const store = make({ maxParticipants: 3 });
      throwsCode(() => store.invite('NOPE-123', 'x', person('Bob')), 'NOT_FOUND');

      const drawn = room(store, { names: ['Bob', 'Cy'] });
      throwsCode(() => store.invite(drawn.c, drawn.guests[0].token, person('Bob')), 'FORBIDDEN');
      throwsCode(() => store.invite(drawn.c, 'garbage', person('Zed')), 'FORBIDDEN');
      store.draw(drawn.c, drawn.hostToken);
      throwsCode(() => store.invite(drawn.c, drawn.guests[0].token, person('Bob')), 'FORBIDDEN');
      throwsCode(() => store.invite(drawn.c, drawn.hostToken, person('Bob')), 'ALREADY_DRAWN');

      const full = room(store, { names: ['Bob', 'Cy'] });
      throwsCode(() => store.invite(full.c, full.hostToken, person('Bob')), 'SESSION_FULL');

      const open = room(store, { names: ['Bob'] });
      throwsCode(() => store.invite(open.c, open.hostToken, person('Bob')), 'NAME_TAKEN');
      throwsCode(() => store.invite(open.c, open.hostToken, { ...person('Bob'), email: 'cy@example.com', emailKey: 'cy@example.com' }), 'NAME_TAKEN');
      throwsCode(() => store.invite(open.c, open.hostToken, { ...person('Cy'), email: 'BOB@example.com', emailKey: 'bob@example.com' }), 'EMAIL_TAKEN');
    });

    it('the host name and email are taken when the host participates', () => {
      const store = make();
      const r = room(store);
      throwsCode(() => store.invite(r.c, r.hostToken, { ...person('Host'), email: 'other@example.com', emailKey: 'other@example.com' }), 'NAME_TAKEN');
      throwsCode(() => store.invite(r.c, r.hostToken, { ...person('Other'), email: 'host@example.com', emailKey: 'host@example.com' }), 'EMAIL_TAKEN');
    });

    it("an opted-out host's name and email are free", () => {
      const store = make();
      const r = room(store, { participate: false });
      store.invite(r.c, r.hostToken, person('Host'));
      assert.equal(store.hostView(r.c).participants.length, 1);
    });

    it('SESSION_FULL counts a participating host', () => {
      const store = make({ maxParticipants: 2 });
      const r = room(store, { names: ['Bob'] });
      throwsCode(() => store.invite(r.c, r.hostToken, person('Cy')), 'SESSION_FULL');
      assert.equal(store.hostView(r.c).participants.length, 2);
    });
  });

  describe('resendInvite', () => {
    it('marks the invite pending again and emits invited, in every stage', () => {
      for (const stage of STAGES) {
        const store = make();
        const r = room(store, { names: ['Bob', 'Cy'] });
        const bob = r.guests[0].participantId;
        store.markDelivery(r.c, { kind: 'invite', participantId: bob, status: 'failed' });
        toStage(store, r, stage);
        events.length = 0;
        store.resendInvite(r.c, r.hostToken, bob);
        assert.deepEqual(events, [
          { type: 'invited', code: r.c, participantId: bob },
          { type: 'participants_changed', code: r.c },
        ], stage);
        assert.equal(store.hostView(r.c).participants.find((p) => p.id === bob).delivery.invite, 'pending');
      }
    });

    it('errors: NOT_FOUND, FORBIDDEN, UNKNOWN_PARTICIPANT, and the host has no invite', () => {
      const store = make();
      const r = room(store, { names: ['Bob'] });
      throwsCode(() => store.resendInvite('NOPE-123', r.hostToken, r.guests[0].participantId), 'NOT_FOUND');
      throwsCode(() => store.resendInvite(r.c, r.guests[0].token, r.guests[0].participantId), 'FORBIDDEN');
      throwsCode(() => store.resendInvite(r.c, r.hostToken, 'nobody'), 'UNKNOWN_PARTICIPANT');
      events.length = 0;
      throwsCode(() => store.resendInvite(r.c, r.hostToken, r.hostPid), 'INVALID_INPUT');
      assert.deepEqual(events, []);
    });
  });

  it('authenticate roles, wrong token, cross-session token', () => {
    const store = make();
    const a = room(store, { names: ['Bob'] });
    const b = room(store, { names: ['Cy'] });
    assert.equal(store.authenticate(a.c, a.hostToken).role, 'host');
    assert.deepEqual(store.authenticate(a.c, a.guests[0].token),
      { role: 'participant', participantId: a.guests[0].participantId });
    assert.equal(store.authenticate(a.c, 'wrong'), null);
    assert.equal(store.authenticate(a.c, undefined), null);
    assert.equal(store.authenticate(b.c, a.hostToken), null);
    assert.equal(store.authenticate(b.c, a.guests[0].token), null);
    throwsCode(() => store.authenticate('NOPE-123', a.hostToken), 'NOT_FOUND');
  });

  describe('setFunFact', () => {
    it('a guest and a participating host change their own fun fact while waiting', () => {
      const store = make();
      const r = room(store, { names: ['Bob'] });
      events.length = 0;
      store.setFunFact(r.c, r.guests[0].token, 'juggles');
      store.setFunFact(r.c, r.hostToken, 'sings');
      assert.deepEqual(events, [{ type: 'participants_changed', code: r.c }, { type: 'participants_changed', code: r.c }]);
      const facts = Object.fromEntries(store.hostView(r.c).participants.map((p) => [p.name, p.funFact]));
      assert.deepEqual(facts, { Host: 'sings', Bob: 'juggles' });
    });

    it('an unchanged fun fact emits nothing', () => {
      const store = make();
      const r = room(store, { names: ['Bob'] });
      events.length = 0;
      store.setFunFact(r.c, r.guests[0].token, 'fact Bob');
      assert.deepEqual(events, []);
    });

    it('only participants can set one', () => {
      const store = make();
      const r = room(store, { participate: false, names: ['Bob'] });
      throwsCode(() => store.setFunFact(r.c, r.hostToken, 'x'), 'NOT_PARTICIPANT');
      throwsCode(() => store.setFunFact(r.c, 'garbage', 'x'), 'NOT_PARTICIPANT');
      throwsCode(() => store.setFunFact('NOPE-123', r.guests[0].token, 'x'), 'NOT_FOUND');
    });

    it('fun facts lock at the draw, in every later stage', () => {
      for (const stage of STAGES.slice(1)) {
        const store = make();
        const r = room(store, { names: ['Bob', 'Cy'] });
        toStage(store, r, stage);
        throwsCode(() => store.setFunFact(r.c, r.guests[0].token, 'late'), 'FUN_FACT_LOCKED');
        throwsCode(() => store.setFunFact(r.c, 'garbage', 'late'), 'NOT_PARTICIPANT');
        assert.equal(store.hostView(r.c).participants.find((p) => p.name === 'Bob').funFact, 'fact Bob');
      }
    });
  });

  describe('markOpened', () => {
    it('marks a participant opened once, emitting only the first time', () => {
      const store = make();
      const r = room(store, { names: ['Bob'] });
      const bob = r.guests[0].participantId;
      events.length = 0;
      store.markOpened(r.c, bob);
      store.markOpened(r.c, bob);
      assert.deepEqual(events, [{ type: 'participants_changed', code: r.c }]);
      assert.equal(store.hostView(r.c).participants.find((p) => p.id === bob).opened, true);
    });

    it('an unknown participant is ignored; an unknown session is NOT_FOUND', () => {
      const store = make();
      const r = room(store);
      events.length = 0;
      store.markOpened(r.c, 'nobody');
      assert.deepEqual(events, []);
      throwsCode(() => store.markOpened('NOPE-123', r.hostPid), 'NOT_FOUND');
    });
  });

  describe('markDelivery', () => {
    it('updates the organiser email status, emitting only on change', () => {
      const store = make();
      const r = room(store);
      events.length = 0;
      store.markDelivery(r.c, { kind: 'organiser', status: 'sent' });
      store.markDelivery(r.c, { kind: 'organiser', status: 'sent' });
      assert.deepEqual(events, [{ type: 'participants_changed', code: r.c }]);
      assert.equal(store.hostView(r.c).organiser.delivery, 'sent');
    });

    it('updates each participant email kind, emitting only on change', () => {
      const store = make();
      const r = room(store, { names: ['Bob'] });
      const bob = r.guests[0].participantId;
      events.length = 0;
      for (const kind of ['invite', 'draw', 'gift']) {
        store.markDelivery(r.c, { kind, participantId: bob, status: 'failed' });
        store.markDelivery(r.c, { kind, participantId: bob, status: 'failed' });
      }
      assert.equal(events.length, 3);
      assert.deepEqual(store.hostView(r.c).participants.find((p) => p.id === bob).delivery,
        { invite: 'failed', draw: 'failed', gift: 'failed' });
    });

    it('a participant removed while a message was in flight is ignored', () => {
      const store = make();
      const r = room(store, { names: ['Bob'] });
      const bob = r.guests[0].participantId;
      store.removeParticipant(r.c, r.hostToken, bob);
      events.length = 0;
      store.markDelivery(r.c, { kind: 'invite', participantId: bob, status: 'sent' });
      store.markDelivery(r.c, { kind: 'invite', status: 'sent' });
      assert.deepEqual(events, []);
    });

    it('unknown kinds and statuses are programming errors', () => {
      const store = make();
      const r = room(store);
      assert.throws(() => store.markDelivery(r.c, { kind: 'sms', status: 'sent' }), RangeError);
      assert.throws(() => store.markDelivery(r.c, { kind: 'organiser', status: 'delivered' }), RangeError);
      assert.throws(() => store.markDelivery(r.c, {}), RangeError);
    });

    it('an unknown session is NOT_FOUND', () => {
      const store = make();
      throwsCode(() => store.markDelivery('NOPE-123', { kind: 'organiser', status: 'sent' }), 'NOT_FOUND');
    });
  });

  describe('removeParticipant', () => {
    it('removes, emits removed then participants_changed, and frees the name and email', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      events.length = 0;
      const bob = r.guests[0];
      store.removeParticipant(r.c, r.hostToken, bob.participantId);
      assert.deepEqual(events, [
        { type: 'removed', code: r.c, participantId: bob.participantId },
        { type: 'participants_changed', code: r.c },
      ]);
      assert.deepEqual(store.hostView(r.c).participants.map((p) => p.name), ['Host', 'Cy']);
      assert.equal(store.authenticate(r.c, bob.token), null);
      assert.equal(store.participantName(r.c, bob.participantId), null);
      store.invite(r.c, r.hostToken, person('Bob'));
    });

    it('errors: NOT_FOUND, FORBIDDEN, UNKNOWN_PARTICIPANT, CANNOT_REMOVE_HOST, ALREADY_DRAWN', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      throwsCode(() => store.removeParticipant('NOPE-123', r.hostToken, 'x'), 'NOT_FOUND');
      throwsCode(() => store.removeParticipant(r.c, r.guests[0].token, r.guests[1].participantId), 'FORBIDDEN');
      throwsCode(() => store.removeParticipant(r.c, 'garbage', r.guests[1].participantId), 'FORBIDDEN');
      throwsCode(() => store.removeParticipant(r.c, r.hostToken, 'nope'), 'UNKNOWN_PARTICIPANT');
      events.length = 0;
      throwsCode(() => store.removeParticipant(r.c, r.hostToken, r.hostPid), 'CANNOT_REMOVE_HOST');
      assert.deepEqual(events, []);
      store.draw(r.c, r.hostToken);
      throwsCode(() => store.removeParticipant(r.c, r.hostToken, r.guests[0].participantId), 'ALREADY_DRAWN');
      assert.equal(store.hostView(r.c).participants.length, 3);
    });
  });

  describe('draw', () => {
    it('thresholds', () => {
      const store = make();
      const ok = room(store, { names: ['Bob', 'Cy'] });
      store.draw(ok.c, ok.hostToken);
      assert.equal(store.hostView(ok.c).state, 'submitting');

      const few = room(store, { participate: false, names: ['Bob', 'Cy'] });
      throwsCode(() => store.draw(few.c, few.hostToken), 'TOO_FEW');
      assert.equal(store.hostView(few.c).state, 'waiting');

      const enough = room(store, { participate: false, names: ['Bob', 'Cy', 'Di'] });
      store.draw(enough.c, enough.hostToken);
      assert.equal(store.hostView(enough.c).state, 'submitting');
    });

    it('check order: NOT_FOUND, FORBIDDEN, ALREADY_DRAWN, TOO_FEW', () => {
      const store = make();
      throwsCode(() => store.draw('NOPE-123', 'x'), 'NOT_FOUND');
      const few = room(store, { names: ['Bob'] });
      throwsCode(() => store.draw(few.c, few.guests[0].token), 'FORBIDDEN');
      throwsCode(() => store.draw(few.c, few.hostToken), 'TOO_FEW');
      const full = room(store, { names: ['Bob', 'Cy'] });
      store.draw(full.c, full.hostToken);
      throwsCode(() => store.draw(full.c, full.guests[0].token), 'FORBIDDEN');
      for (const stage of ['submitting', 'presenting', 'concluded']) {
        const r = room(store, { names: ['Bob', 'Cy'] });
        toStage(store, r, stage);
        throwsCode(() => store.draw(r.c, r.hostToken), 'ALREADY_DRAWN');
      }
    });

    it('emits drawn after the state, assignments and gifts are set', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      events.length = 0;
      let atEmit;
      store.on((e) => {
        if (e.type === 'drawn') atEmit = { state: store.hostView(r.c).state, result: store.resultFor(r.c, r.hostPid), gifts: store.exportSession(r.c).gifts.length };
      });
      store.draw(r.c, r.hostToken);
      assert.deepEqual(events, [{ type: 'drawn', code: r.c }]);
      assert.equal(atEmit.state, 'submitting');
      assert.ok(atEmit.result);
      assert.equal(atEmit.gifts, 3);
    });

    it('a second draw gives ALREADY_DRAWN and changes nothing', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy', 'Di'] });
      store.draw(r.c, r.hostToken);
      const before = snapshot(store, r.c);
      const giftsBefore = store.exportSession(r.c).gifts;
      events.length = 0;
      throwsCode(() => store.draw(r.c, r.hostToken), 'ALREADY_DRAWN');
      assert.deepEqual(snapshot(store, r.c), before);
      assert.deepEqual(store.exportSession(r.c).gifts, giftsBefore);
      assert.deepEqual(events, []);
    });

    it('marks every draw email pending', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      store.draw(r.c, r.hostToken);
      for (const p of store.hostView(r.c).participants) assert.equal(p.delivery.draw, 'pending');
    });

    it('creates one gift per giver, with its own id unrelated to participant ids', () => {
      const store = make({ genId: newUuidLike() });
      const r = room(store, { names: ['Bob', 'Cy', 'Di'] });
      store.draw(r.c, r.hostToken);
      const snap = store.exportSession(r.c);
      const participantIds = new Set(snap.participants.map((p) => p.id));
      assert.equal(snap.gifts.length, 4);
      assert.deepEqual(new Set(snap.gifts.map((g) => g.giverId)), participantIds);
      assert.equal(new Set(snap.gifts.map((g) => g.id)).size, 4);
      for (const g of snap.gifts) assert.ok(!participantIds.has(g.id));
      assert.equal(snap.giftOrder, null);
    });

    it('an opted-out host never appears as giver or receiver', () => {
      const store = make();
      const r = room(store, { participate: false, names: ['Bob', 'Cy', 'Di', 'Ed'] });
      store.draw(r.c, r.hostToken);
      const names = new Set(['Bob', 'Cy', 'Di', 'Ed']);
      assert.equal(store.hostView(r.c).participants.some((p) => p.isHost), false);
      for (const g of r.guests) {
        const res = store.resultFor(r.c, g.participantId);
        assert.ok(names.has(res.assignedName));
        assert.notEqual(res.assignedName, g.name);
      }
    });

    it('resultFor is correct for every participant', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy', 'Di', 'Ed'] });
      const funFacts = new Map([['Host', 'hf'], ...r.guests.map((g) => [g.name, `fact ${g.name}`])]);
      store.draw(r.c, r.hostToken);
      const view = store.hostView(r.c).participants;
      const received = new Set();
      for (const p of view) {
        const res = store.resultFor(r.c, p.id);
        assert.notEqual(res.assignedName, p.name);
        assert.equal(res.assignedFunFact, funFacts.get(res.assignedName));
        received.add(res.assignedName);
      }
      assert.equal(received.size, view.length);
    });
  });

  describe('resultFor and participantName', () => {
    it('no result while waiting; the same result in every later stage', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      assert.equal(store.resultFor(r.c, r.hostPid), null);
      store.draw(r.c, r.hostToken);
      const result = store.resultFor(r.c, r.hostPid);
      assert.ok(result);
      store.closeSubmissions(r.c, r.hostToken);
      assert.deepEqual(store.resultFor(r.c, r.hostPid), result);
      store.closePresentation(r.c, r.hostToken);
      assert.deepEqual(store.resultFor(r.c, r.hostPid), result);
    });

    it('null for unknown participants, NOT_FOUND for unknown sessions', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      store.draw(r.c, r.hostToken);
      assert.equal(store.resultFor(r.c, 'nobody'), null);
      assert.equal(store.participantName(r.c, 'nobody'), null);
      assert.equal(store.participantName('NOPE-123', r.hostPid), null);
      throwsCode(() => store.resultFor('NOPE-123', r.hostPid), 'NOT_FOUND');
      assert.equal(store.participantName(r.c, r.hostPid), 'Host');
    });

    it('null for a participant removed before the draw', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy', 'Di'] });
      store.removeParticipant(r.c, r.hostToken, r.guests[0].participantId);
      store.draw(r.c, r.hostToken);
      assert.equal(store.resultFor(r.c, r.guests[0].participantId), null);
    });
  });

  describe('closeSubmissions', () => {
    it('moves to presenting, fixes a shuffled gift order and emits submissions_closed', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy', 'Di'] });
      store.draw(r.c, r.hostToken);
      events.length = 0;
      store.closeSubmissions(r.c, r.hostToken);
      assert.deepEqual(events, [{ type: 'submissions_closed', code: r.c }]);
      const snap = store.exportSession(r.c);
      assert.equal(snap.state, 'presenting');
      assert.deepEqual([...snap.giftOrder].sort(), snap.gifts.map((g) => g.id).sort());
      store.closePresentation(r.c, r.hostToken);
      assert.deepEqual(store.exportSession(r.c).giftOrder, snap.giftOrder);
    });

    it('the order is shuffled, not the order the gifts were created in', () => {
      let reordered = 0;
      for (let seed = 1; seed <= 20; seed++) {
        const store = make({ randomInt: seededRandomInt(seed) });
        const r = room(store, { names: ['Bob', 'Cy', 'Di', 'Ed', 'Fi'] });
        store.draw(r.c, r.hostToken);
        store.closeSubmissions(r.c, r.hostToken);
        const { gifts, giftOrder } = store.exportSession(r.c);
        if (giftOrder.join() !== gifts.map((g) => g.id).join()) reordered++;
      }
      assert.ok(reordered > 0);
    });

    it('errors: NOT_FOUND, FORBIDDEN, WRONG_STAGE', () => {
      const store = make();
      throwsCode(() => store.closeSubmissions('NOPE-123', 'x'), 'NOT_FOUND');
      for (const stage of ['waiting', 'presenting', 'concluded']) {
        const r = room(store, { names: ['Bob', 'Cy'] });
        toStage(store, r, stage);
        throwsCode(() => store.closeSubmissions(r.c, r.guests[0].token), 'FORBIDDEN');
        throwsCode(() => store.closeSubmissions(r.c, r.hostToken), 'WRONG_STAGE');
        assert.equal(store.hostView(r.c).state, stage);
      }
    });
  });

  describe('closePresentation', () => {
    it('concludes: every gift email pending, emits concluded', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'presenting');
      events.length = 0;
      store.closePresentation(r.c, r.hostToken);
      assert.deepEqual(events, [{ type: 'concluded', code: r.c }]);
      const view = store.hostView(r.c);
      assert.equal(view.state, 'concluded');
      for (const p of view.participants) assert.equal(p.delivery.gift, 'pending');
    });

    it('errors: NOT_FOUND, FORBIDDEN, WRONG_STAGE', () => {
      const store = make();
      throwsCode(() => store.closePresentation('NOPE-123', 'x'), 'NOT_FOUND');
      for (const stage of ['waiting', 'submitting', 'concluded']) {
        const r = room(store, { names: ['Bob', 'Cy'] });
        toStage(store, r, stage);
        throwsCode(() => store.closePresentation(r.c, r.guests[0].token), 'FORBIDDEN');
        throwsCode(() => store.closePresentation(r.c, r.hostToken), 'WRONG_STAGE');
        assert.equal(store.hostView(r.c).state, stage);
      }
    });
  });

  describe('close', () => {
    it('while waiting: removes the session, emits closed(host) and clears the timer', () => {
      const store = make();
      const r = room(store, { names: ['Bob'] });
      assert.equal(timers.pending(), 1);
      events.length = 0;
      store.close(r.c, r.hostToken);
      assert.equal(timers.pending(), 0);
      assert.equal(store.size(), 0);
      assert.deepEqual(events, [{ type: 'closed', code: r.c, reason: 'host' }]);
      throwsCode(() => store.hostView(r.c), 'NOT_FOUND');
      throwsCode(() => store.close(r.c, r.hostToken), 'NOT_FOUND');
    });

    it('closing early, after the draw but before the end, concludes first', () => {
      for (const stage of ['submitting', 'presenting']) {
        const store = make();
        const r = room(store, { names: ['Bob', 'Cy'] });
        toStage(store, r, stage);
        events.length = 0;
        let atConclude;
        store.on((e) => { if (e.type === 'concluded') atConclude = store.exportSession(r.c); });
        store.close(r.c, r.hostToken);
        assert.deepEqual(types(), ['concluded', 'closed'], stage);
        assert.equal(atConclude.state, 'concluded');
        for (const p of atConclude.participants) assert.equal(p.delivery.gift, 'pending');
        assert.equal(store.size(), 0);
      }
    });

    it('closing a concluded event does not conclude it again', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'concluded');
      events.length = 0;
      store.close(r.c, r.hostToken);
      assert.deepEqual(types(), ['closed']);
    });

    it('requires the host token', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      throwsCode(() => store.close('NOPE-123', r.hostToken), 'NOT_FOUND');
      throwsCode(() => store.close(r.c, r.guests[0].token), 'FORBIDDEN');
      assert.equal(store.size(), 1);
    });
  });

  describe('expiry', () => {
    it('expires at the end date while waiting', () => {
      const store = make();
      const r = room(store, { names: ['Bob'] });
      events.length = 0;
      timers.advance(LIFETIME - 1);
      assert.equal(store.size(), 1);
      assert.deepEqual(events, []);
      timers.advance(1);
      assert.equal(store.size(), 0);
      assert.deepEqual(events, [{ type: 'closed', code: r.c, reason: 'ttl' }]);
      assert.equal(timers.pending(), 0);
    });

    it('expiring after the draw concludes first; a concluded event just closes', () => {
      for (const [stage, expected] of [['submitting', ['concluded', 'closed']], ['presenting', ['concluded', 'closed']], ['concluded', ['closed']]]) {
        timers = fakeTimers();
        const store = make();
        const r = room(store, { names: ['Bob', 'Cy'] });
        toStage(store, r, stage);
        events.length = 0;
        timers.advance(LIFETIME);
        assert.deepEqual(types(), expected, stage);
        assert.deepEqual(events.at(-1), { type: 'closed', code: r.c, reason: 'ttl' });
      }
    });

    it('is measured from the end date, not from activity', () => {
      const store = make();
      const r = room(store);
      timers.advance(LIFETIME - 10);
      store.invite(r.c, r.hostToken, person('Bob'));
      timers.advance(10);
      assert.equal(store.size(), 0);
    });

    it('events longer than the timer limit expire on time through re-armed timers', () => {
      for (const days of [30, 60]) {
        timers = fakeTimers();
        const store = make();
        const r = room(store, { event: eventSettings({ days }) });
        const endsAt = days * DAY_MS;
        assert.ok(endsAt > MAX_TIMER_MS);
        timers.advance(MAX_TIMER_MS);
        assert.equal(store.size(), 1, `${days} days: still open after the first timer`);
        assert.equal(timers.pending(), 1);
        timers.advance(endsAt - MAX_TIMER_MS - 1);
        assert.equal(store.size(), 1, `${days} days: open 1 ms before the end`);
        timers.advance(1);
        assert.equal(store.size(), 0, `${days} days: closed at the end`);
        assert.deepEqual(events.at(-1), { type: 'closed', code: r.c, reason: 'ttl' });
        assert.equal(timers.pending(), 0);
      }
    });

    it('an expired session is gone: later calls fail NOT_FOUND', () => {
      const store = make();
      const r = room(store, { names: ['Bob'] });
      timers.advance(LIFETIME);
      const calls = [
        () => store.invite(r.c, r.hostToken, person('Cy')),
        () => store.resendInvite(r.c, r.hostToken, r.guests[0].participantId),
        () => store.authenticate(r.c, r.hostToken),
        () => store.setFunFact(r.c, r.hostToken, 'x'),
        () => store.markOpened(r.c, r.hostPid),
        () => store.markDelivery(r.c, { kind: 'organiser', status: 'sent' }),
        () => store.hostView(r.c),
        () => store.draw(r.c, r.hostToken),
        () => store.closeSubmissions(r.c, r.hostToken),
        () => store.closePresentation(r.c, r.hostToken),
        () => store.removeParticipant(r.c, r.hostToken, r.hostPid),
        () => store.close(r.c, r.hostToken),
        () => store.resultFor(r.c, r.hostPid),
      ];
      for (const call of calls) throwsCode(call, 'NOT_FOUND');
      assert.equal(store.exportSession(r.c), null);
    });
  });

  describe('views', () => {
    it('hostView never carries tokens, keys or assignments, and returns copies', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      const next = [
        () => store.draw(r.c, r.hostToken),
        () => store.closeSubmissions(r.c, r.hostToken),
        () => store.closePresentation(r.c, r.hostToken),
      ];
      for (const stage of STAGES) {
        const view = store.hostView(r.c);
        assert.equal(view.state, stage);
        const json = JSON.stringify(view);
        for (const key of ['token', 'nameKey', 'emailKey', 'assignedTo', 'giverId']) assert.ok(!json.includes(key), key);
        for (const p of view.participants) {
          assert.deepEqual(Object.keys(p).sort(), ['delivery', 'email', 'funFact', 'id', 'isHost', 'name', 'opened']);
        }
        next.shift()?.();
      }
      const view = store.hostView(r.c);
      view.event.name = 'x';
      view.organiser.email = 'x';
      view.participants[0].delivery.invite = 'x';
      const again = store.hostView(r.c);
      assert.equal(again.event.name, 'Office party');
      assert.equal(again.organiser.email, 'host@example.com');
      assert.equal(again.participants[0].delivery.invite, null);
      throwsCode(() => store.hostView('NOPE-123'), 'NOT_FOUND');
    });

    it('exportSession returns the full state as copies, or null', () => {
      const store = make();
      assert.equal(store.exportSession('NOPE-123'), null);
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'presenting');
      const snap = store.exportSession(r.c);
      assert.equal(snap.code, r.c);
      assert.equal(snap.hostToken, r.hostToken);
      assert.equal(snap.state, 'presenting');
      assert.deepEqual(snap.event, eventSettings());
      assert.deepEqual(snap.host, { name: 'Host', email: 'host@example.com', delivery: 'pending' });
      assert.equal(snap.participants.length, 3);
      assert.ok(snap.participants.every((p) => typeof p.token === 'string' && p.assignedTo && p.emailKey));
      assert.equal(snap.gifts.length, 3);
      assert.equal(snap.giftOrder.length, 3);
      snap.giftOrder.reverse();
      snap.participants[0].delivery.draw = 'x';
      snap.gifts[0].giverId = 'x';
      const again = store.exportSession(r.c);
      assert.notDeepEqual(again.giftOrder, snap.giftOrder);
      assert.equal(again.participants[0].delivery.draw, 'pending');
      assert.notEqual(again.gifts[0].giverId, 'x');
    });
  });

  describe('restoreSessions', () => {
    it('rehydrates every stage and arms the timer for the remaining time', () => {
      for (const stage of STAGES) {
        timers = fakeTimers();
        const store = make();
        const r = room(store, { names: ['Bob', 'Cy'] });
        toStage(store, r, stage);
        store.markOpened(r.c, r.guests[0].participantId);
        const snap = store.exportSession(r.c);
        timers.advance(LIFETIME / 2);

        const fresh = make();
        const { restored, expired } = fresh.restoreSessions([snap]);
        assert.deepEqual(restored, [r.c]);
        assert.deepEqual(expired, []);
        assert.deepEqual(fresh.exportSession(r.c), snap, stage);
        assert.deepEqual(fresh.authenticate(r.c, r.hostToken), { role: 'host', participantId: r.hostPid });

        timers.advance(LIFETIME / 2 - 1);
        assert.equal(fresh.size(), 1);
        timers.advance(1);
        assert.equal(fresh.size(), 0);
      }
    });

    it('restored sessions keep working', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      store.draw(r.c, r.hostToken);
      const fresh = make();
      fresh.restoreSessions([store.exportSession(r.c)]);
      fresh.closeSubmissions(r.c, r.hostToken);
      fresh.closePresentation(r.c, r.hostToken);
      assert.equal(fresh.hostView(r.c).state, 'concluded');
      assert.deepEqual(fresh.resultFor(r.c, r.hostPid), store.resultFor(r.c, r.hostPid));
    });

    it('a long remaining time is re-armed after a restore too', () => {
      const store = make();
      const r = room(store, { event: eventSettings({ days: 50 }) });
      const fresh = make();
      fresh.restoreSessions([store.exportSession(r.c)]);
      timers.advance(MAX_TIMER_MS);
      assert.equal(fresh.size(), 1);
      timers.advance(50 * DAY_MS - MAX_TIMER_MS);
      assert.equal(fresh.size(), 0);
    });

    it('reports (and skips) a session whose end date passed while down', () => {
      const store = make();
      const r = room(store);
      const snap = store.exportSession(r.c);
      timers.advance(LIFETIME);

      const fresh = make();
      const { restored, expired } = fresh.restoreSessions([snap]);
      assert.deepEqual(restored, []);
      assert.deepEqual(expired, [r.c]);
      assert.equal(fresh.size(), 0);
    });
  });

  describe('lifecycle plumbing', () => {
    it('dispose clears sessions and timers', () => {
      const store = make();
      room(store);
      room(store, { participate: false });
      assert.equal(timers.pending(), 2);
      events.length = 0;
      store.dispose();
      assert.equal(store.size(), 0);
      assert.equal(timers.pending(), 0);
      timers.advance(LIFETIME * 2);
      assert.deepEqual(events, []);
    });

    it('a throwing listener does not stop others and does not break the store', () => {
      const store = make();
      const seen = [];
      store.on(() => { throw new Error('boom'); });
      store.on((e) => seen.push(e.type));
      const r = room(store);
      store.invite(r.c, r.hostToken, person('Bob'));
      assert.deepEqual(seen, ['created', 'invited', 'participants_changed']);
      assert.equal(listenerErrors.length, 3);
      assert.equal(listenerErrors[0].message, 'boom');
      assert.equal(store.hostView(r.c).participants.length, 2);
    });

    it('unsubscribe stops delivery', () => {
      const store = make();
      const seen = [];
      const off = store.on((e) => seen.push(e));
      const r = room(store);
      seen.length = 0;
      off();
      store.invite(r.c, r.hostToken, person('Bob'));
      assert.deepEqual(seen, []);
    });

    it('uses the real timers and defaults when not injected', () => {
      const store = createStore({ onListenerError() {} });
      const out = store.createSession(hostInput({ participate: false, event: eventSettings({ now: Date.now() }) }));
      assert.match(out.code, /^[A-Z]{3,10}-\d{3}$/);
      assert.equal(store.size(), 1);
      store.dispose();
      assert.equal(store.size(), 0);
    });
  });
});

function newUuidLike() {
  let n = 0;
  return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
}

describe('fakeTimers', () => {
  it('fires due timers in time order and tracks now and pending', () => {
    const t = fakeTimers();
    const fired = [];
    t.setTimeout(() => fired.push('b'), 20);
    const a = t.setTimeout(() => fired.push('a'), 10);
    t.setTimeout(() => fired.push('c'), 30);
    assert.equal(a.unref(), a);
    assert.equal(t.pending(), 3);
    t.advance(25);
    assert.deepEqual(fired, ['a', 'b']);
    assert.equal(t.now(), 25);
    assert.equal(t.pending(), 1);
    t.advance(5);
    assert.deepEqual(fired, ['a', 'b', 'c']);
  });

  it('clearTimeout disarms and nested timers fire within the same advance', () => {
    const t = fakeTimers();
    const fired = [];
    const h = t.setTimeout(() => fired.push('x'), 5);
    t.clearTimeout(h);
    t.setTimeout(() => t.setTimeout(() => fired.push('nested'), 5), 5);
    t.advance(10);
    assert.deepEqual(fired, ['nested']);
    assert.equal(t.pending(), 0);
  });
});
