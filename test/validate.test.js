import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeCode, parseName, parseFunFact, parseEventName, parseGameName, parseTheme, parseBanner,
  parseGiftText, parseOptionalGiftText, parseDeadline, parseJoinBody, parseEventBody, parseCreateBody, BANNER_NAME,
} from '../src/validate.js';
import { AppError } from '../src/errors.js';

describe('normalizeCode', () => {
  it('converts to uppercase and trims whitespace', () => {
    assert.equal(normalizeCode('  frosty-123  '), 'FROSTY-123');
    assert.equal(normalizeCode('tinsel-456'), 'TINSEL-456');
  });

  it('rejects non-string input', () => {
    assert.throws(() => normalizeCode(123), AppError);
    assert.throws(() => normalizeCode(null), AppError);
  });

  it('rejects bad shape', () => {
    assert.throws(() => normalizeCode('ABC'), AppError);
    assert.throws(() => normalizeCode('ABC-'), AppError);
    assert.throws(() => normalizeCode('ABC-1'), AppError);
    assert.throws(() => normalizeCode('ABC-12'), AppError);
    assert.throws(() => normalizeCode('ABC-1234'), AppError);
    assert.throws(() => normalizeCode('AB-123'), AppError);
    assert.throws(() => normalizeCode('ABCDEFGHIJKL-123'), AppError);
    assert.throws(() => normalizeCode('123-ABC'), AppError);
  });

  it('accepts valid codes', () => {
    assert.equal(normalizeCode('ABC-123'), 'ABC-123');
    assert.equal(normalizeCode('ABCDEFGHIJ-999'), 'ABCDEFGHIJ-999');
  });
});

describe('parseName', () => {
  it('returns name and nameKey', () => {
    const result = parseName('Alice');
    assert.equal(result.name, 'Alice');
    assert.equal(result.nameKey, 'alice');
  });

  it('normalizes whitespace', () => {
    const result = parseName('  Bob   Smith  ');
    assert.equal(result.name, 'Bob Smith');
    assert.equal(result.nameKey, 'bob smith');
  });

  it('folds zero-width joiners in nameKey', () => {
    const result = parseName('Ali‌ce');
    assert.equal(result.name, 'Ali‌ce');
    assert.equal(result.nameKey, 'alice');
  });

  it('folds case in nameKey', () => {
    const result = parseName('BOB');
    assert.equal(result.name, 'BOB');
    assert.equal(result.nameKey, 'bob');
  });

  it('rejects names shorter than 1 character', () => {
    assert.throws(() => parseName(''), { code: 'INVALID_INPUT' });
    assert.throws(() => parseName('   '), { code: 'INVALID_INPUT' });
  });

  it('rejects names longer than 40 characters', () => {
    assert.throws(() => parseName('a'.repeat(41)), { code: 'INVALID_INPUT' });
  });

  it('rejects control characters', () => {
    assert.throws(() => parseName('Alice\x00'), { code: 'INVALID_INPUT' });
    assert.throws(() => parseName('Bob\x01'), { code: 'INVALID_INPUT' });
  });

  it('rejects non-string input', () => {
    assert.throws(() => parseName(123), { code: 'INVALID_INPUT' });
  });
});

describe('parseFunFact', () => {
  it('returns empty string for undefined', () => {
    assert.equal(parseFunFact(undefined), '');
  });

  it('normalizes whitespace', () => {
    assert.equal(parseFunFact('  loves   cats  '), 'loves cats');
  });

  it('accepts up to 200 characters', () => {
    const fact = 'x'.repeat(200);
    assert.equal(parseFunFact(fact), fact);
  });

  it('rejects over 200 characters', () => {
    assert.throws(() => parseFunFact('x'.repeat(201)), { code: 'INVALID_INPUT' });
  });

  it('rejects control characters', () => {
    assert.throws(() => parseFunFact('fact\x00'), { code: 'INVALID_INPUT' });
  });
});

describe('parseEventName', () => {
  it('returns null for blank input', () => {
    assert.equal(parseEventName(undefined), null);
    assert.equal(parseEventName(null), null);
    assert.equal(parseEventName(''), null);
  });

  it('normalizes whitespace', () => {
    assert.equal(parseEventName('  Office Party  '), 'Office Party');
  });

  it('rejects names shorter than 1 character', () => {
    assert.throws(() => parseEventName('   '), { code: 'INVALID_INPUT' });
  });

  it('accepts up to 60 characters', () => {
    const name = 'x'.repeat(60);
    assert.equal(parseEventName(name), name);
  });

  it('rejects over 60 characters', () => {
    assert.throws(() => parseEventName('x'.repeat(61)), { code: 'INVALID_INPUT' });
  });
});

