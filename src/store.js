// Session state machine — see plan-impl.md §6
import crypto from 'node:crypto';
import { fail } from './errors.js';
import { assign, shuffle } from './draw.js';
import { createCodeGen, newToken, newId, tokenEquals } from './codes.js';

const CODE_ATTEMPTS = 10;
// setTimeout delays above 2^31-1 ms (~24.8 days) overflow and fire immediately,
// so long events are expired through a chain of shorter timers.
export const MAX_TIMER_MS = 2 ** 31 - 1;

export const STAGES = Object.freeze(['waiting', 'submitting', 'presenting', 'concluded']);
export const DELIVERY_KINDS = Object.freeze(['organiser', 'invite', 'draw', 'gift']);
export const DELIVERY_STATUSES = Object.freeze(['pending', 'sent', 'failed']);

export function createStore({
  maxSessions = 20,
  maxParticipants = 50,
  randomInt = crypto.randomInt,
  genCode = createCodeGen(randomInt),
  genToken = newToken,
  genId = newId,
  timers = { setTimeout, clearTimeout },
  now = Date.now,
  onListenerError = (err) => console.error('store listener error:', err),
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

  function addParticipant(s, { name, nameKey, email, emailKey, funFact }, { isHost, token, invite }) {
    const id = genId();
    s.participants.set(id, {
      id, token, name, nameKey, email, emailKey, funFact, isHost,
      assignedTo: null, opened: false, delivery: { invite, draw: null, gift: null },
    });
    return id;
  }

  function arm(s) {
    const delay = Math.min(Math.max(s.event.endsAt - now(), 0), MAX_TIMER_MS);
    s.timer = timers.setTimeout(() => {
      s.timer = null;
      if (now() >= s.event.endsAt) finish(s, 'ttl');
      else arm(s);
    }, delay);
    s.timer?.unref?.();
  }

  function conclude(s) {
    s.state = 'concluded';
    for (const p of s.participants.values()) p.delivery.gift = 'pending';
    emit({ type: 'concluded', code: s.code });
  }

  // An event that closes after the draw but before the host concluded it still
  // reveals the gifts: closing counts as concluding.
  function finish(s, reason) {
    if (sessions.get(s.code) !== s) return;
    timers.clearTimeout(s.timer);
    if (s.state === 'submitting' || s.state === 'presenting') conclude(s);
    sessions.delete(s.code);
    emit({ type: 'closed', code: s.code, reason });
  }

  function createSession({ participate, name, nameKey, email, emailKey, funFact, event }) {
    if (sessions.size >= maxSessions) fail('SESSION_LIMIT');
    let code = null;
    for (let i = 0; i < CODE_ATTEMPTS; i++) {
      const candidate = genCode();
      if (!sessions.has(candidate)) { code = candidate; break; }
    }
    if (code === null) fail('SESSION_LIMIT');

    const hostToken = genToken();
    const s = {
      code, hostToken, hostParticipantId: null, createdAt: now(), state: 'waiting',
      event: { ...event }, host: { name, email, delivery: 'pending' },
      participants: new Map(), gifts: new Map(), giftOrder: null, timer: null,
    };
    // A participating host's participant token is the hostToken; their link is the organiser link.
    if (participate) {
      s.hostParticipantId = addParticipant(s, { name, nameKey, email, emailKey, funFact },
        { isHost: true, token: hostToken, invite: null });
    }
    arm(s);
    sessions.set(code, s);
    emit({ type: 'created', code });
    return { code, hostToken, participantId: s.hostParticipantId };
  }

  function invite(code, token, parsed) {
    const s = getSession(code);
    requireHost(s, token);
    if (s.state !== 'waiting') fail('ALREADY_DRAWN');
    if (s.participants.size >= maxParticipants) fail('SESSION_FULL');
    const others = [...s.participants.values()];
    if (others.some((p) => p.nameKey === parsed.nameKey)) fail('NAME_TAKEN');
    if (others.some((p) => p.emailKey === parsed.emailKey)) fail('EMAIL_TAKEN');
    const participantId = addParticipant(s, parsed, { isHost: false, token: genToken(), invite: 'pending' });
    emit({ type: 'invited', code, participantId });
    emit({ type: 'participants_changed', code });
    return { participantId };
  }

  function resendInvite(code, token, id) {
    const s = getSession(code);
    requireHost(s, token);
    const p = s.participants.get(id);
    if (!p) fail('UNKNOWN_PARTICIPANT');
    if (p.isHost) fail('INVALID_INPUT', 'The host uses the organiser link.');
    p.delivery.invite = 'pending';
    emit({ type: 'invited', code, participantId: id });
    emit({ type: 'participants_changed', code });
  }

  function authenticate(code, token) {
    const s = getSession(code);
    if (tokenEquals(token, s.hostToken)) return { role: 'host', participantId: s.hostParticipantId };
    for (const p of s.participants.values()) {
      if (tokenEquals(token, p.token)) return { role: 'participant', participantId: p.id };
    }
    return null;
  }

  function setFunFact(code, token, funFact) {
    const s = getSession(code);
    const participantId = authenticate(code, token)?.participantId;
    if (!participantId) fail('NOT_PARTICIPANT');
    if (s.state !== 'waiting') fail('FUN_FACT_LOCKED');
    const p = s.participants.get(participantId);
    if (p.funFact === funFact) return;
    p.funFact = funFact;
    emit({ type: 'participants_changed', code });
  }

  function markOpened(code, participantId) {
    const p = getSession(code).participants.get(participantId);
    if (!p || p.opened) return;
    p.opened = true;
    emit({ type: 'participants_changed', code });
  }

  // Delivery status is reported by the notifier; a participant removed while a
  // message was in flight is simply ignored.
  function markDelivery(code, { kind, participantId = null, status }) {
    if (!DELIVERY_KINDS.includes(kind) || !DELIVERY_STATUSES.includes(status)) {
      throw new RangeError(`unknown delivery update: ${kind} / ${status}`);
    }
    const s = getSession(code);
    if (kind === 'organiser') {
      if (s.host.delivery === status) return;
      s.host.delivery = status;
    } else {
      const p = s.participants.get(participantId);
      if (!p || p.delivery[kind] === status) return;
      p.delivery[kind] = status;
    }
    emit({ type: 'participants_changed', code });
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

  function draw(code, token) {
    const s = getSession(code);
    requireHost(s, token);
    if (s.state !== 'waiting') fail('ALREADY_DRAWN');
    if (s.participants.size < 3) fail('TOO_FEW');
    // RACE SAFETY: no await or callback may sit between the 'waiting' check above
    // and this assignment. Node runs one handler at a time, so a second draw
    // request is serialized behind this one and rejected with ALREADY_DRAWN.
    s.state = 'submitting';
    const pairs = assign([...s.participants.keys()], randomInt);
    for (const [giver, receiver] of pairs) {
      const p = s.participants.get(giver);
      p.assignedTo = receiver;
      p.delivery.draw = 'pending';
      const giftId = genId();
      s.gifts.set(giftId, { id: giftId, giverId: giver });
    }
    emit({ type: 'drawn', code });
  }

  // The presentation order is fixed once, here, so a refresh during the call
  // shows the same order and join order can't hint at who made what.
  function closeSubmissions(code, token) {
    const s = getSession(code);
    requireHost(s, token);
    if (s.state !== 'submitting') fail('WRONG_STAGE');
    s.state = 'presenting';
    s.giftOrder = shuffle([...s.gifts.keys()], randomInt);
    emit({ type: 'submissions_closed', code });
  }

  function closePresentation(code, token) {
    const s = getSession(code);
    requireHost(s, token);
    if (s.state !== 'presenting') fail('WRONG_STAGE');
    conclude(s);
  }

  function close(code, token) {
    const s = getSession(code);
    requireHost(s, token);
    finish(s, 'host');
  }

  function hostView(code) {
    const s = getSession(code);
    return {
      state: s.state,
      event: { ...s.event },
      organiser: { ...s.host },
      participants: [...s.participants.values()].map(({ id, name, email, funFact, isHost, opened, delivery }) => (
        { id, name, email, funFact, isHost, opened, delivery: { ...delivery } })),
    };
  }

  function resultFor(code, participantId) {
    const s = getSession(code);
    if (s.state === 'waiting') return null;
    const target = s.participants.get(s.participants.get(participantId)?.assignedTo);
    return target ? { assignedName: target.name, assignedFunFact: target.funFact } : null;
  }

  function participantName(code, participantId) {
    return sessions.get(code)?.participants.get(participantId)?.name ?? null;
  }

  function on(listener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  function dispose() {
    for (const s of sessions.values()) timers.clearTimeout(s.timer);
    sessions.clear();
  }

  // Full session state for persistence, including tokens, emails and assignments.
  // Unlike hostView/resultFor, this is never sent over the wire.
  function exportSession(code) {
    const s = sessions.get(code);
    if (!s) return null;
    return {
      code: s.code, hostToken: s.hostToken, hostParticipantId: s.hostParticipantId,
      createdAt: s.createdAt, state: s.state, event: { ...s.event }, host: { ...s.host },
      giftOrder: s.giftOrder && [...s.giftOrder],
      participants: [...s.participants.values()].map((p) => ({ ...p, delivery: { ...p.delivery } })),
      gifts: [...s.gifts.values()].map((g) => ({ ...g })),
    };
  }

  // Rehydrates sessions from persisted snapshots at startup. A session whose end
  // date passed while the process was down is skipped (and reported as expired, so
  // the caller can clean it up from storage) rather than silently extended.
  function restoreSessions(list) {
    const restored = [];
    const expired = [];
    for (const data of list) {
      if (data.event.endsAt <= now()) { expired.push(data.code); continue; }
      const s = {
        code: data.code, hostToken: data.hostToken, hostParticipantId: data.hostParticipantId,
        createdAt: data.createdAt, state: data.state, event: { ...data.event }, host: { ...data.host },
        participants: new Map(data.participants.map((p) => [p.id, { ...p, delivery: { ...p.delivery } }])),
        gifts: new Map(data.gifts.map((g) => [g.id, { ...g }])),
        giftOrder: data.giftOrder && [...data.giftOrder],
        timer: null,
      };
      arm(s);
      sessions.set(data.code, s);
      restored.push(data.code);
    }
    return { restored, expired };
  }

  return {
    createSession, invite, resendInvite, authenticate, setFunFact, markOpened, markDelivery,
    removeParticipant, draw, closeSubmissions, closePresentation, close,
    hostView, resultFor, participantName, on, size: () => sessions.size, dispose,
    exportSession, restoreSessions,
  };
}
