// Input normalization/validation (pure) — see plan-impl.md §5.1
import { fail } from './errors.js';
import { DEFAULT_THEME, themeById } from './themes.js';

// C0/C1 controls, plus invisible and bidi-override characters that would let
// "Alice​" or "‮ecila" pass as a second, look-alike "Alice".
// ZWJ/ZWNJ (U+200C/U+200D) stay allowed: emoji sequences need them.
const CONTROL = /[\u0000-\u001F\u007F-\u009F­؜᠎​‎‏‪-‮⁠-⁤⁦-⁩﻿]/;
const CODE = /^[A-Z]{3,10}-\d{3}$/;
const EMAIL_LOCAL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const DOMAIN_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const ACCENT = /^#[0-9a-f]{6}$/i;
const EMOJI_CHAR = /^[\p{Extended_Pictographic}\p{Emoji_Component}]$/u;
const EMOJI_BASE = /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20E3]/u;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export const BANNER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.(?:png|jpe?g|webp)$/i;

const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' });

const clean = (s) => s.normalize('NFC').replace(/\s+/g, ' ').trim();

function parseText(raw, label, min, max) {
  if (typeof raw !== 'string') fail('INVALID_INPUT', `${label} must be text.`);
  const s = clean(raw);
  if (CONTROL.test(s)) fail('INVALID_INPUT', `${label} contains invalid characters.`);
  const len = [...s].length;
  if (len < min || len > max) {
    fail('INVALID_INPUT', `${label} must be ${min === 0 ? `at most ${max}` : `${min}–${max}`} characters.`);
  }
  return s;
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isBlank = (v) => v === undefined || v === null || v === '';

export function normalizeCode(raw) {
  if (typeof raw !== 'string') fail('INVALID_INPUT', 'Session code must be text.');
  const code = raw.trim().toUpperCase();
  if (!CODE.test(code)) fail('INVALID_INPUT', 'Session code looks like FROSTY-427.');
  return code;
}

export function parseName(raw) {
  const name = parseText(raw, 'Name', 1, 40);
  return { name, nameKey: name.replace(/[‌‍]/g, '').toLocaleLowerCase('und') };
}

export function parseFunFact(raw) {
  return parseText(raw === undefined ? '' : raw, 'Fun fact', 0, 200);
}

/** Pragmatic address check: ASCII dot-atom local part, a host name with a letter in its last label. */
export function parseEmail(raw) {
  if (typeof raw !== 'string') fail('INVALID_INPUT', 'Email must be text.');
  const email = raw.trim();
  const at = email.lastIndexOf('@');
  const local = email.slice(0, at);
  const labels = email.slice(at + 1).split('.');
  const valid = at > 0 && email.length <= 254 && local.length <= 64 && EMAIL_LOCAL.test(local)
    && labels.length >= 2 && labels.every((l) => DOMAIN_LABEL.test(l)) && /[A-Za-z]/.test(labels.at(-1));
  if (!valid) fail('INVALID_INPUT', 'Enter a valid email address, like ann@example.com.');
  return { email, emailKey: email.toLowerCase() };
}

export const parseEventName = (raw) => parseText(raw, 'Event name', 1, 60);

export function parseTheme(raw) {
  if (raw === undefined) return DEFAULT_THEME;
  if (typeof raw !== 'string' || !themeById(raw)) fail('INVALID_INPUT', 'Unknown theme.');
  return raw;
}

export function parseAccent(raw) {
  if (isBlank(raw)) return null;
  if (typeof raw !== 'string' || !ACCENT.test(raw)) fail('INVALID_INPUT', 'Accent colour looks like #c8102e.');
  return raw.toLowerCase();
}

export function parseEmoji(raw) {
  if (isBlank(raw)) return null;
  if (typeof raw !== 'string') fail('INVALID_INPUT', 'Emoji must be text.');
  const emoji = raw.trim();
  if (emoji === '') return null;
  const single = emoji.length <= 32 && [...graphemes.segment(emoji)].length === 1;
  if (!single || !EMOJI_BASE.test(emoji) || ![...emoji].every((c) => EMOJI_CHAR.test(c))) {
    fail('INVALID_INPUT', 'Pick a single emoji.');
  }
  return emoji;
}

// Only the name's shape is checked here; whether the file exists is up to the banner catalog.
export function parseBanner(raw) {
  if (isBlank(raw)) return null;
  if (typeof raw !== 'string' || !BANNER_NAME.test(raw)) fail('UNKNOWN_BANNER');
  return raw;
}

function localDateIn(timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return (t) => {
    const p = Object.fromEntries(fmt.formatToParts(t).map(({ type, value }) => [type, value]));
    return `${p.year}-${p.month}-${p.day}`;
  };
}

// Last millisecond whose local date in `timeZone` is still `date`. UTC offsets lie
// within -12h..+14h, so that boundary sits within [U - 15h, U + 13h] where U is UTC
// midnight after `date`; a binary search there also handles DST gaps at midnight.
function endOfDay(date, timeZone) {
  const local = localDateIn(timeZone);
  const nextUtcMidnight = Date.parse(`${date}T00:00:00Z`) + DAY_MS;
  let lo = nextUtcMidnight - 15 * HOUR_MS;
  let hi = nextUtcMidnight + 13 * HOUR_MS;
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (local(mid) > date) hi = mid;
    else lo = mid;
  }
  return lo;
}

