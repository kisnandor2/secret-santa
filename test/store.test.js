import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../src/store.js';
import { seededRandomInt } from './helpers/rng.js';
import { person, hostInput } from './helpers/fixtures.js';

// the store trusts its callers on the deadline; any instant will do here
const DEADLINE = 1000 + 7 * 86_400_000;

const counter = (prefix) => { let n = 0; return () => `${prefix}${++n}`; };
const codeSeq = () => { let n = 0; return () => `W${n++}-${100 + n}`; };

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
    now: () => 1000,
    onListenerError: (e) => listenerErrors.push(e),
    ...opts,
  });
  store.on((e) => events.push(e));
  return store;
};

const throwsCode = (fn, errCode) => assert.throws(fn, (e) => e.code === errCode, `expected ${errCode}`);

const tokenOf = (store, code, participantId) =>
  store.exportSession(code).participants.find((p) => p.id === participantId).token;

// host (participating unless told otherwise) + guests who join
const room = (store, { participate = true, names = [] } = {}) => {
  const created = store.createSession(hostInput({ participate }));
  const guests = names.map((name) => {
    const joined = store.join(created.code, person(name, `fact ${name}`));
    return { name, participantId: joined.participantId, token: joined.token };
  });
  return { c: created.code, hostToken: created.hostToken, hostPid: created.participantId, guests };
};

const STAGES = ['waiting', 'drawn', 'opened', 'delivered'];

// advances from the session's current stage, so a test can walk the stages one step at a time
const toStage = (store, r, stage) => {
  const steps = {
    drawn: () => store.draw(r.c, r.hostToken, DEADLINE),
    // fills in only the gifts still missing, so a test's own gift (a photo-only one, say) survives
    opened: () => {
      for (const g of r.guests) {
        if (!store.sentGift(r.c, g.participantId)) store.writeGift(r.c, g.token, `gift from ${g.name}`);
      }
      if (r.hostPid && !store.sentGift(r.c, r.hostPid)) store.writeGift(r.c, r.hostToken, 'gift from host');
      store.openPresents(r.c, r.hostToken);
    },
    delivered: () => {
      for (const gift of store.exportSession(r.c).gifts) store.unwrapGift(r.c, r.hostToken, gift.id);
      store.deliver(r.c, r.hostToken);
    },
  };
  const from = STAGES.indexOf(store.exportSession(r.c).state);
  for (const next of STAGES.slice(from + 1, STAGES.indexOf(stage) + 1)) steps[next]();
};

const types = () => events.map((e) => e.type);

