// One render function per view; each returns a DOM node. All text via el()/textContent.
import { el } from './dom.js';
import { createReveal } from './reveal.js';
import { giftBox } from './presents.js';

const GIFT_MAX = 800; // the server's limit, in characters
export const DEFAULT_GAME = 'Secret Gifter';
export const gameOf = (event) => event?.game ?? DEFAULT_GAME;

function field(id, label, control, hint) {
  return el('div', { class: 'field' },
    el('label', { for: id }, label),
    control,
    hint ? el('p', { class: 'hint' }, hint) : null,
  );
}

function errorBox() {
  return el('p', { class: 'form-error', role: 'alert', hidden: '' });
}
function showError(box, msg) {
  box.textContent = msg;
  box.hidden = !msg;
}

/** Runs an async submit handler, disabling the button and showing errors inline. */
function wireSubmit(form, button, errBox, handler) {
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (button.disabled) return;
    showError(errBox, '');
    button.disabled = true;
    try {
      await handler();
    } catch (e) {
      showError(errBox, e && e.message ? e.message : 'Something went wrong.');
      button.disabled = false;
    }
  });
}

const bannerUrl = (name) => `/api/banners/${encodeURIComponent(name)}`;

// the event's own name and banner replace the generic heading once a session is known
function logo(sub, event = null) {
  return el('header', { class: 'brand' },
    event?.banner ? el('img', { class: 'banner', src: bannerUrl(event.banner), alt: '' }) : null,
    el('h1', {}, event?.name ?? gameOf(event)),
    sub ? el('p', { class: 'sub' }, sub) : null,
  );
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const WHEN = new Intl.DateTimeFormat(undefined, {
  weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
});
export const formatWhen = (ms) => WHEN.format(new Date(ms));

const RELATIVE = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
function fromNow(ms, now) {
  const minutes = Math.round((ms - now) / 60_000);
  if (Math.abs(minutes) < 60) return RELATIVE.format(minutes, 'minute');
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 48) return RELATIVE.format(hours, 'hour');
  return RELATIVE.format(Math.round(hours / 24), 'day');
}

// the server takes late gifts too; the page just lets the latecomer know it noticed
function dueLine({ deadline, now, sentGift }) {
  if (deadline === null) return null;
  if (now <= deadline) return `Due ${formatWhen(deadline)} (${fromNow(deadline, now)}).`;
  return sentGift === null
    ? `The deadline was ${formatWhen(deadline)}. The elves are tapping their feet.`
    : 'Your gift is in. The elves will pretend they did not see the date.';
}

// canHost: true shows "I am the HOST"; false or null (not known yet) leaves only joining.
export function renderLanding({ remembered, canHost, onHost, onSessions, onParticipant, onContinue, onFresh }) {
  return el('section', { class: 'view view-landing' },
    logo('Draw names, keep it secret, share the joy.'),
    remembered
      ? el('div', { class: 'banner-card', role: 'group', 'aria-label': 'Resume previous session' },
        el('p', {}, `Continue as ${remembered.name || (remembered.role === 'host' ? 'host' : 'guest')} (${remembered.code})?`),
        el('div', { class: 'row' },
          el('button', { type: 'button', class: 'btn primary', onclick: onContinue }, 'Continue'),
          el('button', { type: 'button', class: 'btn ghost', onclick: onFresh }, 'Start fresh'),
        ))
      : null,
    el('div', { class: 'stack' },
      canHost ? el('button', { type: 'button', class: 'btn primary big', onclick: onHost }, 'I am the HOST') : null,
      el('button', { type: 'button', class: `btn ${canHost ? 'secondary' : 'primary'} big`, onclick: onParticipant }, 'I am a PARTICIPANT'),
      canHost ? el('button', { type: 'button', class: 'btn ghost', onclick: onSessions }, 'All sessions') : null,
    ),
  );
}

const select = (id, options) => el('select', { id }, options.map(([value, label]) => el('option', { value }, label)));

/**
 * decorations: { themes: [{ id, label }], banners: [name] }, or null while unknown (the pickers wait).
 * Picking a theme calls onThemePreview, which re-colours the page around the form without rebuilding it;
 * a small gift box and the chosen banner show the rest of the look before anything is created.
 */