describe('parseGameName', () => {
  it('returns null for blank input', () => {
    assert.equal(parseGameName(undefined), null);
    assert.equal(parseGameName(null), null);
    assert.equal(parseGameName(''), null);
  });

  it('normalizes whitespace', () => {
    assert.equal(parseGameName('  Secret Valentine  '), 'Secret Valentine');
  });

  it('rejects names shorter than 1 character', () => {
    assert.throws(() => parseGameName('   '), { code: 'INVALID_INPUT' });
  });

  it('accepts up to 40 characters', () => {
    const name = 'x'.repeat(40);
    assert.equal(parseGameName(name), name);
  });

  it('rejects over 40 characters', () => {
    assert.throws(() => parseGameName('x'.repeat(41)), { code: 'INVALID_INPUT' });
  });

  it('rejects non-string input', () => {
    assert.throws(() => parseGameName(123), { code: 'INVALID_INPUT' });
  });
});

describe('parseTheme', () => {
  it('returns null for blank input', () => {
    assert.equal(parseTheme(undefined), null);
    assert.equal(parseTheme(null), null);
    assert.equal(parseTheme(''), null);
  });

  it('returns id for known theme', () => {
    assert.equal(parseTheme('classic'), 'classic');
    assert.equal(parseTheme('frost'), 'frost');
  });

  it('rejects unknown theme id', () => {
    assert.throws(() => parseTheme('nonexistent'), { code: 'INVALID_INPUT' });
  });

  it('rejects non-string input', () => {
    assert.throws(() => parseTheme(123), { code: 'INVALID_INPUT' });
  });
});

describe('parseBanner', () => {
  it('returns null for blank input', () => {
    assert.equal(parseBanner(undefined), null);
    assert.equal(parseBanner(null), null);
    assert.equal(parseBanner(''), null);
  });

  it('accepts valid banner names', () => {
    assert.equal(parseBanner('santa.png'), 'santa.png');
    assert.equal(parseBanner('tree-2.jpg'), 'tree-2.jpg');
    assert.equal(parseBanner('snow_1.webp'), 'snow_1.webp');
    assert.equal(parseBanner('Banner.JPEG'), 'Banner.JPEG');
  });

  it('rejects bad banner name with UNKNOWN_BANNER', () => {
    assert.throws(() => parseBanner('invalid'), { code: 'UNKNOWN_BANNER' });
    assert.throws(() => parseBanner('../evil.png'), { code: 'UNKNOWN_BANNER' });
    assert.throws(() => parseBanner('.hidden.png'), { code: 'UNKNOWN_BANNER' });
    assert.throws(() => parseBanner('a'.repeat(65) + '.png'), { code: 'UNKNOWN_BANNER' });
  });

  it('rejects non-string input', () => {
    assert.throws(() => parseBanner(123), { code: 'UNKNOWN_BANNER' });
  });
});

describe('parseGiftText', () => {
  it('keeps line breaks', () => {
    assert.equal(parseGiftText('line one\nline two'), 'line one\nline two');
  });

  it('converts \\r\\n to \\n', () => {
    assert.equal(parseGiftText('line one\r\nline two'), 'line one\nline two');
  });

  it('removes trailing spaces per line', () => {
    assert.equal(parseGiftText('line one  \nline two  '), 'line one\nline two');
  });

  it('collapses 3+ newlines into one blank line', () => {
    assert.equal(parseGiftText('a\n\n\n\nb'), 'a\n\nb');
  });

  it('converts tab to two spaces', () => {
    assert.equal(parseGiftText('a\tb'), 'a  b');
  });

  it('trims leading and trailing blank lines', () => {
    assert.equal(parseGiftText('\n\ntext\n\n'), 'text');
  });

  it('rejects control character \\u0001', () => {
    assert.throws(() => parseGiftText('text\u0001'), { code: 'INVALID_INPUT' });
  });

  it('rejects zero-width space U+200B', () => {
    assert.throws(() => parseGiftText('text​'), { code: 'INVALID_INPUT' });
  });

  it('rejects whitespace-only', () => {
    assert.throws(() => parseGiftText('   '), { code: 'INVALID_INPUT' });
  });

  // the newline sits in the middle: a trailing one would be trimmed away
  it('accepts 800 characters with newlines counting as one', () => {
    const text = 'x'.repeat(400) + '\n' + 'x'.repeat(399);
    assert.equal(parseGiftText(text), text);
  });

  it('rejects 801 characters with newlines counting as one', () => {
    assert.throws(() => parseGiftText('x'.repeat(400) + '\n' + 'x'.repeat(400)), { code: 'INVALID_INPUT' });
  });

  it('rejects empty string', () => {
    assert.throws(() => parseGiftText(''), { code: 'INVALID_INPUT' });
  });

  it('rejects non-string input', () => {
    assert.throws(() => parseGiftText(123), { code: 'INVALID_INPUT' });
  });
});