function canonicalTimeZone(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 64) return null;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: raw }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/**
 * The event closes at the end of `endDate` in the host's `timeZone`.
 * @returns {{ endDate: string, timeZone: string, endsAt: number }}
 */
export function parseEndDate({ endDate, timeZone }, { now, maxDays }) {
  const m = typeof endDate === 'string' ? DATE.exec(endDate) : null;
  const [y, mo, d] = m ? m.slice(1).map(Number) : [];
  const real = m && new Date(Date.UTC(y, mo - 1, d)).toISOString().startsWith(endDate);
  if (!real) fail('INVALID_INPUT', 'End date looks like 2026-12-20.');
  const zone = canonicalTimeZone(timeZone);
  if (!zone) fail('INVALID_INPUT', 'Unknown time zone.');
  const endsAt = endOfDay(endDate, zone);
  if (endsAt <= now) fail('INVALID_INPUT', 'End date must be today or later.');
  if (endsAt - now > maxDays * DAY_MS) fail('INVALID_INPUT', `End date must be within ${maxDays} days.`);
  return { endDate, timeZone: zone, endsAt };
}

export function parseEventSettings(raw, { now, maxEventDays }) {
  if (!isPlainObject(raw)) fail('INVALID_INPUT', 'Event settings must be a JSON object.');
  return {
    name: parseEventName(raw.name),
    ...parseEndDate(raw, { now, maxDays: maxEventDays }),
    theme: parseTheme(raw.theme),
    accent: parseAccent(raw.accent),
    emoji: parseEmoji(raw.emoji),
    banner: parseBanner(raw.banner),
  };
}

export function parseInviteBody(body) {
  if (!isPlainObject(body)) fail('INVALID_INPUT', 'Request body must be a JSON object.');
  return { ...parseName(body.name), ...parseEmail(body.email), funFact: parseFunFact(body.funFact) };
}

// The organiser always has a name and an email (emails are signed with the name, and
// the organiser link goes to the address); the fun fact only matters when they take part.
export function parseCreateBody(body, limits) {
  if (!isPlainObject(body)) fail('INVALID_INPUT', 'Request body must be a JSON object.');
  const participate = body.participate === undefined ? true : body.participate;
  if (typeof participate !== 'boolean') fail('INVALID_INPUT', 'participate must be true or false.');
  return {
    participate,
    ...parseName(body.name),
    ...parseEmail(body.email),
    funFact: participate ? parseFunFact(body.funFact) : '',
    event: parseEventSettings(body.event, limits),
  };
}