export function renderHostCreate({ decorations, previewTheme, onThemePreview, onCreate, onBack }) {
  const eventName = el('input', { id: 'hc-event', type: 'text', maxlength: '60', autocomplete: 'off', placeholder: 'Office party' });
  const gameName = el('input', { id: 'hc-game', type: 'text', maxlength: '40', autocomplete: 'off', placeholder: DEFAULT_GAME });
  const factHint = el('p', { class: 'hint' }, `Optional. Your ${DEFAULT_GAME} will see it.`);
  gameName.addEventListener('input', () => { factHint.textContent = `Optional. Your ${gameName.value.trim() || DEFAULT_GAME} will see it.`; });
  const theme = select('hc-theme', [['', 'No theme'], ...(decorations?.themes ?? []).map((t) => [t.id, t.label])]);
  theme.value = previewTheme ?? '';
  theme.addEventListener('change', () => onThemePreview(theme.value || null));
  const banner = select('hc-banner', [['', 'No banner'], ...(decorations?.banners ?? []).map((b) => [b, b])]);
  const bannerPreview = el('img', { class: 'banner banner-preview', alt: '', hidden: '' });
  banner.addEventListener('change', () => {
    bannerPreview.hidden = !banner.value;
    if (banner.value) bannerPreview.src = bannerUrl(banner.value);
    else bannerPreview.removeAttribute('src');
  });
  const name = el('input', { id: 'hc-name', type: 'text', maxlength: '40', autocomplete: 'off', required: '' });
  const fact = el('textarea', { id: 'hc-fact', maxlength: '200', rows: '3' });
  const skip = el('input', { id: 'hc-skip', type: 'checkbox' });
  const fields = el('div', { class: 'stack' },
    field('hc-name', 'Your name', name),
    el('div', { class: 'field' }, el('label', { for: 'hc-fact' }, 'A fun fact about you'), fact, factHint),
  );
  skip.addEventListener('change', () => {
    fields.hidden = skip.checked;
    name.required = !skip.checked;
  });
  const err = errorBox();
  const submit = el('button', { type: 'submit', class: 'btn primary big' }, 'Create session');
  const form = el('form', { class: 'stack', novalidate: '' },
    field('hc-event', 'Event name', eventName, 'Optional. Shown at the top for everyone.'),
    field('hc-game', 'What the game is called', gameName, `Optional. ${DEFAULT_GAME} unless you name it, e.g. Secret Valentine.`),
    decorations?.themes.length
      ? el('div', { class: 'theme-row' }, field('hc-theme', 'Theme', theme), giftBox({ label: 'How the gift boxes look with this theme' }))
      : null,
    decorations?.banners.length ? el('div', { class: 'stack' }, field('hc-banner', 'Banner', banner), bannerPreview) : null,
    fields,
    el('label', { class: 'check', for: 'hc-skip' }, skip, el('span', {}, 'I do NOT participate (organizer only)')),
    err, submit,
  );
  wireSubmit(form, submit, err, async () => {
    const event = { eventName: eventName.value, gameName: gameName.value, theme: theme.value, banner: banner.value };
    if (skip.checked) return onCreate({ participate: false, ...event });
    if (!name.value.trim()) throw new Error('Please enter your name.');
    return onCreate({ participate: true, name: name.value, funFact: fact.value, ...event });
  });
  return el('section', { class: 'view view-create' },
    logo('Create a session'),
    form,
    el('button', { type: 'button', class: 'btn link', onclick: onBack }, 'Back'),
  );
}

/**
 * The join form keeps what is typed in `draft` (via onDraft), so it can be drawn again when the session's look
 * arrives. `event` is that look once known: the code from a link, or one typed in, is looked up on change.
 */
