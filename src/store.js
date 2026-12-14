// Session state machine — see plan-impl.md §6
import crypto from 'node:crypto';
import { fail } from './errors.js';
import { assign, shuffle } from './draw.js';
import { createCodeGen, newToken, newId, tokenEquals } from './codes.js';

const CODE_ATTEMPTS = 10;

/**
 * Sessions move waiting -> drawn -> opened -> delivered and have no time limit: only the host ends one.
 * A throwing listener never stops the others; by default its error is rethrown on a microtask so it is not lost.
 */
export function createStore({
  maxSessions = 20,
  maxParticipants = 50,
  randomInt = crypto.randomInt,
  genCode = createCodeGen(randomInt),
  genToken = newToken,
  genId = newId,
  now = Date.now,
  onListenerError = (err) => queueMicrotask(() => { throw err; }),
} = {}) {
  const sessions = new Map(); // code -> Session
  const listeners = new Set();

  function emit(event) {
    for (const listener of [...listeners]) {
      try { listener(event); } catch (err) { onListenerError(err); }
    }
  }

  function getSession(code) {
    const s = sessions.get(code);
    if (!s) fail('NOT_FOUND');
    return s;
  }

  function requireHost(s, token) {
    if (!tokenEquals(token, s.hostToken)) fail('FORBIDDEN');
  }

  function participantByToken(s, token) {
    for (const p of s.participants.values()) {
      if (tokenEquals(token, p.token)) return p;
    }
    return null;
  }

  function addParticipant(s, { name, nameKey, funFact }, isHost, token) {
    const id = genId();
    s.participants.set(id, { id, token, name, nameKey, funFact, isHost, assignedTo: null });
    return id;
  }

  function createSession({ participate, event, name, nameKey, funFact }) {
    if (sessions.size >= maxSessions) fail('SESSION_LIMIT');
    let code = null;
    for (let i = 0; i < CODE_ATTEMPTS; i++) {
      const candidate = genCode();
      if (!sessions.has(candidate)) { code = candidate; break; }
    }
    if (code === null) fail('SESSION_LIMIT');

    const hostToken = genToken();
    const s = {
      code, hostToken, hostParticipantId: null, createdAt: now(), event: { ...event },
      state: 'waiting', deadline: null, participants: new Map(), gifts: new Map(), boardOrder: [], claimed: new Set(),
    };
    // A participating host's participant token is the hostToken.
    if (participate) s.hostParticipantId = addParticipant(s, { name, nameKey, funFact }, true, hostToken);
    sessions.set(code, s);
    emit({ type: 'created', code });
    return { code, hostToken, participantId: s.hostParticipantId };
  }

  function join(code, parsed) {
    const s = getSession(code);
    if (s.state !== 'waiting') fail('ALREADY_DRAWN');
    if (s.participants.size >= maxParticipants) fail('SESSION_FULL');
    for (const p of s.participants.values()) {
      if (p.nameKey === parsed.nameKey) fail('NAME_TAKEN');
    }
    const token = genToken();
    const participantId = addParticipant(s, parsed, false, token);
    emit({ type: 'participants_changed', code });
    return { participantId, token };
  }

  function authenticate(code, token) {
    const s = getSession(code);
    if (tokenEquals(token, s.hostToken)) return { role: 'host', participantId: s.hostParticipantId };
    const p = participantByToken(s, token);
    return p ? { role: 'participant', participantId: p.id } : null;
  }

  function removeParticipant(code, token, id) {
    const s = getSession(code);
    requireHost(s, token);
    if (s.state !== 'waiting') fail('ALREADY_DRAWN');
    if (!s.participants.has(id)) fail('UNKNOWN_PARTICIPANT');
    if (id === s.hostParticipantId) fail('CANNOT_REMOVE_HOST');
    s.participants.delete(id);
    emit({ type: 'removed', code, participantId: id });
    emit({ type: 'participants_changed', code });
  }

  // deadline: epoch ms, already validated; gifts are still accepted after it, it only tells people when
  function draw(code, token, deadline) {
    const s = getSession(code);
    requireHost(s, token);
    if (s.state !== 'waiting') fail('ALREADY_DRAWN');
    if (s.participants.size < 3) fail('TOO_FEW');
    // RACE SAFETY: no await or callback may sit between the 'waiting' check above
    // and this assignment. Node runs one handler at a time, so a second draw
    // request is serialized behind this one and rejected with ALREADY_DRAWN.
    s.state = 'drawn';
    s.deadline = deadline;
    const pairs = assign([...s.participants.keys()], randomInt);
    for (const [giver, receiver] of pairs) s.participants.get(giver).assignedTo = receiver;
    emit({ type: 'drawn', code });
  }

  // A gift is text, a photo or both, keyed by its giver so a rewrite replaces it; the gift id survives so
  // its board box does not jump. A change that would leave neither text nor photo is refused.
  function updateGift(code, token, change) {
    const s = getSession(code);
    const me = participantByToken(s, token);
    if (!me) fail('FORBIDDEN');
    if (s.state !== 'drawn') fail('WRONG_STAGE');
    const before = s.gifts.get(me.id);
    const next = { text: before?.text ?? null, image: before?.image ?? null, ...change };
    if (next.text === null && next.image === null) fail('GIFT_EMPTY');
    s.gifts.set(me.id, { id: before?.id ?? genId(), ...next, opened: false });
    emit({ type: 'gift_written', code, participantId: me.id, image: 'image' in change });
  }

  // text: validated, or null to keep only the photo
  const writeGift = (code, token, text) => updateGift(code, token, { text });

  // image: { type, bytes } already checked and stripped, or null to remove the photo; each photo gets its own id
  const setGiftImage = (code, token, image) =>
    updateGift(code, token, { image: image && { id: genId(), type: image.type, bytes: image.bytes } });

  function openPresents(code, token) {
    const s = getSession(code);
    requireHost(s, token);
    if (s.state !== 'drawn') fail('WRONG_STAGE');
    if (s.gifts.size !== s.participants.size) fail('GIFTS_MISSING');
    s.boardOrder = shuffle([...s.gifts.keys()], randomInt);
    s.state = 'opened';
    emit({ type: 'opened', code });
  }

  function unwrapGift(code, token, giftId) {
    const s = getSession(code);
    requireHost(s, token);
    if (s.state !== 'opened') fail('WRONG_STAGE');
    const gift = [...s.gifts.values()].find((g) => g.id === giftId);
    if (!gift) fail('UNKNOWN_GIFT');
    if (gift.opened) return;
    gift.opened = true;
    emit({ type: 'gift_unwrapped', code });
  }

  function deliver(code, token) {
    const s = getSession(code);
    requireHost(s, token);
    if (s.state !== 'opened') fail('WRONG_STAGE');
    if (![...s.gifts.values()].every((g) => g.opened)) fail('NOT_ALL_OPENED');
    s.state = 'delivered';
    emit({ type: 'delivered', code });
  }

  // reopening is allowed and silent: only the first claim changes what the host sees
  function claimGift(code, token) {
    const s = getSession(code);
    const me = participantByToken(s, token);
    if (!me) fail('FORBIDDEN');
    if (s.state !== 'delivered') fail('NOT_DELIVERED');
    const gift = giftFor(s, me.id);
    if (!s.claimed.has(me.id)) {
      s.claimed.add(me.id);
      emit({ type: 'gift_claimed', code, participantId: me.id });
    }
    return { text: gift?.text ?? null };
  }

  function giftFor(s, receiverId) {
    const giver = [...s.participants.values()].find((p) => p.assignedTo === receiverId);
    return giver ? s.gifts.get(giver.id) ?? null : null;
  }

  // a photo goes to whoever may see its gift: the giver always, the host once unwrapped, the receiver once opened
  function giftImage(code, token, giftId) {
    const s = getSession(code);
    const entry = [...s.gifts].find(([, g]) => g.id === giftId);
    if (!entry) fail('UNKNOWN_GIFT');
    const [giverId, gift] = entry;
    const me = participantByToken(s, token);
    const receiverId = s.participants.get(giverId)?.assignedTo;
    const allowed = me?.id === giverId
      || (tokenEquals(token, s.hostToken) && gift.opened)
      || (me !== null && me.id === receiverId && s.state === 'delivered' && s.claimed.has(me.id));
    if (!allowed) fail('FORBIDDEN');
    // the page only asks for photos that exist; this answers hand-made requests
    if (!gift.image) fail('NOT_FOUND', 'No such photo.');
    return { type: gift.image.type, bytes: gift.image.bytes };
  }

  function close(code, token) {
    const s = getSession(code);
    requireHost(s, token);
    sessions.delete(code);
    emit({ type: 'closed', code, reason: 'host' });
  }

  // The sessions overview: its routes are reachable from the hosting addresses only, so these take no token.

  // ending from the overview is ending by the host: the session is archived and stays readable
  function end(code) {
    getSession(code);
    sessions.delete(code);
    emit({ type: 'closed', code, reason: 'host' });
  }

  // gone for good: nothing is archived, so nothing of it can be looked up later
  function remove(code) {
    getSession(code);
    sessions.delete(code);
    emit({ type: 'closed', code, reason: 'deleted' });
  }

  // event: validated title, game name, theme and banner, replacing the old ones
  function setEvent(code, event) {
    getSession(code).event = { ...event };
    emit({ type: 'event_changed', code });
  }

  function hostAccess(code) {
    const s = getSession(code);
    return { hostToken: s.hostToken, name: s.participants.get(s.hostParticipantId)?.name ?? null };
  }

  // counts only, never names or gifts
  function summaries() {
    return [...sessions.values()].map((s) => ({
      code: s.code, state: s.state, createdAt: s.createdAt, deadline: s.deadline, event: { ...s.event },
      participants: s.participants.size,
      gifts: s.gifts.size,
      opened: [...s.gifts.values()].filter((g) => g.opened).length,
      claimed: s.claimed.size,
    }));
  }

  // what anyone holding the code may know before joining: the look, and whether joining is still open
  function publicView(code) {
    const s = getSession(code);
    return { event: { ...s.event }, joinable: s.state === 'waiting' };
  }

  function matchFor(code, participantId) {
    const s = getSession(code);
    if (s.state === 'waiting') return null;
    const receiver = s.participants.get(s.participants.get(participantId)?.assignedTo);
    return receiver ? { assignedName: receiver.name, assignedFunFact: receiver.funFact } : null;
  }

  // the text stays server-side until the receiver opens the gift themselves
  function ownGift(code, participantId) {
    const s = getSession(code);
    if (s.state !== 'delivered') return null;
    const claimed = s.claimed.has(participantId);
    const gift = claimed ? giftFor(s, participantId) : null;
    return { claimed, id: gift?.id ?? null, text: gift?.text ?? null, image: gift?.image?.id ?? null };
  }

  // the giver keeps seeing their own gift in every later stage; null until they write or add a photo
  function sentGift(code, participantId) {
    const g = getSession(code).gifts.get(participantId);
    return g ? { id: g.id, text: g.text, image: g.image?.id ?? null } : null;
  }

  function setDeadline(code, token, deadline) {
    const s = getSession(code);
    requireHost(s, token);
    if (s.state !== 'drawn') fail('WRONG_STAGE');
    s.deadline = deadline;
    emit({ type: 'deadline_changed', code });
  }

  // what every member may know about where the session is; gifts and counts stay with the host
  function stageOf(code) {
    const s = getSession(code);
    return { state: s.state, deadline: s.deadline };
  }

  function eventOf(code) {
    return { ...getSession(code).event };
  }

  function hostView(code) {
    const s = getSession(code);
    return {
      state: s.state,
      expected: s.participants.size - s.gifts.size,
      // no fun facts: a fun fact is for the giver who drew that person, never for the host's screen
      participants: [...s.participants.values()].map(({ id, name, isHost }) => (
        { id, name, isHost, claimed: s.claimed.has(id) })),
    };
  }

  // gift ids are random and unrelated to participant ids; while drawn, sorting by them hides who submitted when
  function board(code) {
    const s = getSession(code);
    if (s.state === 'waiting' || s.state === 'delivered') return [];
    const givers = s.state === 'drawn'
      ? [...s.gifts.keys()].sort((a, b) => (s.gifts.get(a).id < s.gifts.get(b).id ? -1 : 1))
      : s.boardOrder;
    return givers.map((giverId) => {
      const g = s.gifts.get(giverId);
      return { id: g.id, opened: g.opened, text: g.opened ? g.text : null, image: g.opened ? g.image?.id ?? null : null };
    });
  }

  function participantName(code, participantId) {
    return sessions.get(code)?.participants.get(participantId)?.name ?? null;
  }

  function on(listener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  function dispose() {
    sessions.clear();
  }

  // full state including tokens, gift texts and assignments: for persistence only, never sent over the wire
  function exportSession(code) {
    const s = sessions.get(code);
    if (!s) return null;
    return {
      code: s.code, hostToken: s.hostToken, hostParticipantId: s.hostParticipantId,
      createdAt: s.createdAt, state: s.state, deadline: s.deadline, event: { ...s.event },
      participants: [...s.participants.values()].map((p) => ({ ...p })),
      gifts: [...s.gifts].map(([giverId, g]) => ({
        giverId, id: g.id, text: g.text, image: g.image && { ...g.image }, opened: g.opened,
      })),
      boardOrder: [...s.boardOrder],
      claimed: [...s.claimed],
    };
  }

  function restoreSessions(list) {
    for (const data of list) {
      const participants = new Map(data.participants.map((p) => [p.id, { ...p }]));
      const gifts = new Map(data.gifts.map((g) => [g.giverId, {
        id: g.id, text: g.text, image: g.image ? { ...g.image } : null, opened: g.opened,
      }]));
      sessions.set(data.code, {
        code: data.code, hostToken: data.hostToken, hostParticipantId: data.hostParticipantId,
        createdAt: data.createdAt, state: data.state, deadline: data.deadline, event: { game: null, ...data.event },
        participants, gifts, boardOrder: [...data.boardOrder], claimed: new Set(data.claimed),
      });
    }
    return list.map((data) => data.code);
  }

  return {
    createSession, join, authenticate, removeParticipant, draw, writeGift, setGiftImage, giftImage, openPresents, unwrapGift,
    deliver, claimGift, close, end, remove, setEvent, hostAccess, summaries, publicView, setDeadline, matchFor, ownGift, sentGift, stageOf, eventOf, hostView, board,
    participantName,
    on, size: () => sessions.size, dispose, exportSession, restoreSessions,
  };
}
