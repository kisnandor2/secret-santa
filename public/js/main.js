// Bootstrap + view router — see plan-impl.md §8.3 / §8.4
import * as api from './api.js';
import * as identity from './identity.js';
import { connect } from './socket.js';
import * as views from './views.js';
import { preparePhoto } from './photo.js';
import { createGiftDialog, prepareDelivery } from './presents.js';

const app = document.getElementById('app');
const toastEl = document.getElementById('toast');
const statusEl = document.getElementById('conn-status');

const MESSAGES = {
  4001: 'Your session link is invalid.',
  4004: 'Session ended or not found.',
  4010: 'Session ended.',
  4011: 'The host removed you from this session.',
};

// the action whose answer is what ends its pending state
const SETTLES = Object.freeze({ drawn: 'start_draw', opened: 'open_presents', delivered: 'deliver' });

const s = {
  screen: 'landing',       // landing | hostCreate | join (only while there is no identity)
  canHost: null,           // from /api/capabilities: null until known, then true/false
  decorations: null,       // from /api/decorations: { themes, banners }, null until known
  joinDraft: { code: '', name: '', fact: '' }, // the join form's fields, kept across renders
  joinEvent: null,         // the look of the session being joined, once looked up by its code
  sessionList: null,       // the sessions overview: { live, ended }, null while loading
  sessionListError: null,
  editing: null,           // code of the live session whose event is being edited in the overview
  id: null,                // { code, token, role, name } once created/joined/resumed
  conn: null,              // socket handle
  welcomed: false,
  role: null,              // from welcome
  code: null,
  name: null,
  participantId: null,
  event: null,             // { name, theme, banner }
  stage: 'waiting',        // waiting | drawn | opened | delivered, from welcome and stage frames
  deadline: null,          // epoch ms, set by the draw
  participants: [],        // host only
  expected: 0,             // host only: gifts still missing
  boxes: [],               // host only: the board
  match: null,             // own match { assignedName, assignedFunFact }
  sentGift: null,          // the gift this person wrote, as the server holds it: { id, text, image }
  ownGift: null,           // after delivery: { claimed, id, text, image }
  draft: null,             // gift text typed but not saved; null when the textarea shows what was saved
  pending: null,           // the message type sent and not answered yet
  matchOpened: false,      // local: the match box was tapped open
  animateMatch: false,     // one render: play the match box opening
  giftArriving: false,     // one render: play the own gift dropping in
  revealedByHost: false,   // local: a participating host chose to show their part
  connected: false,
  ended: null,             // message string when in the ended view
  endedResult: null,       // archived result shown alongside `ended`, if one was found
  endedFrom: null,         // { code, token } the archived result belongs to, for its photos
  previewTheme: null,      // the theme picked on the create form, shown before the session exists
};

// photos fetched with the token, by photo id (or 'archive:received' / 'archive:sent'): promise and, once loaded, URL
const photos = new Map();
const photoUrls = new Map();

function photoPromise(gift) {
  if (!gift?.image) return null;
  if (!photos.has(gift.image)) {
    const archive = gift.image.startsWith('archive:') ? gift.image.slice('archive:'.length) : null;
    const { code, token } = archive ? s.endedFrom : { code: s.code, token: s.id.token };
    const loading = api.fetchPhoto(code, token, archive ? { archive } : { giftId: gift.id });
    photos.set(gift.image, loading);
    loading.then((url) => {
      if (photos.get(gift.image) !== loading || !url) return; // forgotten meanwhile, or not fetched
      photoUrls.set(gift.image, url);
      render();
    });
  }
  return photos.get(gift.image);
}

// for views: the URL once loaded, undefined until then (asking starts the load)
function photoUrl(gift) {
  photoPromise(gift);
  return photoUrls.get(gift.image);
}

function forgetPhotos() {
  for (const url of photoUrls.values()) URL.revokeObjectURL(url);
  photos.clear();
  photoUrls.clear();
}
const seenIds = new Set();
const confirmer = views.createConfirm();
const deadlineAsk = views.createDeadlineDialog();
const giftDialog = createGiftDialog();
document.body.append(confirmer.dialog, deadlineAsk.dialog, giftDialog.dialog);

