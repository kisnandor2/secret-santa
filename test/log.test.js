import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, silentLog } from '../src/log.js';

describe('createLogger levels and threshold', () => {
  it('respects the log level threshold', () => {
    const lines = [];
    const log = createLogger('warn', (line) => lines.push(line));
    log.debug('d', {});
    log.info('i', {});
    log.warn('w', {});
    log.error('e', {});
    assert.equal(lines.length, 2);
    const events = lines.map((l) => JSON.parse(l).ev);
    assert.deepEqual(events, ['w', 'e']);
  });

  it('defaults to info level', () => {
    const lines = [];
    const log = createLogger(undefined, (line) => lines.push(line));
    log.debug('d', {});
    log.info('i', {});
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).ev, 'i');
  });

  it('outputs all levels at debug', () => {
    const lines = [];
    const log = createLogger('debug', (line) => lines.push(line));
    log.debug('d', {});
    log.info('i', {});
    log.warn('w', {});
    log.error('e', {});
    assert.equal(lines.length, 4);
  });
});

describe('createLogger blocked keys', () => {
  const blockedKeys = ['token', 'hostToken', 'name', 'funFact', 'assignedTo', 'assignedName', 'assignedFunFact', 'body', 'text'];

  for (const key of blockedKeys) {
    it(`never writes ${key}`, () => {
      const lines = [];
      const log = createLogger('info', (line) => lines.push(line));
      log.info('test_event', { [key]: 'secret_value', safe: 'ok' });
      const out = JSON.parse(lines[0]);
      assert.equal(out[key], undefined);
      assert.equal(out.safe, 'ok');
    });
  }
});

describe('createLogger err field', () => {
  it('converts Error to message and stack', () => {
    const lines = [];
    const log = createLogger('info', (line) => lines.push(line));
    const err = new Error('Something broke');
    log.error('failure', { err, other: 'data' });
    const out = JSON.parse(lines[0]);
    assert.equal(out.message, 'Something broke');
    assert.ok(out.stack.includes('Error: Something broke'));
    assert.equal(out.other, 'data');
    assert.equal(out.err, undefined);
  });

  it('converts non-Error err to message string', () => {
    const lines = [];
    const log = createLogger('info', (line) => lines.push(line));
    log.error('failure', { err: 'plain string error' });
    const out = JSON.parse(lines[0]);
    assert.equal(out.message, 'plain string error');
    assert.equal(out.stack, undefined);
  });
});

describe('createLogger reserved keys', () => {
  it('does not overwrite t, lvl, or ev', () => {
    const lines = [];
    const log = createLogger('info', (line) => lines.push(line));
    log.info('real_event', { t: 'fake_time', lvl: 'fake_level', ev: 'fake_event', data: 'ok' });
    const out = JSON.parse(lines[0]);
    assert.ok(out.t.includes('T'));
    assert.equal(out.lvl, 'info');
    assert.equal(out.ev, 'real_event');
    assert.equal(out.data, 'ok');
  });
});

describe('createLogger output format', () => {
  it('writes JSON with t, lvl, ev and fields', () => {
    const lines = [];
    const log = createLogger('info', (line) => lines.push(line));
    log.info('test_event', { foo: 'bar', num: 42 });
    const out = JSON.parse(lines[0]);
    assert.ok(out.t);
    assert.equal(out.lvl, 'info');
    assert.equal(out.ev, 'test_event');
    assert.equal(out.foo, 'bar');
    assert.equal(out.num, 42);
  });

  it('handles no fields', () => {
    const lines = [];
    const log = createLogger('info', (line) => lines.push(line));
    log.info('test_event');
    const out = JSON.parse(lines[0]);
    assert.ok(out.t);
    assert.equal(out.lvl, 'info');
    assert.equal(out.ev, 'test_event');
  });
});

describe('silentLog', () => {
  it('has no-op methods for all levels', () => {
    assert.doesNotThrow(() => {
      silentLog.debug('x', {});
      silentLog.info('x', {});
      silentLog.warn('x', {});
      silentLog.error('x', {});
    });
  });

  it('is frozen', () => {
    assert.throws(() => { silentLog.debug = () => {}; });
  });
});
