import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig, parseConfig, readConfigFile, loadConfig, DEFAULT_CONFIG_FILE } from '../src/config.js';
import net from 'node:net';

describe('defaultConfig', () => {
  it('returns default values', () => {
    const cfg = defaultConfig();
    assert.equal(cfg.PORT, 3000);
    assert.equal(cfg.LOG_LEVEL, 'info');
    assert.equal(cfg.MAX_SESSIONS, 20);
    assert.equal(cfg.MAX_PARTICIPANTS, 50);
    assert.deepEqual(cfg.ALLOWED_HOST_IPS, []);
    assert.equal(cfg.DB_PATH, 'data/sessions.db');
    assert.equal(cfg.BANNER_DIR, null);
    assert.equal(cfg.HEARTBEAT_MS, 30000);
    assert.equal(cfg.AUTH_TIMEOUT_MS, 5000);
  });

  it('is frozen', () => {
    const cfg = defaultConfig();
    assert.throws(() => { cfg.PORT = 8080; });
  });
});

describe('parseConfig', () => {
  it('accepts empty object and uses defaults', () => {
    const cfg = parseConfig({});
    assert.equal(cfg.PORT, 3000);
    assert.equal(cfg.LOG_LEVEL, 'info');
    assert.equal(cfg.MAX_SESSIONS, 20);
  });

  it('maps server.port to PORT', () => {
    const cfg = parseConfig({ server: { port: 8080 } });
    assert.equal(cfg.PORT, 8080);
  });

  it('maps server.logLevel to LOG_LEVEL', () => {
    const cfg = parseConfig({ server: { logLevel: 'debug' } });
    assert.equal(cfg.LOG_LEVEL, 'debug');
  });

  it('maps limits.maxSessions to MAX_SESSIONS', () => {
    const cfg = parseConfig({ limits: { maxSessions: 10 } });
    assert.equal(cfg.MAX_SESSIONS, 10);
  });

  it('maps limits.maxParticipants to MAX_PARTICIPANTS', () => {
    const cfg = parseConfig({ limits: { maxParticipants: 100 } });
    assert.equal(cfg.MAX_PARTICIPANTS, 100);
  });

  it('maps hosting.allowedIps to ALLOWED_HOST_IPS', () => {
    const cfg = parseConfig({ hosting: { allowedIps: ['127.0.0.1', '::1'] } });
    assert.deepEqual(cfg.ALLOWED_HOST_IPS, ['127.0.0.1', '::1']);
  });

  it('maps hosting.trustedProxies to TRUSTED_PROXY_IPS', () => {
    const cfg = parseConfig({ hosting: { trustedProxies: ['172.30.99.1'] } });
    assert.deepEqual(cfg.TRUSTED_PROXY_IPS, ['172.30.99.1']);
  });

  it('defaults TRUSTED_PROXY_IPS to none', () => {
    assert.deepEqual(parseConfig({}).TRUSTED_PROXY_IPS, []);
  });

  it('rejects a hosting.trustedProxies entry that is not an IP', () => {
    assert.throws(() => parseConfig({ hosting: { trustedProxies: ['localhost'] } }), /hosting.trustedProxies/);
  });

  it('maps storage.dbPath to DB_PATH', () => {
    const cfg = parseConfig({ storage: { dbPath: '/data/db.sqlite' } });
    assert.equal(cfg.DB_PATH, '/data/db.sqlite');
  });

  it('maps storage.bannerDir to BANNER_DIR', () => {
    const cfg = parseConfig({ storage: { bannerDir: '/banners' } });
    assert.equal(cfg.BANNER_DIR, '/banners');
  });

  it('rejects non-object input', () => {
    assert.throws(() => parseConfig(null), /JSON object/);
    assert.throws(() => parseConfig([]), /JSON object/);
    assert.throws(() => parseConfig('string'), /JSON object/);
  });

  it('rejects unknown top-level keys', () => {
    assert.throws(() => parseConfig({ unknown: 'value' }), /unknown is not a known setting/);
  });

  it('rejects unknown nested keys', () => {
    assert.throws(() => parseConfig({ server: { unknown: 1 } }), /server.unknown is not a known setting/);
    assert.throws(() => parseConfig({ limits: { unknown: 1 } }), /limits.unknown is not a known setting/);
  });

  it('rejects port outside 0-65535', () => {
    assert.throws(() => parseConfig({ server: { port: -1 } }), /server.port/);
    assert.throws(() => parseConfig({ server: { port: 65536 } }), /server.port/);
  });

  it('accepts port 0 and 65535', () => {
    assert.equal(parseConfig({ server: { port: 0 } }).PORT, 0);
    assert.equal(parseConfig({ server: { port: 65535 } }).PORT, 65535);
  });

  it('rejects non-integer port', () => {
    assert.throws(() => parseConfig({ server: { port: 3000.5 } }), /server.port/);
    assert.throws(() => parseConfig({ server: { port: '3000' } }), /server.port/);
  });

  it('rejects maxSessions less than 1', () => {
    assert.throws(() => parseConfig({ limits: { maxSessions: 0 } }), /limits.maxSessions/);
  });

  it('rejects maxParticipants outside 3-1000', () => {
    assert.throws(() => parseConfig({ limits: { maxParticipants: 2 } }), /limits.maxParticipants/);
    assert.throws(() => parseConfig({ limits: { maxParticipants: 1001 } }), /limits.maxParticipants/);
  });

  it('accepts maxParticipants 3 and 1000', () => {
    assert.equal(parseConfig({ limits: { maxParticipants: 3 } }).MAX_PARTICIPANTS, 3);
    assert.equal(parseConfig({ limits: { maxParticipants: 1000 } }).MAX_PARTICIPANTS, 1000);
  });

  it('rejects unknown logLevel', () => {
    assert.throws(() => parseConfig({ server: { logLevel: 'verbose' } }), /server.logLevel/);
  });

  it('accepts all known logLevels', () => {
    for (const level of ['debug', 'info', 'warn', 'error']) {
      assert.equal(parseConfig({ server: { logLevel: level } }).LOG_LEVEL, level);
    }
  });

  it('rejects empty or multi-line text settings', () => {
    assert.throws(() => parseConfig({ storage: { dbPath: '' } }), /storage.dbPath/);
    assert.throws(() => parseConfig({ storage: { dbPath: '   ' } }), /storage.dbPath/);
    assert.throws(() => parseConfig({ storage: { dbPath: 'a\nb' } }), /storage.dbPath/);
    assert.throws(() => parseConfig({ storage: { dbPath: 'a\rb' } }), /storage.dbPath/);
  });

  it('rejects non-string text settings', () => {
    assert.throws(() => parseConfig({ storage: { dbPath: 123 } }), /storage.dbPath/);
  });

  it('rejects non-array IP list', () => {
    assert.throws(() => parseConfig({ hosting: { allowedIps: '127.0.0.1' } }), /hosting.allowedIps/);
  });

  it('rejects IP list with non-string items', () => {
    assert.throws(() => parseConfig({ hosting: { allowedIps: [123] } }), /hosting.allowedIps/);
  });

  it('rejects IP list with non-IP strings', () => {
    assert.throws(() => parseConfig({ hosting: { allowedIps: ['not-an-ip'] } }), /hosting.allowedIps/);
  });

  it('lowercases and deduplicates IPs', () => {
    const cfg = parseConfig({ hosting: { allowedIps: ['127.0.0.1', '127.0.0.1', '::1', '::1'] } });
    assert.deepEqual(cfg.ALLOWED_HOST_IPS, ['127.0.0.1', '::1']);
  });

  it('result is frozen', () => {
    const cfg = parseConfig({});
    assert.throws(() => { cfg.PORT = 9000; });
  });

  it('ALLOWED_HOST_IPS is frozen', () => {
    const cfg = parseConfig({ hosting: { allowedIps: ['127.0.0.1'] } });
    assert.throws(() => { cfg.ALLOWED_HOST_IPS.push('::1'); });
  });
});