// ---- toast / status ------------------------------------------------------
let toastTimer = null;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; toastEl.textContent = ''; }, 6000);
}
function setStatus(status) {
  s.connected = status === 'connected';
  statusEl.hidden = status !== 'reconnecting';
  statusEl.textContent = status === 'reconnecting' ? 'Reconnecting…' : '';
}

// ---- state helpers ---------------------------------------------------------
function resetSessionState() {
  if (s.conn) { s.conn.close(); s.conn = null; }
  Object.assign(s, {
    id: null, welcomed: false, role: null, code: null, name: null, participantId: null, event: null,
    stage: 'waiting', deadline: null, participants: [], expected: 0, boxes: [],
    match: null, sentGift: null, ownGift: null, draft: null, pending: null,
    matchOpened: false, animateMatch: false, giftArriving: false, revealedByHost: false,
    connected: false, endedResult: null, endedFrom: null,
  });
  seenIds.clear();
  forgetPhotos();
  giftDialog.close();
  setStatus('connected');
  statusEl.hidden = true;
}

function startConnection(ident) {
  resetSessionState();
  s.id = ident;
  s.role = ident.role;
  s.code = ident.code;
  s.name = ident.name ?? null;
  s.screen = 'landing';
  s.conn = connect({
    code: ident.code,
    token: ident.token,
    onMessage,
    onTerminal,
    onStatus: (st) => { setStatus(st); render(); },
  });
  render();
}

function endWith(message, { toLanding = false } = {}) {
  identity.clear();
  resetSessionState();
  try { history.replaceState(null, '', '/'); } catch { /* ignore */ }
  if (toLanding) {
    s.ended = null;
    s.screen = 'landing';
    toast(message);
  } else if (!s.ended) {
    s.ended = message;
  }
  render();
}

function onTerminal(code) {
  const msg = MESSAGES[code] || 'Disconnected from the session.';
  if (s.ended) { render(); return; } // a more specific message arrived first
  // 4004 is also what a same-tab reload gets once the session has closed and its
  // live rows are gone: check the archive before giving up, like session_closed does
  if (code === 4004 && s.id) {
    const ident = s.id;
    api.getArchivedResult(ident.code, ident.token).then((result) => {
      if (!result) { endWith(msg, { toLanding: true }); return; }
      resetSessionState();
      try { history.replaceState(null, '', '/'); } catch { /* ignore */ }
      s.ended = msg;
      s.endedResult = result;
      s.endedFrom = { code: ident.code, token: ident.token };
      render();
    });
    return;
  }
  endWith(msg, { toLanding: code === 4001 || code === 4004 });
}

const deadlinePassed = () => s.deadline !== null && Date.now() > s.deadline;

function settle(type) {
  if (s.pending === type) s.pending = null;
}