export function renderJoin({ draft, event, onDraft, onCodeChange, onJoin, onBack }) {
  const codeIn = el('input', {
    id: 'jn-code', type: 'text', maxlength: '14', autocomplete: 'off', autocapitalize: 'characters',
    spellcheck: 'false', required: '', placeholder: 'FROSTY-427',
  });
  const name = el('input', { id: 'jn-name', type: 'text', maxlength: '40', autocomplete: 'off', required: '' });
  const fact = el('textarea', { id: 'jn-fact', maxlength: '200', rows: '3' });
  codeIn.value = draft.code;
  name.value = draft.name;
  fact.value = draft.fact;
  codeIn.addEventListener('input', () => onDraft({ code: codeIn.value }));
  codeIn.addEventListener('change', () => onCodeChange(codeIn.value.trim()));
  name.addEventListener('input', () => onDraft({ name: name.value }));
  fact.addEventListener('input', () => onDraft({ fact: fact.value }));
  const err = errorBox();
  const submit = el('button', { type: 'submit', class: 'btn primary big' }, 'Join');
  const form = el('form', { class: 'stack', novalidate: '' },
    field('jn-code', 'Session code', codeIn),
    field('jn-name', 'Your name', name),
    field('jn-fact', 'A fun fact about you', fact, `Optional. Your ${gameOf(event)} will see it.`),
    err, submit,
  );
  wireSubmit(form, submit, err, async () => {
    if (!codeIn.value.trim()) throw new Error('Please enter the session code.');
    if (!name.value.trim()) throw new Error('Please enter your name.');
    return onJoin(codeIn.value.trim(), { name: name.value, funFact: fact.value });
  });
  return el('section', { class: 'view view-join' },
    logo('Join a session', event),
    form,
    el('button', { type: 'button', class: 'btn link', onclick: onBack }, 'Back'),
  );
}

export function renderConnecting() {
  return el('section', { class: 'view view-connecting' },
    logo(),
    el('p', { class: 'waiting', role: 'status' }, 'Connecting…'),
  );
}

export function renderWaiting({ name, code, event }) {
  return el('section', { class: 'view view-waiting' },
    logo(null, event),
    el('p', { class: 'waiting pulse', role: 'status' }, 'Waiting for the host to draw…'),
    name ? el('p', { class: 'who' }, 'You joined as ', el('strong', {}, name)) : null,
    code ? el('p', { class: 'hint center' }, `Session ${code}`) : null,
  );
}

/**
 * The shared board: one box per gift, never saying who it is from or for. While gifts are being
 * written it counts what is missing; while presents are opened it counts what is still wrapped.
 * Only the host unwraps (onUnwrap); an opened box can be read again by anyone (onRead).
 */
function renderBoard({ state, expected, boxes, onUnwrap = null, onRead }) {
  const wrapped = boxes.filter((b) => !b.opened).length;
  const counter = state === 'drawn'
    ? (expected === 0 ? 'All in' : `${plural(expected, 'more gift')} expected`)
    : (wrapped === 0 ? 'All opened' : `${wrapped} still wrapped`);
  const items = boxes.map((b) => el('li', { class: 'board-slot' }, b.opened
    ? giftBox({ opened: true, label: 'An opened gift. Activate to read it.', onOpen: () => onRead(b) })
    : giftBox({ label: onUnwrap ? 'A wrapped gift. Activate to unwrap it.' : 'A wrapped gift', onOpen: onUnwrap && (() => onUnwrap(b.id)) })));
  return el('section', { class: 'board-wrap', 'aria-label': 'Presents' },
    el('p', { class: 'counter', role: 'status' }, counter),
    boxes.length
      ? el('ul', { class: 'board' }, items)
      : el('p', { class: 'hint center' }, 'Gifts show up here as they come in. Nothing on them says who they are for.'),
  );
}

/**
 * A person's own part of the event: their match, the gift they write for them, and later the gift
 * someone wrote for them. Shared by participants and a participating host.
 */
// a saved gift as it reads back: its photo (when loaded) above its text
function giftPaper(gift, photoUrl) {
  const url = gift.image ? photoUrl(gift) : null;
  return el('div', { class: 'paper small' },
    url ? el('img', { class: 'gift-photo', src: url, alt: 'The photo in this gift' }) : null,
    gift.text ? el('div', { class: 'paper-text' }, gift.text) : null);
}