describe('parseOptionalGiftText', () => {
  it('returns null for undefined', () => {
    assert.equal(parseOptionalGiftText(undefined), null);
  });

  it('returns null for null', () => {
    assert.equal(parseOptionalGiftText(null), null);
  });

  it('returns null for empty string', () => {
    assert.equal(parseOptionalGiftText(''), null);
  });

  it('returns null for whitespace-only string', () => {
    assert.equal(parseOptionalGiftText('   '), null);
    assert.equal(parseOptionalGiftText('\n\n'), null);
    assert.equal(parseOptionalGiftText('  \n  \n  '), null);
  });

  it('returns parseGiftText result for normal text', () => {
    const text = 'Here is a gift\nwith multiple lines';
    const result = parseOptionalGiftText(text);
    assert.equal(result, text);
  });

  it('keeps line breaks in result', () => {
    const result = parseOptionalGiftText('line one\nline two\nline three');
    assert.equal(result, 'line one\nline two\nline three');
  });

  it('throws INVALID_INPUT for text over 800 characters', () => {
    const longText = 'x'.repeat(801);
    assert.throws(() => parseOptionalGiftText(longText), { code: 'INVALID_INPUT' });
  });

  it('throws INVALID_INPUT for text with control characters', () => {
    assert.throws(() => parseOptionalGiftText('gift\x00text'), { code: 'INVALID_INPUT' });
    assert.throws(() => parseOptionalGiftText('gift\x01text'), { code: 'INVALID_INPUT' });
  });

  it('throws INVALID_INPUT for non-string non-blank value', () => {
    assert.throws(() => parseOptionalGiftText(123), { code: 'INVALID_INPUT' });
    assert.throws(() => parseOptionalGiftText(true), { code: 'INVALID_INPUT' });
    assert.throws(() => parseOptionalGiftText({}), { code: 'INVALID_INPUT' });
  });
});

describe('parseJoinBody', () => {
  it('parses name and funFact', () => {
    const result = parseJoinBody({ name: 'Alice', funFact: 'loves cats' });
    assert.equal(result.name, 'Alice');
    assert.equal(result.nameKey, 'alice');
    assert.equal(result.funFact, 'loves cats');
  });

  it('defaults funFact to empty string', () => {
    const result = parseJoinBody({ name: 'Bob' });
    assert.equal(result.funFact, '');
  });

  it('rejects non-object body', () => {
    assert.throws(() => parseJoinBody(null), { code: 'INVALID_INPUT' });
    assert.throws(() => parseJoinBody('string'), { code: 'INVALID_INPUT' });
    assert.throws(() => parseJoinBody([]), { code: 'INVALID_INPUT' });
  });

  it('propagates validation errors from parseName', () => {
    assert.throws(() => parseJoinBody({ name: '' }), { code: 'INVALID_INPUT' });
  });
});

describe('parseEventBody', () => {
  it('parses all event fields with defaults to null', () => {
    const result = parseEventBody({});
    assert.equal(result.name, null);
    assert.equal(result.game, null);
    assert.equal(result.theme, null);
    assert.equal(result.banner, null);
  });

  it('parses eventName field to name', () => {
    const result = parseEventBody({ eventName: 'Office Party' });
    assert.equal(result.name, 'Office Party');
  });

  it('parses gameName field to game', () => {
    const result = parseEventBody({ gameName: 'Secret Valentine' });
    assert.equal(result.game, 'Secret Valentine');
  });

  it('parses theme and banner', () => {
    const result = parseEventBody({ theme: 'classic', banner: 'tree.png' });
    assert.equal(result.theme, 'classic');
    assert.equal(result.banner, 'tree.png');
  });

  it('rejects non-object body', () => {
    assert.throws(() => parseEventBody(null), { code: 'INVALID_INPUT' });
    assert.throws(() => parseEventBody('string'), { code: 'INVALID_INPUT' });
    assert.throws(() => parseEventBody([]), { code: 'INVALID_INPUT' });
    assert.throws(() => parseEventBody(123), { code: 'INVALID_INPUT' });
  });

  it('propagates validation errors from parseGameName', () => {
    assert.throws(() => parseEventBody({ gameName: 'x'.repeat(41) }), { code: 'INVALID_INPUT' });
  });

  it('propagates validation errors from parseTheme', () => {
    assert.throws(() => parseEventBody({ theme: 'invalid' }), { code: 'INVALID_INPUT' });
  });

  it('propagates validation errors from parseBanner', () => {
    assert.throws(() => parseEventBody({ banner: 'bad' }), { code: 'UNKNOWN_BANNER' });
  });
});

