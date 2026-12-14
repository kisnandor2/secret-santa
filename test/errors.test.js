import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AppError, ERR, fail } from '../src/errors.js';

describe('AppError', () => {
  it('carries code, message and status', () => {
    const err = new AppError('TEST_CODE', 'Test message', 418);
    assert.equal(err.code, 'TEST_CODE');
    assert.equal(err.message, 'Test message');
    assert.equal(err.status, 418);
    assert.ok(err instanceof Error);
  });
});

describe('fail', () => {
  it('throws AppError with catalogue message and status', () => {
    assert.throws(() => fail('NOT_FOUND'), (err) => {
      assert.ok(err instanceof AppError);
      assert.equal(err.code, 'NOT_FOUND');
      assert.equal(err.message, 'Session not found. Check the code.');
      assert.equal(err.status, 404);
      return true;
    });
  });

  it('uses explicit message when provided', () => {
    assert.throws(() => fail('NOT_FOUND', 'Custom message here'), (err) => {
      assert.ok(err instanceof AppError);
      assert.equal(err.code, 'NOT_FOUND');
      assert.equal(err.message, 'Custom message here');
      assert.equal(err.status, 404);
      return true;
    });
  });

  it('works with all catalogue codes', () => {
    for (const [code, { status, message }] of Object.entries(ERR)) {
      assert.throws(() => fail(code), (err) => {
        assert.ok(err instanceof AppError);
        assert.equal(err.code, code);
        assert.equal(err.message, message);
        assert.equal(err.status, status);
        return true;
      });
    }
  });
});