// the photo part of the writer: add, replace or remove, one photo per gift
function photoControls({ sentGift, pending, photoUrl, onPhoto, onRemovePhoto }) {
  const busy = pending === 'photo';
  const input = el('input', { id: 'gift-photo', type: 'file', accept: 'image/png,image/jpeg,image/webp', hidden: '' });
  input.addEventListener('change', () => { if (input.files[0]) onPhoto(input.files[0]); });
  const choose = el('button', { type: 'button', class: 'btn secondary', onclick: () => input.click() },
    sentGift?.image ? 'Replace photo' : 'Add a photo');
  choose.disabled = busy;
  const url = sentGift?.image ? photoUrl(sentGift) : null;
  const parts = [input];
  if (sentGift?.image) {
    const remove = el('button', { type: 'button', class: 'btn ghost', onclick: onRemovePhoto }, 'Remove photo');
    // a gift needs text or a photo: the photo can only go once there is saved text to keep
    remove.disabled = busy || !sentGift.text;
    parts.push(url ? el('img', { class: 'thumb', src: url, alt: 'Your photo' }) : el('p', { class: 'hint' }, 'Loading your photo…'),
      el('div', { class: 'row' }, choose, remove));
    if (!sentGift.text) parts.push(el('p', { class: 'hint' }, 'To remove the photo, save some text first.'));
  } else {
    parts.push(choose);
  }
  if (busy) parts.push(el('p', { class: 'hint', role: 'status' }, 'Uploading your photo…'));
  return el('div', { class: 'stack photo-part' }, parts);
}

// the gift you got, in its own card: kept well apart from the giving side
function receivedCard({ gift, game, label, arriving = false, disabled = false, onOpen }) {
  return el('section', { class: `part-card received own-gift${arriving ? ' arrive' : ''}` },
    el('h2', { class: 'part-title' }, gift.claimed === false ? 'A gift is waiting for you' : 'Your gift'),
    el('p', { class: 'part-sub' }, `From your ${game}`),
    giftBox({ big: true, opened: gift.claimed !== false, label, disabled, onOpen }),
    el('p', { class: 'hint' }, gift.claimed === false ? 'Tap it to open it.' : 'Tap it to read it again.'));
}

function renderMyPart({
  state, game, deadline, now, match, matchOpened, animateMatch, onMatchOpened, sentGift, draft, pending, onDraft, onSave,
  photoUrl, onPhoto, onRemovePhoto, ownGift, arriving, onClaim, onRead,
}) {
  if (!match) return el('p', { class: 'hint center', role: 'status' }, 'Waiting for your match…');
  const reveal = createReveal({ ...match, game, onOpen: onMatchOpened });
  if (matchOpened) reveal.open(animateMatch);
  const parts = [reveal.node];

  if (matchOpened && state === 'drawn') {
    const text = el('textarea', { id: 'gift-text', maxlength: String(GIFT_MAX), rows: '8', placeholder: 'A poem, a story, a few kind words…' });
    const savedText = sentGift?.text ?? '';
    text.value = draft ?? savedText;
    const count = el('span', { class: 'hint' }, `${[...text.value].length} / ${GIFT_MAX}`);
    text.addEventListener('input', () => {
      count.textContent = `${[...text.value].length} / ${GIFT_MAX}`;
      onDraft(text.value);
    });
    const unsaved = draft !== null && draft !== savedText;
    const status = sentGift === null
      ? 'Not saved yet.'
      : unsaved ? 'Changes not saved yet.' : 'Saved. You can change it until the presents are opened.';
    const save = el('button', { type: 'submit', class: 'btn primary' }, sentGift === null ? 'Save gift' : 'Save changes');
    save.disabled = pending === 'write_gift';
    const due = dueLine({ deadline, now, sentGift });
    const form = el('form', { class: 'stack writer', novalidate: '' },
      due ? el('p', { class: `due${now > deadline ? ' late' : ''}` }, due) : null,
      field('gift-text', `Your gift for ${match.assignedName}`, text),
      el('div', { class: 'row writer-foot' }, el('p', { class: 'hint', role: 'status' }, status), count),
      save);
    const err = errorBox();
    form.insertBefore(photoControls({ sentGift, pending, photoUrl, onPhoto, onRemovePhoto }), save);
    form.insertBefore(err, save);
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      if (save.disabled) return;
      if (!text.value.trim() && !sentGift?.image) return showError(err, 'Write something or add a photo.');
      showError(err, '');
      onSave(text.value);
    });
    parts.push(form);
  } else if (sentGift !== null) {
    parts.push(el('p', { class: 'part-sub' }, `The gift you gave ${match.assignedName}`), giftPaper(sentGift, photoUrl));
  }

  const cards = [];
  if (state === 'delivered' && ownGift) {
    cards.push(receivedCard({
      gift: ownGift, game, arriving, disabled: pending === 'claim_gift',
      label: ownGift.claimed ? 'Your gift. Activate to read it again.' : 'Your gift. Activate to open it.',
      onOpen: ownGift.claimed ? () => onRead(ownGift) : onClaim,
    }));
  }
  cards.push(el('section', { class: 'part-card given' },
    el('h2', { class: 'part-title' }, state === 'drawn' ? 'Your match' : 'What you gave'), ...parts));
  return el('div', { class: 'stack my-part' }, cards);
}