// ---- §8.2 server messages (any order) -------------------------------------
function onMessage(msg) {
  switch (msg.type) {
    case 'welcome':
      s.welcomed = true;
      s.role = msg.role;
      s.code = msg.code || s.code;
      s.participantId = msg.participantId ?? null;
      s.name = msg.name ?? s.name;
      s.event = msg.event ?? null;
      s.stage = msg.state;
      s.pending = null; // a message sent on a previous socket may never have arrived
      break;
    case 'stage': {
      const delivering = s.stage === 'opened' && msg.state === 'delivered';
      s.stage = msg.state;
      s.deadline = msg.deadline ?? null;
      settle(SETTLES[msg.state]);
      settle('set_deadline');
      if (delivering) { deliver(); return; }
      break;
    }
    case 'participants_update':
      s.participants = Array.isArray(msg.participants) ? msg.participants : [];
      s.expected = msg.expected;
      break;
    case 'board': {
      // a box that was wrapped on the last board and is open now was just unwrapped by the host
      const before = new Map(s.boxes.map((b) => [b.id, b.opened]));
      const unwrapped = msg.boxes.find((b) => b.opened && before.get(b.id) === false);
      s.boxes = msg.boxes;
      s.expected = msg.expected;
      if (unwrapped) giftDialog.show(unwrapped.text ?? '', { unwrap: true, heading: 'Unwrapped!', photo: photoPromise(unwrapped) });
      break;
    }
    case 'match':
      s.match = { assignedName: msg.assignedName, assignedFunFact: msg.assignedFunFact };
      break;
    case 'sent_gift':
      if (s.pending === 'write_gift') {
        s.pending = null;
        s.draft = null;
        toast(deadlinePassed() ? 'Saved. Fashionably late, but saved.' : 'Gift saved.');
      } else if (s.pending === 'photo') {
        s.pending = null;
        toast(msg.image ? 'Photo saved.' : 'Photo removed.');
      }
      s.sentGift = { id: msg.id, text: msg.text, image: msg.image };
      break;
    case 'own_gift': {
      const justOpened = s.ownGift?.claimed === false && msg.claimed;
      s.ownGift = { claimed: msg.claimed, id: msg.id, text: msg.text, image: msg.image };
      settle('claim_gift');
      if (justOpened) giftDialog.show(msg.text ?? '', { unwrap: true, photo: photoPromise(s.ownGift) });
      break;
    }
    case 'removed':
      endWith(MESSAGES[4011]);
      return;
    case 'event':
      s.event = msg.event;
      break;
    case 'session_closed': {
      if (s.ended) return; // a more specific message arrived first
      const code = s.code;
      const token = s.id?.token;
      // a deleted session left nothing behind; an organizer who didn't take part has nothing in the archive either
      const tookPart = s.participantId !== null && msg.reason !== 'deleted';
      const wasOpened = s.matchOpened; // don't re-close a box the person already tapped open
      // set synchronously: the 4010 close that follows is a no-op once s.ended is set (see onTerminal)
      s.ended = msg.reason === 'deleted' ? 'The host deleted this session.' : 'The host ended the session.';
      resetSessionState();
      s.matchOpened = wasOpened;
      try { history.replaceState(null, '', '/'); } catch { /* ignore */ }
      render();
      (tookPart ? api.getArchivedResult(code, token) : Promise.resolve(null)).then((result) => {
        if (result) { s.endedResult = result; s.endedFrom = { code, token }; }
        else identity.clear(); // nothing to look up later; forget this identity
        render();
      });
      return;
    }
    case 'error':
      if (s.pending === msg.re) s.pending = null;
      toast(msg.message || 'Something went wrong.');
      break;
    default:
      return; // unknown types are ignored
  }
  render();
}

// the board is still on the host's screen at this point: copy it before the delivered view replaces it
function deliver() {
  const flight = prepareDelivery([...app.querySelectorAll('.board .present')]);
  s.giftArriving = s.participantId !== null;
  render();
  flight?.play(app.querySelector('.cards') ?? app.querySelector('.own-gift'));
}

// ---- actions ---------------------------------------------------------------
function send(msg, { pending = null } = {}) {
  if (!s.conn?.send(msg)) {
    toast('Not connected. Try again in a moment.');
    return false;
  }
  if (pending) s.pending = pending;
  return true;
}

function afterAuth({ code, token, role, name }) {
  s.previewTheme = null; // from here on, the session's own theme applies
  const ident = { code, token, role, name };
  identity.save(ident);
  try { history.replaceState(null, '', '/?s=' + encodeURIComponent(code)); } catch { /* ignore */ }
  startConnection(ident);
}

async function onCreate(body) {
  const r = await api.createSession(body);
  afterAuth({ code: r.code, token: r.hostToken, role: 'host', name: body.participate === false ? null : String(body.name).trim() });
}
async function onJoin(code, body) {
  const r = await api.joinSession(code, body);
  afterAuth({ code: r.code, token: r.token, role: 'participant', name: String(body.name).trim() });
}

const shareLink = () => location.origin + '/?s=' + s.code;

// Pre-Clipboard-API copy, used on plain-http LAN addresses (not a secure context).
// The textarea must be focused and editable, and selected with setSelectionRange:
// otherwise iOS/Android select nothing, copy nothing, and still report success.
function legacyCopy(text) {
  const prevFocus = document.activeElement;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.className = 'offscreen';
  ta.setAttribute('aria-hidden', 'true');
  document.body.append(ta);
  let ok = false;
  try {
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, text.length);
    ok = document.execCommand('copy');
  } catch { /* ok stays false */ }
  ta.remove();
  prevFocus?.focus?.({ preventScroll: true });
  return ok;
}

async function copyLink() {
  const link = shareLink();
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(link);
      toast('Link copied.');
      return;
    } catch { /* fall through */ }
  }
  if (legacyCopy(link)) { toast('Link copied.'); return; }
  toast('Couldn\'t copy automatically. Select the link above and copy it.');
}