describe('readConfigFile', () => {
  it('calls readFile with path and utf8', () => {
    let seenPath, seenEnc;
    const cfg = readConfigFile('/test/path.json', (path, enc) => {
      seenPath = path;
      seenEnc = enc;
      return JSON.stringify({ server: { port: 8080 } });
    });
    assert.equal(seenPath, '/test/path.json');
    assert.equal(seenEnc, 'utf8');
    assert.equal(cfg.PORT, 8080);
  });

  it('throws for ENOENT with file path', () => {
    const readFile = () => {
      const err = new Error('not found');
      err.code = 'ENOENT';
      throw err;
    };
    assert.throws(() => readConfigFile('/missing.json', readFile), /Config file not found: \/missing\.json/);
  });

  it('throws for other read errors with cause', () => {
    const readFile = () => {
      const err = new Error('permission denied');
      err.code = 'EACCES';
      throw err;
    };
    assert.throws(() => readConfigFile('/bad.json', readFile), /Cannot read config file \/bad\.json: permission denied/);
  });

  it('throws for invalid JSON', () => {
    const readFile = () => '{ invalid json';
    assert.throws(() => readConfigFile('/bad.json', readFile), /Config file \/bad\.json is not valid JSON/);
  });

  it('propagates parseConfig errors', () => {
    const readFile = () => JSON.stringify({ unknown: 'key' });
    assert.throws(() => readConfigFile('/bad.json', readFile), /unknown is not a known setting/);
  });
});

describe('loadConfig', () => {
  it('uses CONFIG_FILE env var when set', () => {
    let seenPath;
    loadConfig({ CONFIG_FILE: '/custom/path.json' }, (path) => {
      seenPath = path;
      return JSON.stringify({});
    });
    assert.equal(seenPath, '/custom/path.json');
  });

  it('defaults to config/santa.json when CONFIG_FILE is unset', () => {
    let seenPath;
    loadConfig({}, (path) => {
      seenPath = path;
      return JSON.stringify({});
    });
    assert.equal(seenPath, DEFAULT_CONFIG_FILE);
  });

  it('defaults to config/santa.json when env is undefined', () => {
    let seenPath;
    loadConfig(undefined, (path) => {
      seenPath = path;
      return JSON.stringify({});
    });
    assert.equal(seenPath, DEFAULT_CONFIG_FILE);
  });
});