const STAGE_LINES = Object.freeze({
  drawn: 'The draw is done! Open your box, then write a gift for your match.',
  opened: 'The host is opening the presents. Yours is on its way.',
  delivered: 'Your gift has arrived.',
});

// a participant only ever sees their own match and gifts; the board stays on the host's screen
export function renderParticipant({ state, event, myPart, onRead }) {
  return el('section', { class: 'view view-participant' },
    logo(STAGE_LINES[state], event),
    renderMyPart({ ...myPart, state, game: gameOf(event), onRead }),
  );
}

function card(p, { canRemove, onRemove, isNew, delivered }) {
  return el('li', { class: 'card' + (isNew ? ' enter' : ''), dataset: { id: p.id } },
    el('div', { class: 'card-head' },
      el('span', {
        class: 'dot ' + (p.connected ? 'on' : 'off'),
        role: 'img',
        'aria-label': p.connected ? 'connected' : 'disconnected',
      }),
      el('strong', { class: 'card-name' }, p.name),
      p.isHost ? el('span', { class: 'badge' }, 'host') : null,
      delivered ? el('span', { class: `chip${p.claimed ? ' done' : ''}` }, p.claimed ? 'gift opened' : 'gift waiting') : null,
      canRemove && !p.isHost
        ? el('button', {
          type: 'button', class: 'remove', 'aria-label': `Remove ${p.name}`,
          onclick: () => onRemove(p.id),
        }, '×')
        : null,
    ),
    p.funFact ? el('p', { class: 'card-fact' }, p.funFact) : null,
  );
}

function stageControls({
  state, deadline, count, expected, boxes, participants, pending, connected, onDraw, onChangeDeadline, onOpenPresents, onDeliver,
}) {
  if (state === 'waiting') {
    const draw = el('button', { type: 'button', class: 'btn primary big', onclick: onDraw }, 'Draw!');
    draw.disabled = count < 3 || pending === 'start_draw' || !connected;
    return [count < 3 ? el('p', { class: 'hint center' }, 'At least 3 participants are needed to draw.') : null, draw];
  }
  if (state === 'drawn') {
    const open = el('button', { type: 'button', class: 'btn primary big', onclick: onOpenPresents }, 'Open presents');
    open.disabled = expected > 0 || pending === 'open_presents' || !connected;
    const change = el('button', { type: 'button', class: 'btn ghost', onclick: onChangeDeadline }, 'Change deadline');
    change.disabled = pending === 'set_deadline' || !connected;
    return [
      el('p', { class: 'done' }, 'Draw complete ✓'),
      // sessions drawn before deadlines existed come back without one
      el('div', { class: 'row deadline-row' },
        el('p', { class: 'due' }, deadline === null ? 'No deadline set yet' : `Gifts due ${formatWhen(deadline)}`), change),
      open,
    ];
  }
  if (state === 'opened') {
    const deliver = el('button', { type: 'button', class: 'btn primary big', onclick: onDeliver }, 'Deliver presents');
    deliver.disabled = boxes.some((b) => !b.opened) || pending === 'deliver' || !connected;
    return [deliver];
  }
  const claimed = participants.filter((p) => p.claimed).length;
  return [el('p', { class: 'done', role: 'status' }, `${claimed} of ${plural(participants.length, 'gift')} opened`)];
}