async function onDraw() {
  const n = s.participants.length;
  const deadline = await deadlineAsk.ask({
    title: `Draw for ${n} people?`,
    body: 'No one else can join after this. Everyone then writes a gift for their match.',
    label: 'Draw',
    initial: views.defaultDeadline(Date.now()),
  });
  if (deadline === null || s.stage !== 'waiting' || s.pending) return;
  if (s.participants.length !== n) {
    toast('The participant list changed. Check it and press Draw again.');
    return;
  }
  if (send({ type: 'start_draw', deadline }, { pending: 'start_draw' })) render();
}

async function onChangeDeadline() {
  const deadline = await deadlineAsk.ask({
    title: 'Change the deadline?',
    body: 'Everyone sees the new date right away.',
    label: 'Change deadline',
    initial: s.deadline !== null && s.deadline > Date.now() ? s.deadline : views.defaultDeadline(Date.now()),
  });
  if (deadline === null || s.stage !== 'drawn') return;
  if (send({ type: 'set_deadline', deadline }, { pending: 'set_deadline' })) render();
}

async function onOpenPresents() {
  const ok = await confirmer.ask('Open the presents?', 'Nobody can change their gift after this.', 'Open presents');
  if (ok && s.stage === 'drawn' && send({ type: 'open_presents' }, { pending: 'open_presents' })) render();
}

async function onDeliver() {
  const ok = await confirmer.ask('Deliver the presents?', 'Everyone gets their own gift to open.', 'Deliver');
  if (ok && s.stage === 'opened' && send({ type: 'deliver' }, { pending: 'deliver' })) render();
}

async function onEnd() {
  const ok = await confirmer.ask('End this session?', 'Everyone is disconnected. Matches and gifts stay readable for everyone who took part.', 'End session');
  if (ok) send({ type: 'close_session' });
}

const onRemove = (id) => send({ type: 'remove_participant', id });
const onUnwrap = (id) => send({ type: 'unwrap_gift', id });
const onRead = (gift) => giftDialog.show(gift.text ?? '', { photo: photoPromise(gift) });

// shrink and re-encode first, then upload; the server's sent_gift answer settles it
async function onPhoto(file) {
  if (s.pending) return;
  s.pending = 'photo';
  render();
  try {
    await api.uploadGiftImage(s.code, s.id.token, await preparePhoto(file));
  } catch (e) {
    settle('photo');
    toast(e.message);
    render();
  }
}

async function onRemovePhoto() {
  if (s.pending) return;
  s.pending = 'photo';
  render();
  try {
    await api.removeGiftImage(s.code, s.id.token);
  } catch (e) {
    settle('photo');
    toast(e.message);
    render();
  }
}

function onSave(text) {
  s.draft = text;
  if (send({ type: 'write_gift', text }, { pending: 'write_gift' })) render();
}

function onClaim() {
  if (send({ type: 'claim_gift' }, { pending: 'claim_gift' })) render();
}

// the join form's fields live in state, so the session's look can arrive and redraw it without losing them
const onJoinDraft = (change) => { Object.assign(s.joinDraft, change); };

// only something shaped like a session code is looked up; anything else could never be found
const CODE_SHAPE = /^[A-Z]{3,10}-\d{3}$/i;

function lookUpJoin(code) {
  if (!CODE_SHAPE.test(code)) return;
  api.getPublicSession(code).then((found) => {
    if (s.joinDraft.code.trim().toUpperCase() !== code.trim().toUpperCase()) return; // typed another code meanwhile
    s.joinEvent = found?.event ?? null;
    if (!s.id && !s.ended && s.screen === 'join') render();
  });
}

function loadSessions() {
  s.sessionListError = null;
  render();
  return api.listSessions().then((list) => { s.sessionList = list; }, (e) => { s.sessionListError = e.message; }).then(render);
}

async function sessionAction(run) {
  try {
    await run();
  } catch (e) {
    toast(e.message);
  }
  await loadSessions();
}

const titleOf = (session) => session.event.name ?? views.gameOf(session.event);

