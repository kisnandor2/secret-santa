import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultConfig, parseConfig, readConfigFile, loadConfig, DEFAULT_CONFIG_FILE,
} from '../src/config.js';

const minimal = () => ({
  server: { publicUrl: 'https://santa.example.com' },
  smtp: { host: 'smtp.example.com', from: 'Santa <santa@example.com>' },
});

const full = () => ({
  server: { port: 8080, publicUrl: 'https://santa.example.com', logLevel: 'debug' },
  limits: { maxSessions: 5, maxParticipants: 30, maxEventDays: 90 },
  storage: { dbPath: '/data/sessions.db', bannerDir: '/banners' },
  smtp: { host: 'smtp.example.com', port: 465, secure: true, user: 'u', pass: 'p', from: 'Santa <santa@example.com>' },
});

const with_ = (mutate) => { const raw = minimal(); mutate(raw); return raw; };
const rejects = (raw, key) => assert.throws(() => parseConfig(raw), (e) => e.message.includes(key), key);

describe('config', () => {
  it('defaults', () => {
    assert.deepEqual(defaultConfig(), {
      PORT: 3000, PUBLIC_URL: null, LOG_LEVEL: 'info', MAX_SESSIONS: 20, MAX_PARTICIPANTS: 50, MAX_EVENT_DAYS: 60,
      DB_PATH: null, BANNER_DIR: null, SMTP: null, HEARTBEAT_MS: 30000, AUTH_TIMEOUT_MS: 5000,
    });
    assert.ok(Object.isFrozen(defaultConfig()));
  });

  it('a minimal file keeps the defaults and fills in the SMTP defaults', () => {
    const cfg = parseConfig(minimal());
    assert.equal(cfg.PUBLIC_URL, 'https://santa.example.com');
    assert.equal(cfg.PORT, 3000);
    assert.equal(cfg.MAX_EVENT_DAYS, 60);
    assert.equal(cfg.DB_PATH, null);
    assert.deepEqual(cfg.SMTP, {
      host: 'smtp.example.com', port: 587, secure: false, user: null, pass: null, from: 'Santa <santa@example.com>',
    });
    assert.ok(Object.isFrozen(cfg));
    assert.ok(Object.isFrozen(cfg.SMTP));
  });

  it('a full file maps every setting onto its config key', () => {
    const cfg = parseConfig(full());
    assert.deepEqual({ ...cfg, SMTP: { ...cfg.SMTP } }, {
      PORT: 8080, PUBLIC_URL: 'https://santa.example.com', LOG_LEVEL: 'debug',
      MAX_SESSIONS: 5, MAX_PARTICIPANTS: 30, MAX_EVENT_DAYS: 90,
      DB_PATH: '/data/sessions.db', BANNER_DIR: '/banners',
      SMTP: { host: 'smtp.example.com', port: 465, secure: true, user: 'u', pass: 'p', from: 'Santa <santa@example.com>' },
      HEARTBEAT_MS: 30000, AUTH_TIMEOUT_MS: 5000,
    });
  });

  it('server.port may be 0', () => {
    assert.equal(parseConfig(with_((r) => { r.server.port = 0; })).PORT, 0);
  });

  it('publicUrl is normalized to its origin', () => {
    assert.equal(parseConfig(with_((r) => { r.server.publicUrl = 'HTTP://Santa.Example.com:8080/'; })).PUBLIC_URL,
      'http://santa.example.com:8080');
  });

  it('rejects a publicUrl that is not a bare http(s) origin', () => {
    for (const bad of ['santa.example.com', 'ftp://santa.example.com', 'https://santa.example.com/sub',
      'https://santa.example.com/?q=1', 'https://santa.example.com/#x', 'https://u:p@santa.example.com', '', 5]) {
      rejects(with_((r) => { r.server.publicUrl = bad; }), 'server.publicUrl');
    }
  });

  it('rejects a non-object file', () => {
    for (const bad of [null, [], 'x', 5]) assert.throws(() => parseConfig(bad), /JSON object/);
  });

  it('rejects unknown keys, naming them', () => {
    rejects(with_((r) => { r.extra = 1; }), 'extra is not a known setting');
    rejects(with_((r) => { r.server.prot = 1; }), 'server.prot is not a known setting');
    rejects(with_((r) => { r.limits = { maxSesions: 1 }; }), 'limits.maxSesions is not a known setting');
    rejects(with_((r) => { r.storage = { db: 'x' }; }), 'storage.db is not a known setting');
    rejects(with_((r) => { r.smtp.prot = 25; }), 'smtp.prot is not a known setting');
  });

  it('rejects missing required sections and settings', () => {
    rejects(with_((r) => { delete r.server; }), 'server is required');
    rejects(with_((r) => { delete r.server.publicUrl; }), 'server.publicUrl is required');
    rejects(with_((r) => { delete r.smtp; }), 'smtp is required');
    rejects(with_((r) => { delete r.smtp.host; }), 'smtp.host is required');
    rejects(with_((r) => { delete r.smtp.from; }), 'smtp.from is required');
  });

  it('rejects sections that are not objects', () => {
    for (const section of ['server', 'limits', 'storage', 'smtp']) {
      for (const bad of [null, [], 'x', 1]) rejects(with_((r) => { r[section] = bad; }), `${section} must be an object`);
    }
  });

  it('rejects out-of-range and non-integer numbers', () => {
    const cases = [
      ['server', 'port', [-1, 65536, 1.5, '80', null]],
      ['limits', 'maxSessions', [0, -1, 1.5, '5']],
      ['limits', 'maxParticipants', [2, 1001, 3.5]],
      ['limits', 'maxEventDays', [0, 367, 2.5]],
    ];
    for (const [section, key, bads] of cases) {
      for (const bad of bads) rejects(with_((r) => { r[section] = { ...r[section], [key]: bad }; }), `${section}.${key}`);
    }
    for (const bad of [0, 65536, 2.5, '587']) rejects(with_((r) => { r.smtp.port = bad; }), 'smtp.port');
  });

  it('accepts the range limits', () => {
    const cfg = parseConfig(with_((r) => {
      r.server.port = 65535;
      r.limits = { maxSessions: 1, maxParticipants: 3, maxEventDays: 366 };
      r.smtp.port = 1;
    }));
    assert.deepEqual([cfg.PORT, cfg.MAX_SESSIONS, cfg.MAX_PARTICIPANTS, cfg.MAX_EVENT_DAYS, cfg.SMTP.port],
      [65535, 1, 3, 366, 1]);
  });

  it('rejects an unknown log level', () => {
    for (const bad of ['verbose', '', 'INFO', 1]) rejects(with_((r) => { r.server.logLevel = bad; }), 'server.logLevel');
  });

  it('rejects empty, multi-line and non-string text settings', () => {
    const cases = [['storage', 'dbPath'], ['storage', 'bannerDir'], ['smtp', 'host'], ['smtp', 'from'], ['smtp', 'user']];
    for (const [section, key] of cases) {
      for (const bad of ['', '   ', 'a\nb', 'a\rb', 5, true]) {
        rejects(with_((r) => { r[section] = { ...r[section], [key]: bad }; if (key === 'user') r.smtp.pass = 'p'; }), `${section}.${key}`);
      }
    }
  });

  it('rejects a non-boolean smtp.secure', () => {
    for (const bad of ['true', 1, null]) rejects(with_((r) => { r.smtp.secure = bad; }), 'smtp.secure');
  });

  it('smtp.user and smtp.pass must be set together', () => {
    rejects(with_((r) => { r.smtp.user = 'u'; }), 'smtp.user and smtp.pass must be set together');
    rejects(with_((r) => { r.smtp.pass = 'p'; }), 'smtp.user and smtp.pass must be set together');
  });

  describe('readConfigFile', () => {
    it('parses the file contents', () => {
      const cfg = readConfigFile('/etc/santa.json', (path, enc) => {
        assert.equal(path, '/etc/santa.json');
        assert.equal(enc, 'utf8');
        return JSON.stringify(minimal());
      });
      assert.equal(cfg.PUBLIC_URL, 'https://santa.example.com');
    });

    it('a missing file names the path', () => {
      const enoent = () => { throw Object.assign(new Error('nope'), { code: 'ENOENT' }); };
      assert.throws(() => readConfigFile('/x/santa.json', enoent), /Config file not found: \/x\/santa\.json/);
    });

    it('an unreadable file names the path and the cause', () => {
      const eacces = () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); };
      assert.throws(() => readConfigFile('/x/santa.json', eacces), /Cannot read config file \/x\/santa\.json: permission denied/);
    });

    it('invalid JSON names the path', () => {
      assert.throws(() => readConfigFile('/x/santa.json', () => '{ "server": '), /Config file \/x\/santa\.json is not valid JSON/);
    });

    it('schema errors come through', () => {
      assert.throws(() => readConfigFile('/x/santa.json', () => '{}'), /server is required/);
    });

    it('reads from the real filesystem by default', () => {
      assert.throws(() => readConfigFile('/definitely/not/here/santa.json'), /Config file not found/);
    });
  });

  describe('loadConfig', () => {
    it('reads the file named by CONFIG_FILE', () => {
      let seen;
      loadConfig({ CONFIG_FILE: '/etc/santa.json' }, (path) => { seen = path; return JSON.stringify(minimal()); });
      assert.equal(seen, '/etc/santa.json');
    });

    it('falls back to config/santa.json when CONFIG_FILE is unset or empty', () => {
      for (const env of [{}, { CONFIG_FILE: '' }]) {
        let seen;
        loadConfig(env, (path) => { seen = path; return JSON.stringify(minimal()); });
        assert.equal(seen, DEFAULT_CONFIG_FILE);
      }
    });
  });
});