describe('parseCreateBody', () => {
  it('defaults participate to true', () => {
    const result = parseCreateBody({ name: 'Host' });
    assert.equal(result.participate, true);
    assert.equal(result.name, 'Host');
  });

  it('parses participate false without name fields', () => {
    const result = parseCreateBody({ participate: false });
    assert.equal(result.participate, false);
    assert.equal(result.name, undefined);
    assert.equal(result.nameKey, undefined);
    assert.equal(result.funFact, undefined);
  });

  it('rejects non-boolean participate', () => {
    assert.throws(() => parseCreateBody({ participate: 'yes' }), { code: 'INVALID_INPUT' });
    assert.throws(() => parseCreateBody({ participate: 1 }), { code: 'INVALID_INPUT' });
  });

  it('passes through event fields or null', () => {
    const result = parseCreateBody({ name: 'Host', eventName: 'Party', gameName: 'Secret Valentine', theme: 'classic', banner: 'tree.png' });
    assert.equal(result.event.name, 'Party');
    assert.equal(result.event.game, 'Secret Valentine');
    assert.equal(result.event.theme, 'classic');
    assert.equal(result.event.banner, 'tree.png');
  });

  it('defaults event fields to null', () => {
    const result = parseCreateBody({ name: 'Host' });
    assert.equal(result.event.name, null);
    assert.equal(result.event.game, null);
    assert.equal(result.event.theme, null);
    assert.equal(result.event.banner, null);
  });

  it('rejects bad event fields', () => {
    assert.throws(() => parseCreateBody({ name: 'Host', theme: 'invalid' }), { code: 'INVALID_INPUT' });
    assert.throws(() => parseCreateBody({ name: 'Host', banner: 'bad' }), { code: 'UNKNOWN_BANNER' });
  });

  it('rejects non-object body', () => {
    assert.throws(() => parseCreateBody(null), { code: 'INVALID_INPUT' });
    assert.throws(() => parseCreateBody([]), { code: 'INVALID_INPUT' });
  });
});

describe('BANNER_NAME regex', () => {
  it('matches valid names', () => {
    assert.ok(BANNER_NAME.test('a.png'));
    assert.ok(BANNER_NAME.test('Banner-2.jpg'));
    assert.ok(BANNER_NAME.test('tree_1.webp'));
    assert.ok(BANNER_NAME.test('x'.repeat(63) + '.jpeg'));
  });

  it('rejects invalid names', () => {
    assert.ok(!BANNER_NAME.test('.hidden.png'));
    assert.ok(!BANNER_NAME.test('../evil.png'));
    assert.ok(!BANNER_NAME.test('no-extension'));
    assert.ok(!BANNER_NAME.test('x'.repeat(65) + '.png'));
  });
});

describe('parseDeadline', () => {
  const now = 1_000_000;
  const YEAR = 366 * 86_400_000;

  it('returns a future instant up to a year ahead', () => {
    assert.equal(parseDeadline(now + 1, { now }), now + 1);
    assert.equal(parseDeadline(now + YEAR, { now }), now + YEAR);
  });

  it('rejects now and the past', () => {
    assert.throws(() => parseDeadline(now, { now }), { code: 'INVALID_INPUT', message: 'The deadline must be in the future.' });
    assert.throws(() => parseDeadline(now - 1, { now }), { code: 'INVALID_INPUT' });
  });

  it('rejects more than a year ahead', () => {
    assert.throws(() => parseDeadline(now + YEAR + 1, { now }), { code: 'INVALID_INPUT', message: 'The deadline must be within a year.' });
  });

  it('rejects anything but a whole number of milliseconds', () => {
    for (const bad of [undefined, null, '1700000000000', now + 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 2, {}, []]) {
      assert.throws(() => parseDeadline(bad, { now }), { code: 'INVALID_INPUT', message: 'Pick a date and time for the deadline.' }, String(bad));
    }
  });
});
