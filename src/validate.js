// Input normalization/validation (pure) — see plan-impl.md §5.1
import { fail } from './errors.js';
import { themeById } from './themes.js';

// C0/C1 controls, plus invisible and bidi-override characters that would let
// "Alice​" or "‮ecila" pass as a second, look-alike "Alice".
// ZWJ/ZWNJ (U+200C/U+200D) stay allowed: emoji sequences need them.
const CONTROL = /[\u0000-\u001F\u007F-\u009F­؜᠎​‎‏‪-‮⁠-⁤⁦-⁩﻿]/;
const CODE = /^[A-Z]{3,10}-\d{3}$/;
export const BANNER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.(?:png|jpe?g|webp)$/i;

const clean = (s) => s.normalize('NFC').replace(/\s+/g, ' ').trim();

// a gift is often a poem: line breaks stay, trailing spaces go, and at most one blank line in a row
const cleanLines = (s) => s.normalize('NFC').replace(/\r\n?/g, '\n').replace(/\t/g, '  ')
  .replace(/[^\S\n]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();

function parseText(raw, label, min, max, { multiline = false } = {}) {
  if (typeof raw !== 'string') fail('INVALID_INPUT', `${label} must be text.`);
  const s = multiline ? cleanLines(raw) : clean(raw);
  if (CONTROL.test(multiline ? s.replaceAll('\n', '') : s)) fail('INVALID_INPUT', `${label} contains invalid characters.`);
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

export function parseEventName(raw) {
  return isBlank(raw) ? null : parseText(raw, 'Event name', 1, 60);
}

// what the game is called on the page ("Secret Valentine"); null means the default, Secret Gifter
export function parseGameName(raw) {
  return isBlank(raw) ? null : parseText(raw, 'Game name', 1, 40);
}

export function parseTheme(raw) {
  if (isBlank(raw)) return null;
  if (typeof raw !== 'string' || !themeById(raw)) fail('INVALID_INPUT', 'Unknown theme.');
  return raw;
}

// Only the name's shape is checked here; whether the file exists is up to the banner catalog.
export function parseBanner(raw) {
  if (isBlank(raw)) return null;
  if (typeof raw !== 'string' || !BANNER_NAME.test(raw)) fail('UNKNOWN_BANNER');
  return raw;
}

export function parseGiftText(raw) {
  return parseText(raw, 'Gift', 1, 800, { multiline: true });
}

// the text part of a gift that may also have a photo: blank means none, and the store decides whether that is enough
export function parseOptionalGiftText(raw) {
  return isBlank(raw) || (typeof raw === 'string' && raw.trim() === '') ? null : parseGiftText(raw);
}

const DEADLINE_MAX_MS = 366 * 86_400_000;

/**
 * When gifts are due, as epoch milliseconds: later than `now` and at most a year ahead.
 * The browser turns the host's local date and time into the instant, so time zones never reach the server.
 */
export function parseDeadline(raw, { now }) {
  if (!Number.isSafeInteger(raw)) fail('INVALID_INPUT', 'Pick a date and time for the deadline.');
  if (raw <= now) fail('INVALID_INPUT', 'The deadline must be in the future.');
  if (raw > now + DEADLINE_MAX_MS) fail('INVALID_INPUT', 'The deadline must be within a year.');
  return raw;
}

export function parseJoinBody(body) {
  if (!isPlainObject(body)) fail('INVALID_INPUT', 'Request body must be a JSON object.');
  return { ...parseName(body.name), funFact: parseFunFact(body.funFact) };
}

/** The event's look and titles, every field optional: from the create form and from the overview's edit. */
export function parseEventBody(body) {
  if (!isPlainObject(body)) fail('INVALID_INPUT', 'Request body must be a JSON object.');
  return {
    name: parseEventName(body.eventName),
    game: parseGameName(body.gameName),
    theme: parseTheme(body.theme),
    banner: parseBanner(body.banner),
  };
}

/** A new session: the event (see parseEventBody), and whether the host takes part. */
export function parseCreateBody(body) {
  const event = parseEventBody(body);
  const participate = body.participate === undefined ? true : body.participate;
  if (typeof participate !== 'boolean') fail('INVALID_INPUT', 'participate must be true or false.');
  if (!participate) return { participate: false, event };
  return { participate: true, event, ...parseJoinBody(body) };
}