export function renderHostRoom({
  code, link, event, participants, state, deadline, expected, boxes, pending, connected, participates, revealedByHost,
  myPart, seenIds, onCopy, onDraw, onChangeDeadline, onOpenPresents, onDeliver, onEnd, onRemove, onUnwrap, onRead,
  onRevealHost, onHideHost,
}) {
  const count = participants.length;
  const list = el('ul', { class: 'cards', 'aria-live': 'polite', 'aria-label': 'Participants' },
    participants.map((p) => card(p, {
      canRemove: state === 'waiting', onRemove, isNew: !seenIds.has(p.id), delivered: state === 'delivered',
    })));

  let mine = null;
  if (participates && state !== 'waiting') {
    mine = revealedByHost
      ? el('section', { class: 'stack host-part' },
        el('h2', { class: 'part-title' }, 'Your part'),
        renderMyPart({ ...myPart, state, game: gameOf(event), onRead }),
        el('button', { type: 'button', class: 'btn ghost', onclick: onHideHost }, 'Hide'))
      : el('button', { type: 'button', class: 'btn secondary', onclick: onRevealHost }, 'Reveal my match');
  }

  return el('section', { class: 'view view-host' },
    logo('Share this code with your group', event),
    el('div', { class: 'code-box' },
      el('p', { class: 'code', 'aria-label': `Session code ${code}` }, code),
      // always-visible link: the manual fallback when the browser refuses to copy for us
      el('input', {
        type: 'text', class: 'share-link', readonly: '', value: link, 'aria-label': 'Join link',
        onfocus: (e) => e.target.select(),
        onclick: (e) => e.target.setSelectionRange(0, e.target.value.length),
      }),
      el('button', { type: 'button', class: 'btn secondary', onclick: onCopy }, 'Copy link'),
    ),
    el('p', { class: 'count', role: 'status' }, `${count} ${count === 1 ? 'person' : 'people'} joined`),
    list,
    ...stageControls({
      state, deadline, count, expected, boxes, participants, pending, connected, onDraw, onChangeDeadline, onOpenPresents, onDeliver,
    }),
    state === 'drawn' || state === 'opened'
      ? renderBoard({ state, expected, boxes, onUnwrap: state === 'opened' ? onUnwrap : null, onRead })
      : null,
    mine,
    el('button', { type: 'button', class: 'btn danger', onclick: onEnd }, 'End session'),
  );
}

/** A closed session, looked up by the person's own token: their match, and both gifts when there are any. */
export function renderArchivedResult({ message, result, boxOpened, onOpened, onRead, photoUrl, onBack }) {
  const game = gameOf(result.event);
  const r = createReveal({ assignedName: result.assignedName, assignedFunFact: result.assignedFunFact, game, onOpen: onOpened });
  if (boxOpened) r.open(false);
  const received = { text: result.text, image: result.image ? 'archive:received' : null };
  const sent = { text: result.sent, image: result.sentImage ? 'archive:sent' : null };
  return el('section', { class: 'view view-reveal' },
    logo(null, result.event),
    el('p', { class: 'ended-msg', role: 'status' }, message),
    el('div', { class: 'stack my-part' },
      received.text || received.image
        ? receivedCard({ gift: received, game, label: 'Your gift. Activate to read it.', onOpen: () => onRead(received) })
        : null,
      el('section', { class: 'part-card given' },
        el('h2', { class: 'part-title' }, 'What you gave'),
        r.node,
        sent.text || sent.image ? el('p', { class: 'part-sub' }, `The gift you gave ${result.assignedName}`) : null,
        sent.text || sent.image ? giftPaper(sent, photoUrl) : null)),
    el('button', { type: 'button', class: 'btn link', onclick: onBack }, 'Back to start'),
  );
}

const STATE_LABELS = Object.freeze({
  waiting: 'Joining', drawn: 'Writing gifts', opened: 'Opening presents', delivered: 'Delivered',
});
const DAY_FORMAT = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

// the numbers that matter at each stage; never names or gifts
function sessionCounts(x) {
  const people = `${x.participants} ${x.participants === 1 ? 'person' : 'people'}`;
  if (x.state === 'waiting') return `${people} joined`;
  if (x.state === 'drawn') return `${people} · ${x.gifts} of ${x.participants} gifts in`;
  if (x.state === 'opened') return `${people} · ${x.opened} of ${x.gifts} gifts unwrapped`;
  return `${people} · ${x.claimed} of ${x.participants} gifts opened`;
}