const sessionActions = {
  async open(session) {
    try {
      const { code, hostToken, name } = await api.hostAccess(session.code);
      afterAuth({ code, token: hostToken, role: 'host', name });
    } catch (e) {
      toast(e.message);
      await loadSessions();
    }
  },
  edit(session) { s.editing = session.code; render(); },
  cancelEdit() { s.editing = null; render(); },
  // errors go back to the form, which shows them next to the fields
  async saveEdit(session, body) {
    await api.setSessionEvent(session.code, body);
    s.editing = null;
    await loadSessions();
  },
  async end(session) {
    const ok = await confirmer.ask(`End ${titleOf(session)}?`, 'Everyone is disconnected. Matches and gifts stay readable for everyone who took part.', 'End session');
    if (ok) await sessionAction(() => api.endSession(session.code));
  },
  async deleteLive(session) {
    const ok = await confirmer.ask(`Delete ${titleOf(session)} for good?`,
      'Everyone is disconnected, and nothing of it can be looked up afterwards: names, gifts and photos are gone.', 'Delete for good');
    if (ok) await sessionAction(() => api.deleteSession(session.code));
  },
  async deleteEnded(session) {
    const ok = await confirmer.ask(`Delete ${titleOf(session)} for good?`,
      'Nobody can look up their match or gifts from it afterwards: names, gifts and photos are gone.', 'Delete for good');
    if (ok) await sessionAction(() => api.deleteEndedSession(session.archiveId));
  },
};

// the page's look: the session's own theme, or on the create form the one being tried out
// the event on screen: the live session's, an archived one's, or the one about to be joined
function shownEvent() {
  if (s.event) return s.event;
  if (s.ended) return s.endedResult?.event ?? null;
  return !s.id && s.screen === 'join' ? s.joinEvent : null;
}

function applyTheme() {
  const event = shownEvent();
  const theme = event?.theme ?? (!s.id && s.screen === 'hostCreate' ? s.previewTheme : null);
  if (theme) document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
  document.title = event?.name ?? views.gameOf(event);
}

// no render: re-colouring the page must not rebuild the form and lose what was typed
function onThemePreview(theme) {
  s.previewTheme = theme;
  applyTheme();
}

function backToStart() {
  s.previewTheme = null;
  s.ended = null;
  s.endedResult = null;
  s.endedFrom = null;
  forgetPhotos();
  s.matchOpened = false;
  s.screen = 'landing';
  s.joinDraft = { code: '', name: '', fact: '' };
  s.joinEvent = null;
  s.sessionList = null;
  s.sessionListError = null;
  s.editing = null;
  try { history.replaceState(null, '', '/'); } catch { /* ignore */ }
  render();
}

// ---- render ----------------------------------------------------------------
function myPart() {
  return {
    deadline: s.deadline,
    now: Date.now(),
    match: s.match,
    matchOpened: s.matchOpened,
    animateMatch: s.animateMatch,
    // reopening an already-open box on re-render calls this again: only the first opening renders
    onMatchOpened: () => {
      if (s.matchOpened) return;
      s.matchOpened = true;
      render();
    },
    sentGift: s.sentGift,
    draft: s.draft,
    pending: s.pending,
    onDraft: (text) => { s.draft = text; },
    onSave,
    photoUrl,
    onPhoto,
    onRemovePhoto,
    ownGift: s.ownGift,
    arriving: s.giftArriving,
    onClaim,
  };
}

