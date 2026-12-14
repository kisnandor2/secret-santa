import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createCodeGen, WORDS, newToken, newId, tokenEquals } from '../src/codes.js';

describe('createCodeGen', () => {
  it('returns WORD-NNN format with injected randomInt', () => {
    let callCount = 0;
    const fakeRandom = (max) => {
      callCount++;
      if (max === WORDS.length) return 0;
      if (max === 900) return 42;
      throw new Error(`Unexpected max: ${max}`);
    };
    const gen = createCodeGen(fakeRandom);
    const code = gen();
    assert.equal(code, 'FROSTY-142');
    assert.equal(callCount, 2);
  });

  it('uses different words and numbers', () => {
    const fakeRandom = (max) => (max === WORDS.length ? 5 : 777);
    const gen = createCodeGen(fakeRandom);
    assert.equal(gen(), 'MISTLETOE-877');
  });

  it('defaults to crypto.randomInt', () => {
    const gen = createCodeGen();
    const code = gen();
    assert.match(code, /^[A-Z]+-\d{3}$/);
  });
});

describe('newToken', () => {
  it('returns 16 random bytes as base64url', () => {
    const token = newToken();
    assert.ok(typeof token === 'string');
    assert.match(token, /^[A-Za-z0-9_-]{22}$/);
  });

  it('produces different tokens on each call', () => {
    const tokens = new Set([newToken(), newToken(), newToken()]);
    assert.equal(tokens.size, 3);
  });
});

describe('newId', () => {
  it('returns a UUID', () => {
    const id = newId();
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('produces different ids on each call', () => {
    const ids = new Set([newId(), newId(), newId()]);
    assert.equal(ids.size, 3);
  });
});

describe('tokenEquals', () => {
  it('returns true for equal strings', () => {
    assert.equal(tokenEquals('abc', 'abc'), true);
    assert.equal(tokenEquals('xyz123', 'xyz123'), true);
  });

  it('returns false for different strings', () => {
    assert.equal(tokenEquals('abc', 'xyz'), false);
    assert.equal(tokenEquals('abc', 'abcd'), false);
  });

  it('returns false for different lengths', () => {
    assert.equal(tokenEquals('short', 'much-longer-string'), false);
  });

  it('returns false when either argument is not a string', () => {
    assert.equal(tokenEquals(null, 'abc'), false);
    assert.equal(tokenEquals('abc', null), false);
    assert.equal(tokenEquals(123, 'abc'), false);
    assert.equal(tokenEquals('abc', 123), false);
    assert.equal(tokenEquals({}, 'abc'), false);
    assert.equal(tokenEquals(undefined, 'abc'), false);
  });
});