function editForm({ session, decorations, onSave, onCancel }) {
  const eventName = el('input', { id: `ed-event-${session.code}`, type: 'text', maxlength: '60', autocomplete: 'off', placeholder: 'Office party' });
  eventName.value = session.event.name ?? '';
  const gameName = el('input', { id: `ed-game-${session.code}`, type: 'text', maxlength: '40', autocomplete: 'off', placeholder: DEFAULT_GAME });
  gameName.value = session.event.game ?? '';
  const theme = select(`ed-theme-${session.code}`, [['', 'No theme'], ...(decorations?.themes ?? []).map((t) => [t.id, t.label])]);
  theme.value = session.event.theme ?? '';
  const banner = select(`ed-banner-${session.code}`, [['', 'No banner'], ...(decorations?.banners ?? []).map((b) => [b, b])]);
  banner.value = session.event.banner ?? '';
  const err = errorBox();
  const save = el('button', { type: 'submit', class: 'btn primary' }, 'Save');
  const form = el('form', { class: 'stack edit-form', novalidate: '' },
    field(eventName.id, 'Event name', eventName),
    field(gameName.id, 'What the game is called', gameName),
    decorations?.themes.length ? field(theme.id, 'Theme', theme) : null,
    decorations?.banners.length ? field(banner.id, 'Banner', banner) : null,
    err,
    el('div', { class: 'row' }, el('button', { type: 'button', class: 'btn ghost', onclick: onCancel }, 'Cancel'), save));
  wireSubmit(form, save, err, () => onSave({
    eventName: eventName.value, gameName: gameName.value, theme: theme.value, banner: banner.value,
  }));
  return form;
}

function sessionCard({ session, ended, editing, decorations, onOpen, onEdit, onSaveEdit, onCancelEdit, onEnd, onDelete }) {
  const title = session.event.name ?? gameOf(session.event);
  const status = ended ? 'Ended' : STATE_LABELS[session.state];
  const dates = ended
    ? `Created ${DAY_FORMAT.format(session.createdAt)} · ended ${DAY_FORMAT.format(session.closedAt)}`
    : `Created ${DAY_FORMAT.format(session.createdAt)}${session.deadline ? ` · gifts due ${formatWhen(session.deadline)}` : ''}`;
  const buttons = ended
    ? [el('button', { type: 'button', class: 'btn danger', onclick: onDelete }, 'Delete')]
    : [
      el('button', { type: 'button', class: 'btn primary', onclick: onOpen }, 'Open'),
      el('button', { type: 'button', class: 'btn secondary', onclick: onEdit }, 'Edit'),
      el('button', { type: 'button', class: 'btn ghost', onclick: onEnd }, 'End'),
      el('button', { type: 'button', class: 'btn danger', onclick: onDelete }, 'Delete'),
    ];
  return el('li', { class: `session-card${ended ? ' ended' : ''}`, dataset: { code: session.code } },
    el('div', { class: 'session-head' },
      el('strong', { class: 'session-title' }, title),
      el('span', { class: `chip${ended ? '' : ' done'}` }, status)),
    el('p', { class: 'session-meta' }, `${session.code} · ${sessionCounts(session)}`),
    el('p', { class: 'hint' }, dates),
    editing
      ? editForm({ session, decorations, onSave: onSaveEdit, onCancel: onCancelEdit })
      : el('div', { class: 'row session-actions' }, buttons));
}

/**
 * Every session on this server, for the hosting addresses: live ones first, then ended ones.
 * list: { live, ended } or null while loading; `error` when it could not be loaded.
 */
export function renderSessions({ list, error, editing, decorations, onRefresh, onBack, actions }) {
  const live = list?.live ?? [];
  const ended = list?.ended ?? [];
  const card = (session, isEnded) => sessionCard({
    session, ended: isEnded, decorations, editing: !isEnded && editing === session.code,
    onOpen: () => actions.open(session),
    onEdit: () => actions.edit(session),
    onSaveEdit: (body) => actions.saveEdit(session, body),
    onCancelEdit: actions.cancelEdit,
    onEnd: () => actions.end(session),
    onDelete: () => (isEnded ? actions.deleteEnded(session) : actions.deleteLive(session)),
  });
  let body;
  if (error) body = el('p', { class: 'form-error', role: 'alert' }, error);
  else if (!list) body = el('p', { class: 'waiting', role: 'status' }, 'Loading sessions…');
  else if (!live.length && !ended.length) body = el('p', { class: 'hint center' }, 'No sessions yet.');
  else {
    body = el('div', { class: 'stack' },
      live.length ? el('h2', { class: 'part-title' }, 'Live') : null,
      live.length ? el('ul', { class: 'sessions' }, live.map((x) => card(x, false))) : null,
      ended.length ? el('h2', { class: 'part-title' }, 'Ended') : null,
      ended.length ? el('ul', { class: 'sessions' }, ended.map((x) => card(x, true))) : null);
  }
  return el('section', { class: 'view view-sessions' },
    logo('All sessions on this server'),
    body,
    el('div', { class: 'row' },
      el('button', { type: 'button', class: 'btn ghost', onclick: onRefresh }, 'Refresh'),
      el('button', { type: 'button', class: 'btn link', onclick: onBack }, 'Back')),
  );
}