describe('store', () => {
  beforeEach(() => {
    events = [];
    listenerErrors = [];
  });

  describe('createSession', () => {
    it('with a participating host', () => {
      const store = make();
      const out = store.createSession(hostInput({ funFact: 'likes tea' }));
      assert.ok(out.participantId);
      assert.deepEqual(store.hostView(out.code), {
        state: 'waiting',
        expected: 1,
        participants: [{
          id: out.participantId, name: 'Host', funFact: 'likes tea', isHost: true, claimed: false,
        }],
      });
      assert.deepEqual(store.authenticate(out.code, out.hostToken), { role: 'host', participantId: out.participantId });
      assert.equal(store.size(), 1);
      assert.deepEqual(events, [{ type: 'created', code: out.code }]);
    });

    it('the host participant token is the hostToken', () => {
      const store = make();
      const out = store.createSession(hostInput());
      assert.equal(tokenOf(store, out.code, out.participantId), out.hostToken);
    });

    it('with an opted-out host: no participant', () => {
      const store = make();
      const out = store.createSession(hostInput({ participate: false }));
      assert.equal(out.participantId, null);
      const view = store.hostView(out.code);
      assert.deepEqual(view.participants, []);
      assert.deepEqual(store.authenticate(out.code, out.hostToken), { role: 'host', participantId: null });
    });

    it('copies the event settings', () => {
      const store = make();
      const event = { name: 'Office party', game: null, theme: 'celebration', banner: 'party' };
      const out = store.createSession(hostInput({ event }));
      event.name = 'changed';
      assert.equal(store.eventOf(out.code).name, 'Office party');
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

  describe('join', () => {
    it('adds a guest and emits participants_changed', () => {
      const store = make();
      const r = room(store);
      events.length = 0;
      const out = store.join(r.c, person('Bob', 'likes tea'));
      assert.deepEqual(Object.keys(out), ['participantId', 'token']);
      assert.deepEqual(events, [{ type: 'participants_changed', code: r.c }]);
      const bob = store.hostView(r.c).participants.find((p) => p.id === out.participantId);
      assert.deepEqual(bob, {
        id: out.participantId, name: 'Bob', funFact: 'likes tea', isHost: false, claimed: false,
      });
      assert.notEqual(out.token, r.hostToken);
      assert.deepEqual(store.authenticate(r.c, out.token), { role: 'participant', participantId: out.participantId });
      assert.equal(store.participantName(r.c, out.participantId), 'Bob');
    });

    it('error precedence: NOT_FOUND, ALREADY_DRAWN, SESSION_FULL, NAME_TAKEN', () => {
      const store = make({ maxParticipants: 3 });
      throwsCode(() => store.join('NOPE-123', person('Bob')), 'NOT_FOUND');

      const drawn = room(store, { names: ['Bob', 'Cy'] });
      store.draw(drawn.c, drawn.hostToken, DEADLINE);
      throwsCode(() => store.join(drawn.c, person('Zed')), 'ALREADY_DRAWN');

      const full = room(store, { names: ['Bob', 'Cy'] });
      throwsCode(() => store.join(full.c, person('Di')), 'SESSION_FULL');

      const open = room(store, { names: ['Bob'] });
      throwsCode(() => store.join(open.c, person('Bob')), 'NAME_TAKEN');
      throwsCode(() => store.join(open.c, person('BOB')), 'NAME_TAKEN');
    });

    it('the host name is taken when the host participates', () => {
      const store = make();
      const r = room(store);
      throwsCode(() => store.join(r.c, person('Host')), 'NAME_TAKEN');
      throwsCode(() => store.join(r.c, person('host')), 'NAME_TAKEN');
    });

    it("an opted-out host's name is free", () => {
      const store = make();
      const r = room(store, { participate: false });
      store.join(r.c, person('Host'));
      assert.equal(store.hostView(r.c).participants.length, 1);
    });

    it('SESSION_FULL counts a participating host', () => {
      const store = make({ maxParticipants: 2 });
      const r = room(store, { names: ['Bob'] });
      throwsCode(() => store.join(r.c, person('Cy')), 'SESSION_FULL');
      assert.equal(store.hostView(r.c).participants.length, 2);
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

  describe('removeParticipant', () => {
    it('removes, emits removed then participants_changed, and frees the name', () => {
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
      store.join(r.c, person('Bob'));
    });

    it('errors: NOT_FOUND, FORBIDDEN, ALREADY_DRAWN, UNKNOWN_PARTICIPANT, CANNOT_REMOVE_HOST', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      throwsCode(() => store.removeParticipant('NOPE-123', r.hostToken, 'x'), 'NOT_FOUND');
      throwsCode(() => store.removeParticipant(r.c, r.guests[0].token, r.guests[1].participantId), 'FORBIDDEN');
      throwsCode(() => store.removeParticipant(r.c, 'garbage', r.guests[1].participantId), 'FORBIDDEN');
      throwsCode(() => store.removeParticipant(r.c, r.hostToken, 'nope'), 'UNKNOWN_PARTICIPANT');
      events.length = 0;
      throwsCode(() => store.removeParticipant(r.c, r.hostToken, r.hostPid), 'CANNOT_REMOVE_HOST');
      assert.deepEqual(events, []);
      store.draw(r.c, r.hostToken, DEADLINE);
      throwsCode(() => store.removeParticipant(r.c, r.hostToken, r.guests[0].participantId), 'ALREADY_DRAWN');
      assert.equal(store.hostView(r.c).participants.length, 3);
    });
  });

  describe('draw', () => {
    it('thresholds', () => {
      const store = make();
      const ok = room(store, { names: ['Bob', 'Cy'] });
      store.draw(ok.c, ok.hostToken, DEADLINE);
      assert.equal(store.hostView(ok.c).state, 'drawn');

      const few = room(store, { participate: false, names: ['Bob', 'Cy'] });
      throwsCode(() => store.draw(few.c, few.hostToken, DEADLINE), 'TOO_FEW');
      assert.equal(store.hostView(few.c).state, 'waiting');

      const enough = room(store, { participate: false, names: ['Bob', 'Cy', 'Di'] });
      store.draw(enough.c, enough.hostToken, DEADLINE);
      assert.equal(store.hostView(enough.c).state, 'drawn');
    });

    it('check order: NOT_FOUND, FORBIDDEN, ALREADY_DRAWN, TOO_FEW', () => {
      const store = make();
      throwsCode(() => store.draw('NOPE-123', 'x', DEADLINE), 'NOT_FOUND');
      const few = room(store, { names: ['Bob'] });
      throwsCode(() => store.draw(few.c, few.guests[0].token, DEADLINE), 'FORBIDDEN');
      throwsCode(() => store.draw(few.c, few.hostToken, DEADLINE), 'TOO_FEW');
      const full = room(store, { names: ['Bob', 'Cy'] });
      store.draw(full.c, full.hostToken, DEADLINE);
      throwsCode(() => store.draw(full.c, full.guests[0].token, DEADLINE), 'FORBIDDEN');
      for (const stage of ['drawn', 'opened', 'delivered']) {
        const r = room(store, { names: ['Bob', 'Cy'] });
        toStage(store, r, stage);
        throwsCode(() => store.draw(r.c, r.hostToken, DEADLINE), 'ALREADY_DRAWN');
      }
    });

    it('emits drawn after the state and assignments are set', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      events.length = 0;
      let atEmit;
      store.on((e) => {
        if (e.type === 'drawn') atEmit = { state: store.hostView(r.c).state, match: store.matchFor(r.c, r.hostPid) };
      });
      store.draw(r.c, r.hostToken, DEADLINE);
      assert.deepEqual(events, [{ type: 'drawn', code: r.c }]);
      assert.equal(atEmit.state, 'drawn');
      assert.ok(atEmit.match);
    });

    it('a second draw gives ALREADY_DRAWN and changes nothing', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy', 'Di'] });
      store.draw(r.c, r.hostToken, DEADLINE);
      const before = store.exportSession(r.c);
      events.length = 0;
      throwsCode(() => store.draw(r.c, r.hostToken, DEADLINE), 'ALREADY_DRAWN');
      assert.deepEqual(store.exportSession(r.c), before);
      assert.deepEqual(events, []);
    });

    it('an opted-out host never appears as giver or receiver', () => {
      const store = make();
      const r = room(store, { participate: false, names: ['Bob', 'Cy', 'Di', 'Ed'] });
      store.draw(r.c, r.hostToken, DEADLINE);
      const names = new Set(['Bob', 'Cy', 'Di', 'Ed']);
      assert.equal(store.hostView(r.c).participants.some((p) => p.isHost), false);
      for (const g of r.guests) {
        const match = store.matchFor(r.c, g.participantId);
        assert.ok(names.has(match.assignedName));
        assert.notEqual(match.assignedName, g.name);
      }
    });

    it('matchFor is correct for every participant', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy', 'Di', 'Ed'] });
      const funFacts = new Map([['Host', 'hf'], ...r.guests.map((g) => [g.name, `fact ${g.name}`])]);
      store.draw(r.c, r.hostToken, DEADLINE);
      const view = store.hostView(r.c).participants;
      const received = new Set();
      for (const p of view) {
        const match = store.matchFor(r.c, p.id);
        assert.notEqual(match.assignedName, p.name);
        assert.equal(match.assignedFunFact, funFacts.get(match.assignedName));
        received.add(match.assignedName);
      }
      assert.equal(received.size, view.length);
    });
  });

  describe('matchFor', () => {
    it('no match while waiting; the same match in every later stage', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      assert.equal(store.matchFor(r.c, r.hostPid), null);
      toStage(store, r, 'drawn');
      const match = store.matchFor(r.c, r.hostPid);
      assert.ok(match);
      toStage(store, r, 'opened');
      assert.deepEqual(store.matchFor(r.c, r.hostPid), match);
      toStage(store, r, 'delivered');
      assert.deepEqual(store.matchFor(r.c, r.hostPid), match);
    });

    it('null for unknown participants, NOT_FOUND for unknown sessions', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      store.draw(r.c, r.hostToken, DEADLINE);
      assert.equal(store.matchFor(r.c, 'nobody'), null);
      throwsCode(() => store.matchFor('NOPE-123', r.hostPid), 'NOT_FOUND');
    });

    it('null for a participant removed before the draw', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy', 'Di'] });
      store.removeParticipant(r.c, r.hostToken, r.guests[0].participantId);
      store.draw(r.c, r.hostToken, DEADLINE);
      assert.equal(store.matchFor(r.c, r.guests[0].participantId), null);
    });
  });

  describe('writeGift', () => {
    it('a participant writes their gift text and emits gift_written with image: false', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      store.draw(r.c, r.hostToken, DEADLINE);
      events.length = 0;
      store.writeGift(r.c, r.guests[0].token, 'a coffee mug');
      assert.deepEqual(events, [{ type: 'gift_written', code: r.c, participantId: r.guests[0].participantId, image: false }]);
      const exported = store.exportSession(r.c);
      const bobGift = exported.gifts.find((g) => g.giverId === r.guests[0].participantId);
      assert.equal(bobGift.text, 'a coffee mug');
      assert.equal(bobGift.image, null);
      assert.equal(bobGift.opened, false);
    });

    it('rewriting a gift updates the text but keeps the same id and image', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      store.draw(r.c, r.hostToken, DEADLINE);
      store.writeGift(r.c, r.guests[0].token, 'first');
      const exported = store.exportSession(r.c);
      const gift1 = exported.gifts.find((g) => g.giverId === r.guests[0].participantId);
      const id1 = gift1.id;
      store.writeGift(r.c, r.guests[0].token, 'second');
      const exported2 = store.exportSession(r.c);
      const gift2 = exported2.gifts.find((g) => g.giverId === r.guests[0].participantId);
      const id2 = gift2.id;
      assert.equal(id1, id2);
      assert.equal(gift2.text, 'second');
      assert.equal(gift2.image, null);
    });

    it('errors: NOT_FOUND, FORBIDDEN, WRONG_STAGE', () => {
      const store = make();
      throwsCode(() => store.writeGift('NOPE-123', 'x', 'gift'), 'NOT_FOUND');
      const r = room(store, { names: ['Bob', 'Cy'] });
      throwsCode(() => store.writeGift(r.c, r.guests[0].token, 'gift'), 'WRONG_STAGE');
      toStage(store, r, 'drawn');
      throwsCode(() => store.writeGift(r.c, 'garbage', 'gift'), 'FORBIDDEN');
      store.writeGift(r.c, r.guests[0].token, 'gift');
      toStage(store, r, 'opened');
      throwsCode(() => store.writeGift(r.c, r.guests[0].token, 'gift'), 'WRONG_STAGE');
      toStage(store, r, 'delivered');
      throwsCode(() => store.writeGift(r.c, r.guests[0].token, 'gift'), 'WRONG_STAGE');
    });

    it('writeGift(null) with an existing photo keeps the photo and clears the text', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'drawn');
      store.writeGift(r.c, r.guests[0].token, 'original text');
      store.setGiftImage(r.c, r.guests[0].token, { type: 'image/png', bytes: Buffer.from('fake-photo') });
      const before = store.sentGift(r.c, r.guests[0].participantId);
      assert.equal(before.text, 'original text');
      assert.ok(before.image);
      store.writeGift(r.c, r.guests[0].token, null);
      const after = store.sentGift(r.c, r.guests[0].participantId);
      assert.equal(after.text, null);
      assert.equal(after.image, before.image);
      assert.equal(after.id, before.id);
    });

    it('writeGift(null) without a photo is GIFT_EMPTY', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'drawn');
      store.writeGift(r.c, r.guests[0].token, 'some text');
      throwsCode(() => store.writeGift(r.c, r.guests[0].token, null), 'GIFT_EMPTY');
      const sent = store.sentGift(r.c, r.guests[0].participantId);
      assert.equal(sent.text, 'some text');
    });
  });

  describe('setGiftImage', () => {
    it('sets a photo and emits gift_written with image: true', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'drawn');
      events.length = 0;
      const bytes = Buffer.from('fake-png-data');
      store.setGiftImage(r.c, r.guests[0].token, { type: 'image/png', bytes });
      assert.deepEqual(events, [{ type: 'gift_written', code: r.c, participantId: r.guests[0].participantId, image: true }]);
      const sent = store.sentGift(r.c, r.guests[0].participantId);
      assert.ok(sent.id);
      assert.equal(sent.text, null);
      assert.ok(sent.image);
      const exported = store.exportSession(r.c);
      const gift = exported.gifts.find((g) => g.giverId === r.guests[0].participantId);
      assert.ok(gift.image);
      assert.equal(gift.image.id, sent.image);
      assert.equal(gift.image.type, 'image/png');
      assert.deepEqual(gift.image.bytes, bytes);
    });

    it('replacing a photo changes the image id but keeps the gift id', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'drawn');
      store.setGiftImage(r.c, r.guests[0].token, { type: 'image/png', bytes: Buffer.from('first') });
      const after1 = store.sentGift(r.c, r.guests[0].participantId);
      const giftId1 = after1.id;
      const imageId1 = after1.image;
      store.setGiftImage(r.c, r.guests[0].token, { type: 'image/jpeg', bytes: Buffer.from('second') });
      const after2 = store.sentGift(r.c, r.guests[0].participantId);
      assert.equal(after2.id, giftId1);
      assert.notEqual(after2.image, imageId1);
    });

    it('setGiftImage(null) removes a photo from a gift with text', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'drawn');
      store.writeGift(r.c, r.guests[0].token, 'gift text');
      store.setGiftImage(r.c, r.guests[0].token, { type: 'image/png', bytes: Buffer.from('photo') });
      const before = store.sentGift(r.c, r.guests[0].participantId);
      assert.ok(before.image);
      store.setGiftImage(r.c, r.guests[0].token, null);
      const after = store.sentGift(r.c, r.guests[0].participantId);
      assert.equal(after.text, 'gift text');
      assert.equal(after.image, null);
      assert.equal(after.id, before.id);
    });

    it('setGiftImage(null) on a photo-only gift is GIFT_EMPTY and the photo stays', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'drawn');
      store.setGiftImage(r.c, r.guests[0].token, { type: 'image/png', bytes: Buffer.from('photo') });
      const before = store.sentGift(r.c, r.guests[0].participantId);
      assert.ok(before.image);
      throwsCode(() => store.setGiftImage(r.c, r.guests[0].token, null), 'GIFT_EMPTY');
      const after = store.sentGift(r.c, r.guests[0].participantId);
      assert.deepEqual(after, before);
    });

    it('errors: NOT_FOUND, FORBIDDEN, WRONG_STAGE', () => {
      const store = make();
      throwsCode(() => store.setGiftImage('NOPE-123', 'x', { type: 'image/png', bytes: Buffer.from('x') }), 'NOT_FOUND');
      const r = room(store, { names: ['Bob', 'Cy'] });
      throwsCode(() => store.setGiftImage(r.c, r.guests[0].token, { type: 'image/png', bytes: Buffer.from('x') }), 'WRONG_STAGE');
      toStage(store, r, 'drawn');
      throwsCode(() => store.setGiftImage(r.c, 'garbage', { type: 'image/png', bytes: Buffer.from('x') }), 'FORBIDDEN');
      toStage(store, r, 'opened');
      throwsCode(() => store.setGiftImage(r.c, r.guests[0].token, { type: 'image/png', bytes: Buffer.from('x') }), 'WRONG_STAGE');
    });
  });

  describe('giftImage', () => {
    it('the giver can retrieve their own photo in any stage', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'drawn');
      const bytes = Buffer.from('fake-jpeg');
      store.setGiftImage(r.c, r.guests[0].token, { type: 'image/jpeg', bytes });
      const sent = store.sentGift(r.c, r.guests[0].participantId);
      const retrieved1 = store.giftImage(r.c, r.guests[0].token, sent.id);
      assert.equal(retrieved1.type, 'image/jpeg');
      assert.deepEqual(retrieved1.bytes, bytes);
      toStage(store, r, 'opened');
      const retrieved2 = store.giftImage(r.c, r.guests[0].token, sent.id);
      assert.deepEqual(retrieved2, retrieved1);
      toStage(store, r, 'delivered');
      const retrieved3 = store.giftImage(r.c, r.guests[0].token, sent.id);
      assert.deepEqual(retrieved3, retrieved1);
    });

    it('the host (non-participating) can retrieve a photo once unwrapped', () => {
      const store = make();
      const r = room(store, { participate: false, names: ['Bob', 'Cy', 'Di'] });
      toStage(store, r, 'drawn');
      const bytes = Buffer.from('host-photo');
      store.setGiftImage(r.c, r.guests[0].token, { type: 'image/png', bytes });
      const giftId = store.sentGift(r.c, r.guests[0].participantId).id;
      throwsCode(() => store.giftImage(r.c, r.hostToken, giftId), 'FORBIDDEN');
      toStage(store, r, 'opened');
      throwsCode(() => store.giftImage(r.c, r.hostToken, giftId), 'FORBIDDEN');
      store.unwrapGift(r.c, r.hostToken, giftId);
      const retrieved = store.giftImage(r.c, r.hostToken, giftId);
      assert.equal(retrieved.type, 'image/png');
      assert.deepEqual(retrieved.bytes, bytes);
    });

    it('the host (participating) can retrieve a photo once unwrapped', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'drawn');
      const bytes = Buffer.from('participating-host-photo');
      store.setGiftImage(r.c, r.guests[0].token, { type: 'image/png', bytes });
      const giftId = store.sentGift(r.c, r.guests[0].participantId).id;
      throwsCode(() => store.giftImage(r.c, r.hostToken, giftId), 'FORBIDDEN');
      toStage(store, r, 'opened');
      store.unwrapGift(r.c, r.hostToken, giftId);
      const retrieved = store.giftImage(r.c, r.hostToken, giftId);
      assert.deepEqual(retrieved.bytes, bytes);
    });

    it('the receiver can retrieve their gift photo only after claiming in delivered', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'drawn');
      const bobBytes = Buffer.from('for-cy');
      store.setGiftImage(r.c, r.guests[0].token, { type: 'image/png', bytes: bobBytes });
      const bobGiftId = store.sentGift(r.c, r.guests[0].participantId).id;
      const cyId = store.exportSession(r.c).participants.find((p) => p.id === r.guests[0].participantId).assignedTo;
      const cyToken = tokenOf(store, r.c, cyId);
      throwsCode(() => store.giftImage(r.c, cyToken, bobGiftId), 'FORBIDDEN');
      toStage(store, r, 'opened');
      throwsCode(() => store.giftImage(r.c, cyToken, bobGiftId), 'FORBIDDEN');
      toStage(store, r, 'delivered');
      throwsCode(() => store.giftImage(r.c, cyToken, bobGiftId), 'FORBIDDEN');
      store.claimGift(r.c, cyToken);
      const retrieved = store.giftImage(r.c, cyToken, bobGiftId);
      assert.deepEqual(retrieved.bytes, bobBytes);
    });

    it('an unrelated participant cannot retrieve a photo', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy', 'Di'] });
      toStage(store, r, 'drawn');
      store.setGiftImage(r.c, r.guests[0].token, { type: 'image/png', bytes: Buffer.from('bob-photo') });
      const bobGiftId = store.sentGift(r.c, r.guests[0].participantId).id;
      const diToken = r.guests[2].token;
      throwsCode(() => store.giftImage(r.c, diToken, bobGiftId), 'FORBIDDEN');
      toStage(store, r, 'delivered');
      throwsCode(() => store.giftImage(r.c, diToken, bobGiftId), 'FORBIDDEN');
    });

    it('NOT_FOUND when the gift has no photo', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'drawn');
      store.writeGift(r.c, r.guests[0].token, 'text only');
      const giftId = store.sentGift(r.c, r.guests[0].participantId).id;
      assert.throws(() => store.giftImage(r.c, r.guests[0].token, giftId), { code: 'NOT_FOUND', message: 'No such photo.' });
    });

    it('UNKNOWN_GIFT takes precedence over NOT_FOUND (session) and permission checks', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'drawn');
      store.setGiftImage(r.c, r.guests[0].token, { type: 'image/png', bytes: Buffer.from('x') });
      throwsCode(() => store.giftImage(r.c, r.guests[0].token, 'bogus-id'), 'UNKNOWN_GIFT');
      throwsCode(() => store.giftImage(r.c, 'garbage-token', 'bogus-id'), 'UNKNOWN_GIFT');
      throwsCode(() => store.giftImage('NOPE-123', r.guests[0].token, 'bogus-id'), 'NOT_FOUND');
    });
  });

  describe('gifts with photos in openPresents and board', () => {
    it('a photo-only gift counts toward "All in" for openPresents', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'drawn');
      store.setGiftImage(r.c, r.guests[0].token, { type: 'image/png', bytes: Buffer.from('bob-photo') });
      store.writeGift(r.c, r.guests[1].token, 'cy text');
      store.setGiftImage(r.c, r.hostToken, { type: 'image/jpeg', bytes: Buffer.from('host-photo') });
      assert.equal(store.hostView(r.c).expected, 0);
      store.openPresents(r.c, r.hostToken);
      assert.equal(store.hostView(r.c).state, 'opened');
    });

    it('board shows photo ids once gifts are unwrapped', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'drawn');
      store.setGiftImage(r.c, r.guests[0].token, { type: 'image/png', bytes: Buffer.from('bob') });
      store.writeGift(r.c, r.guests[1].token, 'cy text');
      store.writeGift(r.c, r.hostToken, 'host text');
      toStage(store, r, 'opened');
      const board1 = store.board(r.c);
      for (const box of board1) {
        assert.equal(box.opened, false);
        assert.equal(box.text, null);
        assert.equal(box.image, null);
      }
      store.unwrapGift(r.c, r.hostToken, board1[0].id);
      const board2 = store.board(r.c);
      assert.equal(board2[0].opened, true);
      if (board2[0].text) {
        assert.equal(board2[0].image, null);
      } else {
        assert.ok(board2[0].image);
      }
    });
  });

  describe('photos in claimGift and ownGift', () => {
    it('claimGift returns { text: null } for a photo-only gift', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'drawn');
      store.setGiftImage(r.c, r.guests[0].token, { type: 'image/png', bytes: Buffer.from('photo') });
      const cyId = store.exportSession(r.c).participants.find((p) => p.id === r.guests[0].participantId).assignedTo;
      const cyToken = tokenOf(store, r.c, cyId);
      toStage(store, r, 'opened');
      store.unwrapGift(r.c, r.hostToken, store.board(r.c)[0].id);
      toStage(store, r, 'delivered');
      const claimed = store.claimGift(r.c, cyToken);
      assert.equal(claimed.text, null);
    });

    it('ownGift shows the photo id after claiming', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'drawn');
      store.setGiftImage(r.c, r.guests[0].token, { type: 'image/png', bytes: Buffer.from('photo') });
      const cyId = store.exportSession(r.c).participants.find((p) => p.id === r.guests[0].participantId).assignedTo;
      const cyToken = tokenOf(store, r.c, cyId);
      toStage(store, r, 'delivered');
      const before = store.ownGift(r.c, cyId);
      assert.deepEqual(before, { claimed: false, id: null, text: null, image: null });
      store.claimGift(r.c, cyToken);
      const after = store.ownGift(r.c, cyId);
      assert.equal(after.claimed, true);
      assert.ok(after.id);
      assert.equal(after.text, null);
      assert.ok(after.image);
    });
  });

  describe('photos in exportSession and restoreSessions', () => {
    it('a photo round-trips through export and restore', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'drawn');
      const bytes = Buffer.from('round-trip-photo');
      store.setGiftImage(r.c, r.guests[0].token, { type: 'image/png', bytes });
      const exported = store.exportSession(r.c);
      const gift = exported.gifts.find((g) => g.giverId === r.guests[0].participantId);
      assert.ok(gift.image);
      assert.equal(gift.image.type, 'image/png');
      assert.deepEqual(gift.image.bytes, bytes);
      const fresh = make();
      fresh.restoreSessions([exported]);
      const restored = fresh.exportSession(r.c);
      const restoredGift = restored.gifts.find((g) => g.giverId === r.guests[0].participantId);
      assert.deepEqual(restoredGift.image, gift.image);
      const retrievedBytes = fresh.giftImage(r.c, r.guests[0].token, restoredGift.id);
      assert.deepEqual(retrievedBytes.bytes, bytes);
    });
  });

  describe('openPresents', () => {
    it('moves to opened, sets boardOrder and emits opened', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      store.draw(r.c, r.hostToken, DEADLINE);
      for (const g of r.guests) store.writeGift(r.c, g.token, `gift from ${g.name}`);
      store.writeGift(r.c, r.hostToken, 'gift from host');
      events.length = 0;
      store.openPresents(r.c, r.hostToken);
      assert.deepEqual(events, [{ type: 'opened', code: r.c }]);
      const exported = store.exportSession(r.c);
      assert.equal(exported.state, 'opened');
      assert.equal(exported.boardOrder.length, 3);
      assert.deepEqual([...exported.boardOrder].sort(), exported.gifts.map((g) => g.giverId).sort());
    });

    it('the boardOrder is shuffled, not the insertion order', () => {
      let reordered = 0;
      for (let seed = 1; seed <= 20; seed++) {
        const store = make({ randomInt: seededRandomInt(seed) });
        const r = room(store, { names: ['Bob', 'Cy', 'Di', 'Ed', 'Fi'] });
        store.draw(r.c, r.hostToken, DEADLINE);
        for (const g of r.guests) store.writeGift(r.c, g.token, `gift from ${g.name}`);
        store.writeGift(r.c, r.hostToken, 'gift from host');
        store.openPresents(r.c, r.hostToken);
        const { gifts, boardOrder } = store.exportSession(r.c);
        if (boardOrder.join() !== gifts.map((g) => g.giverId).join()) reordered++;
      }
      assert.ok(reordered > 0);
    });

    it('errors: NOT_FOUND, FORBIDDEN, WRONG_STAGE, GIFTS_MISSING', () => {
      const store = make();
      throwsCode(() => store.openPresents('NOPE-123', 'x'), 'NOT_FOUND');
      const r = room(store, { names: ['Bob', 'Cy'] });
      throwsCode(() => store.openPresents(r.c, r.hostToken), 'WRONG_STAGE');
      store.draw(r.c, r.hostToken, DEADLINE);
      throwsCode(() => store.openPresents(r.c, r.guests[0].token), 'FORBIDDEN');
      throwsCode(() => store.openPresents(r.c, r.hostToken), 'GIFTS_MISSING');
      store.writeGift(r.c, r.guests[0].token, 'gift');
      throwsCode(() => store.openPresents(r.c, r.hostToken), 'GIFTS_MISSING');
      store.writeGift(r.c, r.guests[1].token, 'gift');
      store.writeGift(r.c, r.hostToken, 'gift');
      store.openPresents(r.c, r.hostToken);
      throwsCode(() => store.openPresents(r.c, r.hostToken), 'WRONG_STAGE');
    });
  });

  describe('unwrapGift', () => {
    it('marks a gift opened and emits gift_unwrapped', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'opened');
      const giftId = store.exportSession(r.c).gifts[0].id;
      events.length = 0;
      store.unwrapGift(r.c, r.hostToken, giftId);
      assert.deepEqual(events, [{ type: 'gift_unwrapped', code: r.c }]);
      const exported = store.exportSession(r.c);
      assert.equal(exported.gifts.find((g) => g.id === giftId).opened, true);
    });

    it('unwrapping an already-opened gift is idempotent', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'opened');
      const giftId = store.exportSession(r.c).gifts[0].id;
      store.unwrapGift(r.c, r.hostToken, giftId);
      events.length = 0;
      store.unwrapGift(r.c, r.hostToken, giftId);
      assert.deepEqual(events, []);
      const exported = store.exportSession(r.c);
      assert.equal(exported.gifts.find((g) => g.id === giftId).opened, true);
    });

    it('errors: NOT_FOUND, FORBIDDEN, WRONG_STAGE, UNKNOWN_GIFT', () => {
      const store = make();
      throwsCode(() => store.unwrapGift('NOPE-123', 'x', 'id1'), 'NOT_FOUND');
      const r = room(store, { names: ['Bob', 'Cy'] });
      throwsCode(() => store.unwrapGift(r.c, r.hostToken, 'id1'), 'WRONG_STAGE');
      toStage(store, r, 'drawn');
      throwsCode(() => store.unwrapGift(r.c, r.hostToken, 'id1'), 'WRONG_STAGE');
      toStage(store, r, 'opened');
      throwsCode(() => store.unwrapGift(r.c, r.guests[0].token, 'id1'), 'FORBIDDEN');
      throwsCode(() => store.unwrapGift(r.c, r.hostToken, 'nope'), 'UNKNOWN_GIFT');
      toStage(store, r, 'delivered');
      const giftId = store.exportSession(r.c).gifts[0].id;
      throwsCode(() => store.unwrapGift(r.c, r.hostToken, giftId), 'WRONG_STAGE');
    });
  });

  describe('deliver', () => {
    it('moves to delivered and emits delivered', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'opened');
      const exported = store.exportSession(r.c);
      for (const gift of exported.gifts) store.unwrapGift(r.c, r.hostToken, gift.id);
      events.length = 0;
      store.deliver(r.c, r.hostToken);
      assert.deepEqual(events, [{ type: 'delivered', code: r.c }]);
      assert.equal(store.hostView(r.c).state, 'delivered');
    });

    it('errors: NOT_FOUND, FORBIDDEN, WRONG_STAGE, NOT_ALL_OPENED', () => {
      const store = make();
      throwsCode(() => store.deliver('NOPE-123', 'x'), 'NOT_FOUND');
      const r = room(store, { names: ['Bob', 'Cy'] });
      throwsCode(() => store.deliver(r.c, r.hostToken), 'WRONG_STAGE');
      toStage(store, r, 'drawn');
      throwsCode(() => store.deliver(r.c, r.hostToken), 'WRONG_STAGE');
      toStage(store, r, 'opened');
      throwsCode(() => store.deliver(r.c, r.guests[0].token), 'FORBIDDEN');
      throwsCode(() => store.deliver(r.c, r.hostToken), 'NOT_ALL_OPENED');
      const gifts = store.exportSession(r.c).gifts;
      store.unwrapGift(r.c, r.hostToken, gifts[0].id);
      throwsCode(() => store.deliver(r.c, r.hostToken), 'NOT_ALL_OPENED');
      store.unwrapGift(r.c, r.hostToken, gifts[1].id);
      store.unwrapGift(r.c, r.hostToken, gifts[2].id);
      store.deliver(r.c, r.hostToken);
      throwsCode(() => store.deliver(r.c, r.hostToken), 'WRONG_STAGE');
    });
  });

  describe('claimGift', () => {
    it('a participant claims their gift and returns { text }, first claim emits gift_claimed', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'delivered');
      events.length = 0;
      const claimed1 = store.claimGift(r.c, r.guests[0].token);
      assert.deepEqual(events, [{ type: 'gift_claimed', code: r.c, participantId: r.guests[0].participantId }]);
      assert.ok(typeof claimed1.text === 'string');
      const claimed2 = store.claimGift(r.c, r.guests[0].token);
      assert.deepEqual(events, [{ type: 'gift_claimed', code: r.c, participantId: r.guests[0].participantId }]);
      assert.equal(claimed2.text, claimed1.text);
    });

    it('errors: NOT_FOUND, FORBIDDEN, NOT_DELIVERED', () => {
      const store = make();
      throwsCode(() => store.claimGift('NOPE-123', 'x'), 'NOT_FOUND');
      const r = room(store, { names: ['Bob', 'Cy'] });
      throwsCode(() => store.claimGift(r.c, r.guests[0].token), 'NOT_DELIVERED');
      toStage(store, r, 'drawn');
      throwsCode(() => store.claimGift(r.c, r.guests[0].token), 'NOT_DELIVERED');
      toStage(store, r, 'opened');
      throwsCode(() => store.claimGift(r.c, r.guests[0].token), 'NOT_DELIVERED');
      toStage(store, r, 'delivered');
      throwsCode(() => store.claimGift(r.c, 'garbage'), 'FORBIDDEN');
    });
  });

  describe('ownGift', () => {
    it('null until delivered, then {claimed, id, text, image if claimed}', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      assert.equal(store.ownGift(r.c, r.guests[0].participantId), null);
      toStage(store, r, 'drawn');
      assert.equal(store.ownGift(r.c, r.guests[0].participantId), null);
      toStage(store, r, 'opened');
      assert.equal(store.ownGift(r.c, r.guests[0].participantId), null);
      toStage(store, r, 'delivered');
      const before = store.ownGift(r.c, r.guests[0].participantId);
      assert.deepEqual(before, { claimed: false, id: null, text: null, image: null });
      store.claimGift(r.c, r.guests[0].token);
      const after = store.ownGift(r.c, r.guests[0].participantId);
      assert.equal(after.claimed, true);
      assert.ok(after.id);
      assert.ok(typeof after.text === 'string');
      assert.equal(after.image, null);
    });

    it('NOT_FOUND for unknown sessions', () => {
      const store = make();
      throwsCode(() => store.ownGift('NOPE-123', 'pid1'), 'NOT_FOUND');
    });
  });

  describe('board', () => {
    it('empty while waiting and delivered', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      assert.deepEqual(store.board(r.c), []);
      toStage(store, r, 'delivered');
      assert.deepEqual(store.board(r.c), []);
    });

    it('during drawn: gifts sorted by id, text and image hidden', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      store.draw(r.c, r.hostToken, DEADLINE);
      store.writeGift(r.c, r.guests[0].token, 'gift A');
      store.writeGift(r.c, r.guests[1].token, 'gift B');
      store.writeGift(r.c, r.hostToken, 'gift C');
      const board = store.board(r.c);
      assert.equal(board.length, 3);
      for (const box of board) {
        assert.ok(box.id);
        assert.equal(box.opened, false);
        assert.equal(box.text, null);
        assert.equal(box.image, null);
      }
      const ids = board.map((b) => b.id);
      assert.deepEqual(ids, [...ids].sort());
    });

    it('during opened: gifts in boardOrder, text and image shown when opened', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'opened');
      const exported = store.exportSession(r.c);
      const board1 = store.board(r.c);
      assert.equal(board1.length, 3);
      assert.deepEqual(board1.map((b) => b.id), exported.boardOrder.map((giverId) => exported.gifts.find((g) => g.giverId === giverId).id));
      for (const box of board1) {
        assert.equal(box.opened, false);
        assert.equal(box.text, null);
        assert.equal(box.image, null);
      }
      store.unwrapGift(r.c, r.hostToken, board1[0].id);
      const board2 = store.board(r.c);
      assert.equal(board2[0].opened, true);
      assert.ok(typeof board2[0].text === 'string');
      assert.equal(board2[0].image, null);
      assert.equal(board2[1].opened, false);
      assert.equal(board2[1].text, null);
      assert.equal(board2[1].image, null);
    });

    it('NOT_FOUND for unknown sessions', () => {
      const store = make();
      throwsCode(() => store.board('NOPE-123'), 'NOT_FOUND');
    });
  });

  describe('hostView', () => {
    it('state, expected, participants with claimed flags', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      const view1 = store.hostView(r.c);
      assert.equal(view1.state, 'waiting');
      assert.equal(view1.expected, 3);
      assert.equal(view1.participants.length, 3);
      store.draw(r.c, r.hostToken, DEADLINE);
      const view2 = store.hostView(r.c);
      assert.equal(view2.state, 'drawn');
      assert.equal(view2.expected, 3);
      store.writeGift(r.c, r.guests[0].token, 'gift');
      const view3 = store.hostView(r.c);
      assert.equal(view3.expected, 2);
      toStage(store, r, 'delivered');
      const view4 = store.hostView(r.c);
      assert.equal(view4.state, 'delivered');
      assert.equal(view4.participants.every((p) => p.claimed === false), true);
      store.claimGift(r.c, r.guests[0].token);
      const view5 = store.hostView(r.c);
      const bob = view5.participants.find((p) => p.id === r.guests[0].participantId);
      assert.equal(bob.claimed, true);
    });

    it('never carries tokens, keys or assignments, and returns copies', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      store.draw(r.c, r.hostToken, DEADLINE);
      const view = store.hostView(r.c);
      const json = JSON.stringify(view);
      for (const key of ['token', 'nameKey', 'assignedTo']) assert.ok(!json.includes(key), key);
      for (const p of view.participants) {
        assert.deepEqual(Object.keys(p).sort(), ['claimed', 'funFact', 'id', 'isHost', 'name']);
      }
      view.participants[0].name = 'x';
      const again = store.hostView(r.c);
      assert.notEqual(again.participants[0].name, 'x');
      throwsCode(() => store.hostView('NOPE-123'), 'NOT_FOUND');
    });
  });

  describe('eventOf', () => {
    it('returns a copy of event settings', () => {
      const store = make();
      const event = { name: 'Office party', game: null, theme: 'celebration', banner: 'party' };
      const out = store.createSession(hostInput({ event }));
      const event1 = store.eventOf(out.code);
      assert.deepEqual(event1, event);
      event1.name = 'changed';
      const event2 = store.eventOf(out.code);
      assert.equal(event2.name, 'Office party');
    });

    it('NOT_FOUND for unknown sessions', () => {
      const store = make();
      throwsCode(() => store.eventOf('NOPE-123'), 'NOT_FOUND');
    });
  });

  describe('participantName', () => {
    it('returns name for valid participant, null otherwise', () => {
      const store = make();
      const r = room(store, { names: ['Bob'] });
      assert.equal(store.participantName(r.c, r.hostPid), 'Host');
      assert.equal(store.participantName(r.c, r.guests[0].participantId), 'Bob');
      assert.equal(store.participantName(r.c, 'nobody'), null);
      assert.equal(store.participantName('NOPE-123', r.hostPid), null);
    });
  });

  describe('close', () => {
    it('removes the session and emits closed(host)', () => {
      const store = make();
      const r = room(store, { names: ['Bob'] });
      events.length = 0;
      store.close(r.c, r.hostToken);
      assert.equal(store.size(), 0);
      assert.deepEqual(events, [{ type: 'closed', code: r.c, reason: 'host' }]);
      throwsCode(() => store.hostView(r.c), 'NOT_FOUND');
      throwsCode(() => store.close(r.c, r.hostToken), 'NOT_FOUND');
    });

    it('requires the host token', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      throwsCode(() => store.close('NOPE-123', r.hostToken), 'NOT_FOUND');
      throwsCode(() => store.close(r.c, r.guests[0].token), 'FORBIDDEN');
      assert.equal(store.size(), 1);
    });
  });

  describe('end', () => {
    it('removes the session and emits closed with reason host', () => {
      const store = make();
      const r = room(store, { names: ['Bob'] });
      events.length = 0;
      store.end(r.c);
      assert.equal(store.size(), 0);
      assert.deepEqual(events, [{ type: 'closed', code: r.c, reason: 'host' }]);
      throwsCode(() => store.hostView(r.c), 'NOT_FOUND');
    });

    it('throws NOT_FOUND for unknown code', () => {
      const store = make();
      throwsCode(() => store.end('NOPE-123'), 'NOT_FOUND');
    });

    it('throws NOT_FOUND when called twice', () => {
      const store = make();
      const r = room(store, { names: ['Bob'] });
      store.end(r.c);
      throwsCode(() => store.end(r.c), 'NOT_FOUND');
    });
  });

  describe('remove', () => {
    it('removes the session and emits closed with reason deleted', () => {
      const store = make();
      const r = room(store, { names: ['Bob'] });
      events.length = 0;
      store.remove(r.c);
      assert.equal(store.size(), 0);
      assert.deepEqual(events, [{ type: 'closed', code: r.c, reason: 'deleted' }]);
      throwsCode(() => store.hostView(r.c), 'NOT_FOUND');
    });

    it('throws NOT_FOUND for unknown code', () => {
      const store = make();
      throwsCode(() => store.remove('NOPE-123'), 'NOT_FOUND');
    });

    it('throws NOT_FOUND when called twice', () => {
      const store = make();
      const r = room(store, { names: ['Bob'] });
      store.remove(r.c);
      throwsCode(() => store.remove(r.c), 'NOT_FOUND');
    });
  });

  describe('setEvent', () => {
    it('replaces the event and emits event_changed', () => {
      const store = make();
      const r = room(store, { names: ['Bob'] });
      events.length = 0;
      const newEvent = { name: 'New Party', game: 'Secret Valentine', theme: 'classic', banner: 'tree.png' };
      store.setEvent(r.c, newEvent);
      assert.deepEqual(events, [{ type: 'event_changed', code: r.c }]);
      const retrieved = store.eventOf(r.c);
      assert.deepEqual(retrieved, newEvent);
    });

    it('copies the event so mutations do not affect the store', () => {
      const store = make();
      const r = room(store, { names: ['Bob'] });
      const event = { name: 'Office party', game: 'Secret Santa', theme: 'frost', banner: 'snow.png' };
      store.setEvent(r.c, event);
      event.name = 'changed';
      event.game = 'changed';
      assert.equal(store.eventOf(r.c).name, 'Office party');
      assert.equal(store.eventOf(r.c).game, 'Secret Santa');
    });

    it('persists across exportSession and restoreSessions', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      const event = { name: 'Team Event', game: 'Gift Exchange', theme: 'celebration', banner: 'party.png' };
      store.setEvent(r.c, event);
      const snap = store.exportSession(r.c);
      assert.deepEqual(snap.event, event);
      const fresh = make();
      fresh.restoreSessions([snap]);
      assert.deepEqual(fresh.eventOf(r.c), event);
    });

    it('throws NOT_FOUND for unknown code', () => {
      const store = make();
      throwsCode(() => store.setEvent('NOPE-123', { name: null, game: null, theme: null, banner: null }), 'NOT_FOUND');
    });
  });

  describe('hostAccess', () => {
    it('returns hostToken and participant name when host participates', () => {
      const store = make();
      const r = room(store, { participate: true, names: ['Bob'] });
      const access = store.hostAccess(r.c);
      assert.equal(access.hostToken, r.hostToken);
      assert.equal(access.name, 'Host');
    });

    it('returns hostToken and null name when host opts out', () => {
      const store = make();
      const r = room(store, { participate: false, names: ['Bob', 'Cy', 'Di'] });
      const access = store.hostAccess(r.c);
      assert.equal(access.hostToken, r.hostToken);
      assert.equal(access.name, null);
    });

    it('throws NOT_FOUND for unknown code', () => {
      const store = make();
      throwsCode(() => store.hostAccess('NOPE-123'), 'NOT_FOUND');
    });
  });

  describe('summaries', () => {
    it('returns counts only, never names or tokens', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      const s1 = store.summaries();
      assert.equal(s1.length, 1);
      assert.equal(s1[0].code, r.c);
      assert.equal(s1[0].state, 'waiting');
      assert.equal(s1[0].participants, 3);
      assert.equal(s1[0].gifts, 0);
      assert.equal(s1[0].opened, 0);
      assert.equal(s1[0].claimed, 0);
      assert.equal(s1[0].deadline, null);
      assert.ok(s1[0].event);
      const json = JSON.stringify(s1);
      assert.ok(!json.includes('Host'));
      assert.ok(!json.includes('Bob'));
      assert.ok(!json.includes('Cy'));
      assert.ok(!json.includes('tok'));
    });

    it('counts at each stage: waiting, drawn with some gifts, opened with some unwrapped, delivered with some claimed', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      let s = store.summaries()[0];
      assert.equal(s.state, 'waiting');
      assert.equal(s.participants, 3);
      assert.equal(s.gifts, 0);
      assert.equal(s.opened, 0);
      assert.equal(s.claimed, 0);
      toStage(store, r, 'drawn');
      store.writeGift(r.c, r.guests[0].token, 'gift 1');
      s = store.summaries()[0];
      assert.equal(s.state, 'drawn');
      assert.equal(s.gifts, 1);
      assert.equal(s.opened, 0);
      store.writeGift(r.c, r.guests[1].token, 'gift 2');
      store.writeGift(r.c, r.hostToken, 'gift 3');
      toStage(store, r, 'opened');
      s = store.summaries()[0];
      assert.equal(s.state, 'opened');
      assert.equal(s.gifts, 3);
      assert.equal(s.opened, 0);
      const gifts = store.exportSession(r.c).gifts;
      store.unwrapGift(r.c, r.hostToken, gifts[0].id);
      s = store.summaries()[0];
      assert.equal(s.opened, 1);
      store.unwrapGift(r.c, r.hostToken, gifts[1].id);
      store.unwrapGift(r.c, r.hostToken, gifts[2].id);
      toStage(store, r, 'delivered');
      s = store.summaries()[0];
      assert.equal(s.state, 'delivered');
      assert.equal(s.opened, 3);
      assert.equal(s.claimed, 0);
      store.claimGift(r.c, r.guests[0].token);
      s = store.summaries()[0];
      assert.equal(s.claimed, 1);
    });

    it('returns copies of event objects', () => {
      const store = make();
      const r = room(store, { names: ['Bob'] });
      const s = store.summaries()[0];
      s.event.name = 'mutated';
      const again = store.summaries()[0];
      assert.notEqual(again.event.name, 'mutated');
    });

    it('returns empty array when no sessions', () => {
      const store = make();
      assert.deepEqual(store.summaries(), []);
    });
  });

  describe('publicView', () => {
    it('returns event copy and joinable true while waiting', () => {
      const store = make();
      const event = { name: 'Party', game: 'Secret Valentine', theme: 'classic', banner: 'tree.png' };
      const { code } = store.createSession(hostInput({ participate: false, event }));
      const view = store.publicView(code);
      assert.deepEqual(view.event, event);
      assert.equal(view.joinable, true);
    });

    it('joinable false after draw', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'drawn');
      const view = store.publicView(r.c);
      assert.equal(view.joinable, false);
    });

    it('joinable false in opened', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'opened');
      const view = store.publicView(r.c);
      assert.equal(view.joinable, false);
    });

    it('joinable false in delivered', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'delivered');
      const view = store.publicView(r.c);
      assert.equal(view.joinable, false);
    });

    it('returns a copy of event', () => {
      const store = make();
      const r = room(store, { names: ['Bob'] });
      const view = store.publicView(r.c);
      view.event.name = 'mutated';
      const again = store.publicView(r.c);
      assert.notEqual(again.event.name, 'mutated');
    });

    it('throws NOT_FOUND for unknown code', () => {
      const store = make();
      throwsCode(() => store.publicView('NOPE-123'), 'NOT_FOUND');
    });
  });

  describe('deadline', () => {
    it('the draw sets it; stageOf shows it to everyone with the state', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      assert.deepEqual(store.stageOf(r.c), { state: 'waiting', deadline: null });
      toStage(store, r, 'drawn');
      assert.deepEqual(store.stageOf(r.c), { state: 'drawn', deadline: DEADLINE });
      toStage(store, r, 'delivered');
      assert.deepEqual(store.stageOf(r.c), { state: 'delivered', deadline: DEADLINE });
      throwsCode(() => store.stageOf('NOPE-123'), 'NOT_FOUND');
    });

    it('setDeadline moves it while gifts are written, and emits deadline_changed', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'drawn');
      events.length = 0;
      store.setDeadline(r.c, r.hostToken, DEADLINE + 1);
      assert.equal(store.stageOf(r.c).deadline, DEADLINE + 1);
      assert.deepEqual(events, [{ type: 'deadline_changed', code: r.c }]);
    });

    it('setDeadline errors: NOT_FOUND, FORBIDDEN, WRONG_STAGE before the draw and after opening', () => {
      const store = make();
      throwsCode(() => store.setDeadline('NOPE-123', 'x', DEADLINE), 'NOT_FOUND');
      const r = room(store, { names: ['Bob', 'Cy'] });
      throwsCode(() => store.setDeadline(r.c, r.hostToken, DEADLINE), 'WRONG_STAGE');
      toStage(store, r, 'drawn');
      throwsCode(() => store.setDeadline(r.c, r.guests[0].token, DEADLINE), 'FORBIDDEN');
      toStage(store, r, 'opened');
      throwsCode(() => store.setDeadline(r.c, r.hostToken, DEADLINE), 'WRONG_STAGE');
      assert.equal(store.stageOf(r.c).deadline, DEADLINE);
    });

    it('a gift written after the deadline is still accepted', () => {
      const store = make({ now: () => DEADLINE + 86_400_000 });
      const r = room(store, { names: ['Bob', 'Cy'] });
      store.draw(r.c, r.hostToken, DEADLINE);
      store.writeGift(r.c, r.guests[0].token, 'fashionably late');
      const sent = store.sentGift(r.c, r.guests[0].participantId);
      assert.equal(sent.text, 'fashionably late');
      assert.equal(sent.image, null);
    });

    it('survives export and restore', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      toStage(store, r, 'drawn');
      const snap = store.exportSession(r.c);
      assert.equal(snap.deadline, DEADLINE);
      const fresh = make();
      fresh.restoreSessions([snap]);
      assert.deepEqual(fresh.stageOf(r.c), { state: 'drawn', deadline: DEADLINE });
    });
  });

  describe('sentGift', () => {
    it('null until written, then {id, text, image}, in every later stage', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      const bob = r.guests[0];
      assert.equal(store.sentGift(r.c, bob.participantId), null);
      toStage(store, r, 'drawn');
      assert.equal(store.sentGift(r.c, bob.participantId), null);
      store.writeGift(r.c, bob.token, 'first');
      const afterFirst = store.sentGift(r.c, bob.participantId);
      assert.ok(afterFirst.id);
      assert.equal(afterFirst.text, 'first');
      assert.equal(afterFirst.image, null);
      const id1 = afterFirst.id;
      store.writeGift(r.c, bob.token, 'second');
      const afterSecond = store.sentGift(r.c, bob.participantId);
      assert.equal(afterSecond.id, id1);
      assert.equal(afterSecond.text, 'second');
      assert.equal(afterSecond.image, null);
      toStage(store, r, 'delivered');
      const final = store.sentGift(r.c, bob.participantId);
      assert.equal(final.text, 'second');
      assert.equal(final.image, null);
      assert.equal(store.sentGift(r.c, 'nobody'), null);
      throwsCode(() => store.sentGift('NOPE-123', bob.participantId), 'NOT_FOUND');
    });
  });

  describe('exportSession and restoreSessions', () => {
    it('exportSession returns the full state as copies, or null', () => {
      const store = make();
      assert.equal(store.exportSession('NOPE-123'), null);
      const event = { name: 'Office party', game: null, theme: 'celebration', banner: 'party' };
      const created = store.createSession(hostInput({ event }));
      store.join(created.code, person('Bob', 'fact Bob'));
      store.join(created.code, person('Cy', 'fact Cy'));
      store.draw(created.code, created.hostToken, DEADLINE);
      for (const p of store.hostView(created.code).participants) {
        const token = tokenOf(store, created.code, p.id);
        store.writeGift(created.code, token, `gift from ${p.name}`);
      }
      store.openPresents(created.code, created.hostToken);
      const snap = store.exportSession(created.code);
      assert.equal(snap.code, created.code);
      assert.equal(snap.hostToken, created.hostToken);
      assert.equal(snap.state, 'opened');
      assert.deepEqual(snap.event, event);
      assert.equal(snap.participants.length, 3);
      assert.ok(snap.participants.every((p) => typeof p.token === 'string' && p.assignedTo && p.nameKey));
      assert.equal(snap.gifts.length, 3);
      assert.equal(snap.boardOrder.length, 3);
      snap.boardOrder.reverse();
      snap.participants[0].name = 'x';
      snap.gifts[0].giverId = 'x';
      const again = store.exportSession(created.code);
      assert.notDeepEqual(again.boardOrder, snap.boardOrder);
      assert.notEqual(again.participants[0].name, 'x');
      assert.notEqual(again.gifts[0].giverId, 'x');
    });

    it('restoreSessions rehydrates every stage', () => {
      for (const stage of ['waiting', 'drawn', 'opened', 'delivered']) {
        const store = make();
        const r = room(store, { names: ['Bob', 'Cy'] });
        toStage(store, r, stage);
        const snap = store.exportSession(r.c);

        const fresh = make();
        const restored = fresh.restoreSessions([snap]);
        assert.deepEqual(restored, [r.c]);
        assert.deepEqual(fresh.exportSession(r.c), snap, stage);
        assert.deepEqual(fresh.authenticate(r.c, r.hostToken), { role: 'host', participantId: r.hostPid });
      }
    });

    it('restored sessions keep working', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      store.draw(r.c, r.hostToken, DEADLINE);
      store.writeGift(r.c, r.guests[0].token, 'gift A');
      const fresh = make();
      fresh.restoreSessions([store.exportSession(r.c)]);
      store.writeGift(r.c, r.guests[1].token, 'gift B');
      store.writeGift(r.c, r.hostToken, 'gift C');
      fresh.writeGift(r.c, r.guests[1].token, 'gift B');
      fresh.writeGift(r.c, r.hostToken, 'gift C');
      fresh.openPresents(r.c, r.hostToken);
      const gifts = fresh.exportSession(r.c).gifts;
      for (const g of gifts) fresh.unwrapGift(r.c, r.hostToken, g.id);
      fresh.deliver(r.c, r.hostToken);
      assert.equal(fresh.hostView(r.c).state, 'delivered');
      assert.deepEqual(fresh.matchFor(r.c, r.hostPid), store.matchFor(r.c, r.hostPid));
    });

    it('restoreSessions adds game: null for sessions without a game field', () => {
      const store = make();
      const r = room(store, { names: ['Bob', 'Cy'] });
      const snap = store.exportSession(r.c);
      delete snap.event.game;
      const fresh = make();
      fresh.restoreSessions([snap]);
      const restored = fresh.eventOf(r.c);
      assert.equal(restored.game, null);
      assert.ok('game' in restored);
    });
  });

  describe('lifecycle plumbing', () => {
    it('dispose clears sessions', () => {
      const store = make();
      room(store);
      room(store, { participate: false });
      events.length = 0;
      store.dispose();
      assert.equal(store.size(), 0);
      assert.deepEqual(events, []);
    });

    it('a throwing listener does not stop others and does not break the store', () => {
      const store = make();
      const seen = [];
      store.on(() => { throw new Error('boom'); });
      store.on((e) => seen.push(e.type));
      const r = room(store);
      store.join(r.c, person('Bob'));
      assert.deepEqual(seen, ['created', 'participants_changed']);
      assert.equal(listenerErrors.length, 2);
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
      store.join(r.c, person('Bob'));
      assert.deepEqual(seen, []);
    });

    it('uses the real defaults when not injected', () => {
      const store = createStore({ onListenerError() {} });
      const out = store.createSession(hostInput({ participate: false }));
      assert.match(out.code, /^[A-Z]{3,10}-\d{3}$/);
      assert.equal(store.size(), 1);
      store.dispose();
      assert.equal(store.size(), 0);
    });
  });
});
