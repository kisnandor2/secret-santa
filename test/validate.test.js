import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeCode, parseName, parseFunFact, parseEmail, parseEventName, parseTheme, parseAccent, parseEmoji,
  parseBanner, parseEndDate, parseEventSettings, parseInviteBody, parseCreateBody, BANNER_NAME,
} from '../src/validate.js';
import { THEMES, DEFAULT_THEME } from '../src/themes.js';

const invalid = (fn) => assert.throws(fn, { code: 'INVALID_INPUT', status: 400 });
const unknownBanner = (fn) => assert.throws(fn, { code: 'UNKNOWN_BANNER', status: 400 });

const DAY_MS = 86_400_000;
const NOW = Date.UTC(2026, 10, 25, 12); // 2026-11-25 12:00 UTC
const LIMITS = { now: NOW, maxDays: 60 };

const localDate = (t, timeZone) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
const nextDate = (date) => new Date(Date.parse(`${date}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);

const eventBody = (overrides = {}) => ({ name: 'Office party', endDate: '2026-12-20', timeZone: 'UTC', ...overrides });

describe('validate', () => {
  describe('names', () => {
    it('trim and collapse whitespace', () => {
      assert.deepEqual(parseName('  Ann \t\n  Lee  '), { name: 'Ann Lee', nameKey: 'ann lee' });
    });
    it('40 accepted, 41 rejected', () => {
      assert.equal(parseName('a'.repeat(40)).name.length, 40);
      invalid(() => parseName('a'.repeat(41)));
    });
    it('empty and whitespace-only rejected', () => {
      invalid(() => parseName(''));
      invalid(() => parseName('   '));
    });
    it('length counted in code points', () => {
      assert.equal(parseName('🎅'.repeat(40)).name, '🎅'.repeat(40));
      invalid(() => parseName('🎅'.repeat(41)));
    });
    it('NFC normalized', () => {
      assert.equal(parseName('Café').name, 'Café');
    });
    it('nameKey is locale-independent lowercase', () => {
      assert.equal(parseName('ALICE').nameKey, 'alice');
      assert.equal(parseName('I').nameKey, 'i');
    });
    it('control characters rejected', () => {
      invalid(() => parseName('a\u0000b'));
      invalid(() => parseName('a\u0007b'));
      invalid(() => parseName('a\u007Fb'));
      invalid(() => parseName('a\u0085b'));
      invalid(() => parseName('a\u009Fb'));
    });
    it('invisible and bidi-override characters rejected (look-alike names)', () => {
      for (const ch of ['\u200B', '\u200E', '\u202E', '\u2066', '\u2060', '\u00AD']) {
        invalid(() => parseName(`Al${ch}ice`));
      }
      assert.equal(parseName('Al\uFEFFice').name, 'Al ice'); // \s covers U+FEFF: becomes a visible space
    });
    it('emoji ZWJ sequences allowed, but ZWJ ignored for uniqueness', () => {
      assert.equal(parseName('Ann 👩‍🚀').name, 'Ann 👩‍🚀');
      assert.equal(parseName('Al\u200Dice').nameKey, 'alice');
    });
    it('non-strings rejected', () => {
      for (const v of [undefined, null, 5, {}, [], true, ['a']]) invalid(() => parseName(v));
    });
  });

  describe('fun facts', () => {
    it('empty string and missing are ""', () => {
      assert.equal(parseFunFact(''), '');
      assert.equal(parseFunFact(undefined), '');
    });
    it('trim and collapse whitespace', () => {
      assert.equal(parseFunFact('  I  like\n\ncats '), 'I like cats');
    });
    it('200 accepted, 201 rejected, counted in code points', () => {
      assert.equal(parseFunFact('x'.repeat(200)).length, 200);
      invalid(() => parseFunFact('x'.repeat(201)));
      assert.equal(parseFunFact('🎄'.repeat(200)), '🎄'.repeat(200));
      invalid(() => parseFunFact('🎄'.repeat(201)));
    });
    it('control characters and non-strings rejected', () => {
      invalid(() => parseFunFact('a\u0001'));
      invalid(() => parseFunFact(null));
      invalid(() => parseFunFact(42));
    });
  });

  describe('codes', () => {
    it('frosty-427 normalizes to FROSTY-427', () => {
      assert.equal(normalizeCode('frosty-427'), 'FROSTY-427');
      assert.equal(normalizeCode('  Frosty-427 '), 'FROSTY-427');
    });
    it('FROSTY427, F-1 and empty rejected', () => {
      for (const v of ['FROSTY427', 'F-1', '', 'AB-123', 'ABCDEFGHIJK-123', 'FROSTY-4271', 'FROS1Y-427']) {
        invalid(() => normalizeCode(v));
      }
    });
    it('non-strings rejected', () => {
      for (const v of [undefined, null, 123, {}]) invalid(() => normalizeCode(v));
    });
  });

  describe('emails', () => {
    it('trimmed, case kept, key lowercased', () => {
      assert.deepEqual(parseEmail('  Ann.Lee+tag@Example.co.UK '), {
        email: 'Ann.Lee+tag@Example.co.UK', emailKey: 'ann.lee+tag@example.co.uk',
      });
    });
    it('accepts the usual shapes', () => {
      for (const ok of ['ann@example.com', 'a@b.io', "o'neil@example.com", 'x_y-z@sub.example-site.org', 'ann@example.c0m']) {
        assert.equal(parseEmail(ok).email, ok);
      }
    });
    it('rejects malformed addresses', () => {
      for (const bad of [
        '', 'ann', 'ann@', '@example.com', 'ann@example', 'ann@@example.com', 'a b@example.com', 'ann@exa mple.com',
        'ann@-example.com', 'ann@example-.com', 'ann@1.2.3.4', 'ann@example.123', 'ann..lee@example.com',
        '.ann@example.com', 'ann.@example.com', 'ann@example..com', 'ann@.example.com', 'ånn@example.com',
        'ann@exämple.com', 'ann@example.com\r\nBcc: eve@example.com', 'ann<script>@example.com', '"ann"@example.com',
      ]) invalid(() => parseEmail(bad));
    });
    it('local part up to 64, address up to 254 characters', () => {
      assert.ok(parseEmail(`${'a'.repeat(64)}@example.com`));
      invalid(() => parseEmail(`${'a'.repeat(65)}@example.com`));
      const domain = `${'d'.repeat(63)}.${'d'.repeat(63)}.${'d'.repeat(63)}.com`; // 195 chars
      assert.equal(parseEmail(`${'a'.repeat(58)}@${domain}`).email.length, 254);
      invalid(() => parseEmail(`${'a'.repeat(59)}@${domain}`));
    });
    it('a domain label of 64 characters is rejected', () => {
      invalid(() => parseEmail(`ann@${'d'.repeat(64)}.com`));
    });
    it('non-strings rejected', () => {
      for (const v of [undefined, null, 5, {}, []]) invalid(() => parseEmail(v));
    });
  });

  describe('event names', () => {
    it('trimmed, 1–60 characters', () => {
      assert.equal(parseEventName('  Office   party '), 'Office party');
      assert.equal(parseEventName('x'.repeat(60)).length, 60);
      invalid(() => parseEventName('x'.repeat(61)));
      invalid(() => parseEventName('   '));
    });
    it('control characters and non-strings rejected', () => {
      invalid(() => parseEventName('a\u202Eb'));
      for (const v of [undefined, null, 5]) invalid(() => parseEventName(v));
    });
  });

  describe('decoration', () => {
    it('theme defaults when missing and accepts every known theme', () => {
      assert.equal(parseTheme(undefined), DEFAULT_THEME);
      for (const t of THEMES) assert.equal(parseTheme(t.id), t.id);
    });
    it('unknown or non-string theme rejected', () => {
      for (const v of ['nope', 'Classic', '', null, 5]) invalid(() => parseTheme(v));
    });

    it('accent is optional and lowercased', () => {
      for (const blank of [undefined, null, '']) assert.equal(parseAccent(blank), null);
      assert.equal(parseAccent('#C8102E'), '#c8102e');
    });
    it('malformed accent rejected', () => {
      for (const v of ['c8102e', '#fff', '#gggggg', '#c8102e ', '#c8102e00', 5, {}]) invalid(() => parseAccent(v));
    });

    it('emoji is optional', () => {
      for (const blank of [undefined, null, '', '   ']) assert.equal(parseEmoji(blank), null);
    });
    it('accepts single emoji, including sequences, modifiers, flags and keycaps', () => {
      for (const ok of ['🎄', '❤️', '👩‍🚀', '👍🏽', '🇭🇺', '1️⃣', '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}']) {
        assert.equal(parseEmoji(ok), ok);
      }
      assert.equal(parseEmoji(' 🎁 '), '🎁');
    });
    it('rejects text, several emoji and emoji mixed with text', () => {
      for (const bad of ['a', '1', '#', ':)', '🎄🎄', '🎄a', 'a🎄', '🎄 🎄', '\u200D', '\uFE0F', 5, {}]) invalid(() => parseEmoji(bad));
    });

    it('banner is optional and must have a safe image file name', () => {
      for (const blank of [undefined, null, '']) assert.equal(parseBanner(blank), null);
      for (const ok of ['tree.png', 'Snow_2026-v2.JPG', 'a.jpeg', 'b.webp']) assert.equal(parseBanner(ok), ok);
      for (const bad of ['../tree.png', 'sub/tree.png', '.tree.png', 'tree.svg', 'tree', 'tree.png ', 5]) {
        unknownBanner(() => parseBanner(bad));
      }
    });
    it('BANNER_NAME caps the name at 64 characters before the extension', () => {
      assert.ok(BANNER_NAME.test(`${'a'.repeat(64)}.png`));
      assert.ok(!BANNER_NAME.test(`${'a'.repeat(65)}.png`));
    });
  });

  describe('end date', () => {
    it('closes at the end of the day in the given time zone', () => {
      const cases = [
        ['UTC', Date.UTC(2026, 11, 20, 23, 59, 59, 999)],
        ['Europe/Budapest', Date.UTC(2026, 11, 20, 22, 59, 59, 999)],
        ['America/New_York', Date.UTC(2026, 11, 21, 4, 59, 59, 999)],
        ['Pacific/Kiritimati', Date.UTC(2026, 11, 20, 9, 59, 59, 999)],
        ['Etc/GMT+12', Date.UTC(2026, 11, 21, 11, 59, 59, 999)],
      ];
      for (const [timeZone, endsAt] of cases) {
        assert.deepEqual(parseEndDate({ endDate: '2026-12-20', timeZone }, LIMITS), { endDate: '2026-12-20', timeZone, endsAt });
      }
    });
    it('follows daylight saving changes', () => {
      const limits = { now: Date.UTC(2026, 9, 1), maxDays: 366 };
      const at = (endDate) => parseEndDate({ endDate, timeZone: 'Europe/Budapest' }, limits).endsAt;
      assert.equal(at('2026-10-24'), Date.UTC(2026, 9, 24, 21, 59, 59, 999)); // still summer time
      assert.equal(at('2026-10-25'), Date.UTC(2026, 9, 25, 22, 59, 59, 999)); // clocks went back that night
      assert.equal(at('2027-03-28'), Date.UTC(2027, 2, 28, 21, 59, 59, 999)); // clocks went forward that night
    });
    it('the result is the last millisecond of the local date, even when midnight is skipped', () => {
      const limits = { now: Date.UTC(2026, 9, 1), maxDays: 366 };
      const cases = [
        ['America/Havana', '2027-03-13'], // clocks jump from 00:00 to 01:00 on 2027-03-14
        ['Europe/Budapest', '2026-10-25'],
        ['Asia/Kolkata', '2026-12-31'],
        ['Australia/Lord_Howe', '2027-04-03'],
        ['America/St_Johns', '2026-11-01'],
      ];
      for (const [timeZone, endDate] of cases) {
        const { endsAt } = parseEndDate({ endDate, timeZone }, limits);
        assert.equal(localDate(endsAt, timeZone), endDate, `${timeZone} ${endDate}`);
        assert.equal(localDate(endsAt + 1, timeZone), nextDate(endDate), `${timeZone} ${endDate} + 1 ms`);
      }
    });
    it('time zone names are canonicalized', () => {
      assert.equal(parseEndDate({ endDate: '2026-12-20', timeZone: 'utc' }, LIMITS).timeZone, 'UTC');
    });
    it('today is allowed, yesterday is not', () => {
      assert.ok(parseEndDate({ endDate: '2026-11-25', timeZone: 'UTC' }, LIMITS));
      assert.throws(() => parseEndDate({ endDate: '2026-11-24', timeZone: 'UTC' }, LIMITS), /today or later/);
    });
    it('a date whose end has passed in the host time zone is rejected', () => {
      // 12:00 UTC is already 2026-11-26 in Kiritimati (UTC+14), so its 2026-11-25 has ended
      assert.throws(() => parseEndDate({ endDate: '2026-11-25', timeZone: 'Pacific/Kiritimati' }, LIMITS), /today or later/);
    });
    it('must be within maxDays', () => {
      const limits = { now: NOW, maxDays: 7 };
      assert.ok(parseEndDate({ endDate: '2026-12-01', timeZone: 'UTC' }, limits)); // 6.5 days away
      assert.throws(() => parseEndDate({ endDate: '2026-12-02', timeZone: 'UTC' }, limits), /within 7 days/);
    });
    it('malformed or impossible dates rejected', () => {
      for (const endDate of ['2026-02-30', '2026-13-01', '2026-00-10', '2026-1-01', '20261220', '2026-12-20T00:00', '', null, 5, undefined]) {
        invalid(() => parseEndDate({ endDate, timeZone: 'UTC' }, LIMITS));
      }
    });
    it('a leap day is a real date', () => {
      assert.ok(parseEndDate({ endDate: '2028-02-29', timeZone: 'UTC' }, { now: NOW, maxDays: 1000 }));
      invalid(() => parseEndDate({ endDate: '2027-02-29', timeZone: 'UTC' }, { now: NOW, maxDays: 1000 }));
    });
    it('unknown or malformed time zones rejected', () => {
      for (const timeZone of ['Mars/Base', '', 'x'.repeat(65), null, 5, undefined]) {
        invalid(() => parseEndDate({ endDate: '2026-12-20', timeZone }, LIMITS));
      }
    });
  });

  describe('event settings', () => {
    it('full settings', () => {
      assert.deepEqual(parseEventSettings(eventBody({
        name: ' Office party ', timeZone: 'Europe/Budapest', theme: 'frost', accent: '#2A7AB8', emoji: '❄️', banner: 'snow.png',
      }), { now: NOW, maxEventDays: 60 }), {
        name: 'Office party', endDate: '2026-12-20', timeZone: 'Europe/Budapest', endsAt: Date.UTC(2026, 11, 20, 22, 59, 59, 999),
        theme: 'frost', accent: '#2a7ab8', emoji: '❄️', banner: 'snow.png',
      });
    });
    it('optional decoration falls back to defaults', () => {
      const e = parseEventSettings(eventBody(), { now: NOW, maxEventDays: 60 });
      assert.deepEqual([e.theme, e.accent, e.emoji, e.banner], [DEFAULT_THEME, null, null, null]);
    });
    it('uses maxEventDays as the limit', () => {
      assert.throws(() => parseEventSettings(eventBody(), { now: NOW, maxEventDays: 7 }), /within 7 days/);
    });
    it('each field is validated', () => {
      const limits = { now: NOW, maxEventDays: 60 };
      for (const bad of [{ name: '' }, { endDate: 'soon' }, { timeZone: 'Mars/Base' }, { theme: 'x' }, { accent: 'red' }, { emoji: 'x' }]) {
        invalid(() => parseEventSettings(eventBody(bad), limits));
      }
      unknownBanner(() => parseEventSettings(eventBody({ banner: '../x.png' }), limits));
    });
    it('non-object settings rejected', () => {
      for (const v of [null, undefined, [], 'x', 5]) invalid(() => parseEventSettings(v, { now: NOW, maxEventDays: 60 }));
    });
  });

  describe('invite body', () => {
    it('valid body, fun fact optional', () => {
      assert.deepEqual(parseInviteBody({ name: 'Cy', email: 'Cy@Example.com', funFact: 'x' }),
        { name: 'Cy', nameKey: 'cy', email: 'Cy@Example.com', emailKey: 'cy@example.com', funFact: 'x' });
      assert.equal(parseInviteBody({ name: 'Cy', email: 'cy@example.com' }).funFact, '');
    });
    it('missing name or email rejected', () => {
      invalid(() => parseInviteBody({ email: 'cy@example.com' }));
      invalid(() => parseInviteBody({ name: 'Cy' }));
    });
    it('non-object bodies rejected', () => {
      for (const v of [null, undefined, [], 'str', 5]) invalid(() => parseInviteBody(v));
    });
  });

  describe('create body', () => {
    const limits = { now: NOW, maxEventDays: 60 };
    const body = (overrides = {}) => ({ name: ' Ann ', email: 'ann@example.com', funFact: 'hi', event: eventBody(), ...overrides });

    it('participate defaults to true and keeps the fun fact', () => {
      const out = parseCreateBody(body(), limits);
      assert.deepEqual({ ...out, event: undefined }, {
        participate: true, name: 'Ann', nameKey: 'ann', email: 'ann@example.com', emailKey: 'ann@example.com', funFact: 'hi', event: undefined,
      });
      assert.equal(out.event.name, 'Office party');
      assert.equal(parseCreateBody(body({ participate: true }), limits).participate, true);
    });
    it('an organiser who does not take part still needs a name and email, and has no fun fact', () => {
      const out = parseCreateBody(body({ participate: false, funFact: 5 }), limits);
      assert.equal(out.participate, false);
      assert.equal(out.funFact, '');
      assert.equal(out.name, 'Ann');
      invalid(() => parseCreateBody(body({ participate: false, name: '' }), limits));
      invalid(() => parseCreateBody(body({ participate: false, email: undefined }), limits));
    });
    it('non-boolean participate rejected', () => {
      for (const participate of ['no', 0, null]) invalid(() => parseCreateBody(body({ participate }), limits));
    });
    it('missing or invalid event settings rejected', () => {
      invalid(() => parseCreateBody(body({ event: undefined }), limits));
      invalid(() => parseCreateBody(body({ event: eventBody({ endDate: '2020-01-01' }) }), limits));
    });
    it('bad fun fact rejected when taking part', () => {
      invalid(() => parseCreateBody(body({ funFact: 'x'.repeat(201) }), limits));
    });
    it('non-object bodies rejected', () => {
      for (const v of [null, undefined, [], 'str', 5]) invalid(() => parseCreateBody(v, limits));
    });
  });
});