export function renderEnded({ message, onBack }) {
  return el('section', { class: 'view view-ended' },
    logo(),
    el('p', { class: 'ended-msg', role: 'status' }, message),
    el('button', { type: 'button', class: 'btn primary big', onclick: onBack }, 'Back to start'),
  );
}

const pad = (n) => String(n).padStart(2, '0');
// datetime-local works in the browser's own time zone, so the host picks a local time and the server gets the instant
const toLocalInput = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** A week from `now`, at 18:00 local time. */
export function defaultDeadline(now) {
  const d = new Date(now + 7 * 86_400_000);
  d.setHours(18, 0, 0, 0);
  return d.getTime();
}

/**
 * Native <dialog> asking for a date and time; ask({ title, body, label, initial }) resolves
 * with epoch ms, or null when cancelled. A time in the past is refused inline.
 */
export function createDeadlineDialog() {
  const title = el('h2', { class: 'dlg-title', id: 'dl-title' });
  const body = el('p', {});
  const input = el('input', { id: 'dl-when', type: 'datetime-local', required: '' });
  const err = errorBox();
  const ok = el('button', { type: 'submit', class: 'btn primary' });
  const cancel = el('button', { type: 'button', class: 'btn ghost' }, 'Cancel');
  const form = el('form', { class: 'stack', novalidate: '' },
    body, field('dl-when', 'Gifts due', input, 'Late gifts are still accepted, with a raised eyebrow.'),
    err, el('div', { class: 'row' }, cancel, ok));
  const dialog = el('dialog', { class: 'dlg', 'aria-labelledby': 'dl-title' }, title, form);
  let resolve = null;
  const done = (v) => {
    const r = resolve; resolve = null;
    if (dialog.open) dialog.close();
    r?.(v);
  };
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const when = input.value ? new Date(input.value).getTime() : NaN;
    if (!Number.isFinite(when)) return showError(err, 'Pick a date and time.');
    if (when <= Date.now()) return showError(err, 'That moment has already passed. Pick a later one.');
    done(when);
  });
  cancel.addEventListener('click', () => done(null));
  dialog.addEventListener('close', () => done(null));
  return {
    dialog,
    ask({ title: t, body: text, label, initial }) {
      title.textContent = t;
      body.textContent = text;
      ok.textContent = label;
      input.value = toLocalInput(initial);
      showError(err, '');
      if (resolve) done(null);
      return new Promise((res) => { resolve = res; dialog.showModal(); input.focus(); });
    },
  };
}

/** Native <dialog> confirm; returns { dialog, ask(title, body, confirmLabel) -> Promise<boolean> }. */
export function createConfirm() {
  const title = el('h2', { class: 'dlg-title' });
  const body = el('p', {});
  const ok = el('button', { type: 'button', class: 'btn primary' });
  const cancel = el('button', { type: 'button', class: 'btn ghost' }, 'Cancel');
  const dialog = el('dialog', { class: 'dlg', 'aria-labelledby': 'dlg-title' },
    title, body, el('div', { class: 'row' }, cancel, ok));
  title.id = 'dlg-title';
  let resolve = null;
  const done = (v) => {
    if (dialog.open) dialog.close();
    const r = resolve; resolve = null;
    r?.(v);
  };
  ok.addEventListener('click', () => done(true));
  cancel.addEventListener('click', () => done(false));
  dialog.addEventListener('cancel', () => done(false));
  dialog.addEventListener('close', () => done(false));
  return {
    dialog,
    ask(t, text, label) {
      title.textContent = t;
      body.textContent = text;
      ok.textContent = label;
      if (typeof dialog.showModal !== 'function') return Promise.resolve(window.confirm(`${t}\n${text}`));
      if (resolve) done(false);
      return new Promise((res) => { resolve = res; dialog.showModal(); ok.focus(); });
    },
  };
}