function currentView() {
  if (s.ended) {
    return s.endedResult
      ? views.renderArchivedResult({
        message: s.ended, result: s.endedResult, boxOpened: s.matchOpened,
        onOpened: () => { s.matchOpened = true; }, onRead, photoUrl, onBack: backToStart,
      })
      : views.renderEnded({ message: s.ended, onBack: backToStart });
  }

  if (s.id) {
    if (!s.welcomed) return views.renderConnecting();
    if (s.role === 'host') {
      const node = views.renderHostRoom({
        code: s.code,
        link: shareLink(),
        event: s.event,
        participants: s.participants,
        state: s.stage,
        deadline: s.deadline,
        expected: s.expected,
        boxes: s.boxes,
        pending: s.pending,
        connected: s.connected,
        participates: s.participantId !== null,
        revealedByHost: s.revealedByHost,
        myPart: myPart(),
        seenIds,
        onCopy: copyLink,
        onDraw,
        onChangeDeadline,
        onOpenPresents,
        onDeliver,
        onEnd,
        onRemove,
        onUnwrap,
        onRead,
        onRevealHost: () => { s.revealedByHost = true; s.matchOpened = true; s.animateMatch = true; render(); },
        onHideHost: () => { s.revealedByHost = false; render(); },
      });
      for (const p of s.participants) seenIds.add(p.id);
      return node;
    }
    if (s.stage === 'waiting') return views.renderWaiting({ name: s.name, code: s.code, event: s.event });
    return views.renderParticipant({ state: s.stage, event: s.event, myPart: myPart(), onRead });
  }

  if (s.screen === 'hostCreate' && s.canHost) {
    return views.renderHostCreate({
      decorations: s.decorations, previewTheme: s.previewTheme, onThemePreview, onCreate, onBack: backToStart,
    });
  }
  if (s.screen === 'join') {
    return views.renderJoin({
      draft: s.joinDraft, event: s.joinEvent, onDraft: onJoinDraft, onCodeChange: lookUpJoin, onJoin, onBack: backToStart,
    });
  }
  if (s.screen === 'sessions' && s.canHost) {
    return views.renderSessions({
      list: s.sessionList, error: s.sessionListError, editing: s.editing, decorations: s.decorations,
      onRefresh: loadSessions, onBack: backToStart, actions: sessionActions,
    });
  }
  return views.renderLanding({
    remembered: identity.loadRemembered(),
    canHost: s.canHost,
    onHost: () => { s.screen = 'hostCreate'; render(); },
    onParticipant: () => { s.screen = 'join'; render(); },
    onSessions: () => { s.screen = 'sessions'; loadSessions(); },
    onContinue: async () => {
      const r = identity.loadRemembered();
      if (!r) { render(); return; }
      // the session may have closed since this identity was last used: check the archive first
      const result = await api.getArchivedResult(r.code, r.token);
      if (result) {
        s.ended = 'The draw is done! Here\'s your match.';
        s.endedResult = result;
        s.endedFrom = { code: r.code, token: r.token };
        render();
        return;
      }
      identity.save(r); // copy into sessionStorage for this tab
      try { history.replaceState(null, '', '/?s=' + encodeURIComponent(r.code)); } catch { /* ignore */ }
      startConnection(r);
    },
    onFresh: () => { identity.clear(); render(); },
  });
}

// the countdown to the deadline only moves if something re-renders; this does, while it matters
let ticker = null;
function syncTicker() {
  const wanted = s.id !== null && s.stage === 'drawn' && s.deadline !== null;
  if (wanted && !ticker) ticker = setInterval(render, 30_000);
  if (!wanted && ticker) { clearInterval(ticker); ticker = null; }
}

// Messages re-render while people type: keep the focused field, its selection and the scroll
// position when the same view comes back, so a gift being written is never interrupted.
function render() {
  const before = app.firstElementChild?.className;
  const active = app.contains(document.activeElement) && document.activeElement.id ? document.activeElement : null;
  const keep = active && {
    id: active.id,
    start: typeof active.selectionStart === 'number' ? active.selectionStart : null,
    end: active.selectionEnd,
  };
  const y = window.scrollY;

  applyTheme();
  app.replaceChildren(currentView());
  s.animateMatch = false;
  s.giftArriving = false;
  syncTicker();

  if (app.firstElementChild?.className !== before) return;
  window.scrollTo(0, y);
  const again = keep && document.getElementById(keep.id);
  if (!again) return;
  again.focus({ preventScroll: true });
  if (keep.start !== null) again.setSelectionRange(keep.start, keep.end);
}

// ---- bootstrap (§8.3) ------------------------------------------------------
(function boot() {
  // asked once; "I am the HOST" waits for both answers, so it never flashes up for someone who may not
  // host, and the create form always has its theme and banner pickers
  Promise.all([api.getCapabilities(), api.getDecorations()]).then(([{ canHost }, decorations]) => {
    s.decorations = decorations;
    s.canHost = canHost;
    // only the landing screen depends on it; re-rendering a form would wipe what was typed
    if (!s.id && !s.ended && s.screen === 'landing') render();
  });

  let urlCode = '';
  try { urlCode = (new URLSearchParams(location.search).get('s') || '').trim().slice(0, 14); } catch { /* ignore */ }

  const sess = identity.loadSession();
  if (sess) { startConnection(sess); return; }

  if (urlCode) {
    s.joinDraft.code = urlCode; // prefilled if they pick Participant
    lookUpJoin(urlCode);
    if (!identity.loadRemembered()) s.screen = 'join';
  }
  render();
})();
