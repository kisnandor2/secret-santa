import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { shuffle, assign } from '../src/draw.js';
import { seededRandomInt } from './helpers/rng.js';

describe('shuffle', () => {
  it('returns a permutation without mutating input', () => {
    const original = [1, 2, 3, 4, 5];
    const copy = [...original];
    const result = shuffle(original, seededRandomInt(42));
    assert.deepEqual(original, copy);
    assert.equal(result.length, original.length);
    for (const item of original) {
      assert.ok(result.includes(item));
    }
  });

  it('uses the injected randomInt', () => {
    const calls = [];
    const fakeRandom = (max) => { calls.push(max); return 0; };
    shuffle([1, 2, 3, 4], fakeRandom);
    assert.deepEqual(calls, [4, 3, 2]);
  });

  it('produces different permutations with different seeds', () => {
    const items = ['a', 'b', 'c', 'd', 'e'];
    const r1 = shuffle(items, seededRandomInt(1));
    const r2 = shuffle(items, seededRandomInt(2));
    assert.notDeepEqual(r1, r2);
  });

  it('handles single element', () => {
    const result = shuffle(['x'], seededRandomInt(42));
    assert.deepEqual(result, ['x']);
  });

  it('handles empty array', () => {
    const result = shuffle([], seededRandomInt(42));
    assert.deepEqual(result, []);
  });
});

describe('assign', () => {
  it('throws RangeError for fewer than 2 ids', () => {
    assert.throws(() => assign([], seededRandomInt(1)), RangeError);
    assert.throws(() => assign(['a'], seededRandomInt(1)), RangeError);
  });

  it('returns a single cycle covering every id exactly once', () => {
    const ids = ['alice', 'bob', 'carol', 'dave'];
    const assignments = assign(ids, seededRandomInt(42));
    assert.equal(assignments.size, ids.length);
    const givers = new Set(assignments.keys());
    const receivers = new Set(assignments.values());
    assert.deepEqual(givers, new Set(ids));
    assert.deepEqual(receivers, new Set(ids));
  });

  it('nobody gives to themselves', () => {
    const ids = ['alice', 'bob', 'carol'];
    const assignments = assign(ids, seededRandomInt(100));
    for (const [giver, receiver] of assignments) {
      assert.notEqual(giver, receiver);
    }
  });

  it('forms a single cycle', () => {
    const ids = ['a', 'b', 'c', 'd'];
    const assignments = assign(ids, seededRandomInt(7));
    const visited = new Set();
    let current = ids[0];
    for (let i = 0; i < ids.length; i++) {
      visited.add(current);
      current = assignments.get(current);
    }
    assert.equal(visited.size, ids.length);
    assert.equal(current, ids[0]);
  });

  it('is deterministic with seededRandomInt', () => {
    const ids = ['alice', 'bob', 'carol', 'dave', 'eve'];
    const a1 = assign(ids, seededRandomInt(999));
    const a2 = assign(ids, seededRandomInt(999));
    assert.deepEqual([...a1.entries()], [...a2.entries()]);
  });

  it('produces different assignments with different seeds', () => {
    const ids = ['alice', 'bob', 'carol'];
    const a1 = assign(ids, seededRandomInt(1));
    const a2 = assign(ids, seededRandomInt(2));
    assert.notDeepEqual([...a1.entries()], [...a2.entries()]);
  });

  it('works with exactly 2 ids', () => {
    const assignments = assign(['x', 'y'], seededRandomInt(5));
    assert.equal(assignments.get('x'), 'y');
    assert.equal(assignments.get('y'), 'x');
  });
});
