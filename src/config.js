// Server settings: defaults plus the JSON config file — see plan-impl.md §3
import fs from 'node:fs';

export const DEFAULT_CONFIG_FILE = 'config/santa.json';

const LEVELS = ['debug', 'info', 'warn', 'error'];

const DEFAULTS = Object.freeze({
  PORT: 3000,
  PUBLIC_URL: null,
  LOG_LEVEL: 'info',
  MAX_SESSIONS: 20,
  MAX_PARTICIPANTS: 50,
  MAX_EVENT_DAYS: 60,
  DB_PATH: null,
  BANNER_DIR: null,
  SMTP: null,
  // internal timings, not configurable through the file
  HEARTBEAT_MS: 30000,
  AUTH_TIMEOUT_MS: 5000,
});

/** Defaults for tests and local development: no persistence, no banners, no mail. */
export const defaultConfig = () => DEFAULTS;

const invalid = (key, rule) => { throw new Error(`Invalid config: ${key} ${rule}`); };
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const integer = (min, max) => (v, key) => {
  if (!Number.isSafeInteger(v) || v < min || v > max) {
    invalid(key, max === Infinity ? `must be an integer >= ${min}` : `must be an integer from ${min} to ${max}`);
  }
  return v;
};

const text = (v, key) => {
  if (typeof v !== 'string' || v.trim() === '' || /[\r\n]/.test(v)) invalid(key, 'must be a non-empty single-line string');
  return v;
};

const bool = (v, key) => {
  if (typeof v !== 'boolean') invalid(key, 'must be true or false');
  return v;
};

const oneOf = (values) => (v, key) => {
  if (!values.includes(v)) invalid(key, `must be one of ${values.join(', ')}`);
  return v;
};

// Links in emails are built from this, never from a request's Host header.
const origin = (v, key) => {
  let url = null;
  try { url = new URL(text(v, key)); } catch { /* reported below */ }
  const bare = url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
    && url.pathname === '/' && !url.search && !url.hash;
  if (!bare) invalid(key, 'must be an http(s) origin like https://santa.example.com, without a path');
  return url.origin;
};

// section -> setting -> [config key, parse, required]
const SCHEMA = {
  server: {
    port: ['PORT', integer(0, 65535), false],
    publicUrl: ['PUBLIC_URL', origin, true],
    logLevel: ['LOG_LEVEL', oneOf(LEVELS), false],
  },
  limits: {
    maxSessions: ['MAX_SESSIONS', integer(1, Infinity), false],
    maxParticipants: ['MAX_PARTICIPANTS', integer(3, 1000), false],
    maxEventDays: ['MAX_EVENT_DAYS', integer(1, 366), false],
  },
  storage: {
    dbPath: ['DB_PATH', text, false],
    bannerDir: ['BANNER_DIR', text, false],
  },
};

const SMTP_SCHEMA = {
  host: [text, true],
  port: [integer(1, 65535), false, 587],
  secure: [bool, false, false],
  user: [text, false, null],
  pass: [text, false, null],
  from: [text, true],
};

function section(raw, name, required) {
  const value = raw[name];
  if (value === undefined) {
    if (required) invalid(name, 'is required');
    return {};
  }
  if (!isPlainObject(value)) invalid(name, 'must be an object');
  return value;
}

function rejectUnknown(obj, known, prefix) {
  for (const key of Object.keys(obj)) {
    if (!Object.hasOwn(known, key)) invalid(prefix ? `${prefix}.${key}` : key, 'is not a known setting');
  }
}

function parseSmtp(raw) {
  rejectUnknown(raw, SMTP_SCHEMA, 'smtp');
  const smtp = {};
  for (const [name, [parse, required, dflt]] of Object.entries(SMTP_SCHEMA)) {
    const key = `smtp.${name}`;
    if (raw[name] === undefined) {
      if (required) invalid(key, 'is required');
      smtp[name] = dflt;
    } else {
      smtp[name] = parse(raw[name], key);
    }
  }
  if ((smtp.user === null) !== (smtp.pass === null)) invalid('smtp.user', 'and smtp.pass must be set together');
  return Object.freeze(smtp);
}

/**
 * Validates a parsed config file against the schema and maps it onto the flat
 * config keys the app uses. Unknown keys, wrong types and missing required
 * settings throw, naming the offending key.
 */
export function parseConfig(raw) {
  if (!isPlainObject(raw)) throw new Error('Invalid config: the file must contain a JSON object');
  rejectUnknown(raw, { ...SCHEMA, smtp: null }, '');
  const cfg = { ...DEFAULTS };
  for (const [name, settings] of Object.entries(SCHEMA)) {
    const values = section(raw, name, Object.values(settings).some(([, , required]) => required));
    rejectUnknown(values, settings, name);
    for (const [setting, [key, parse, required]] of Object.entries(settings)) {
      const path = `${name}.${setting}`;
      if (values[setting] === undefined) {
        if (required) invalid(path, 'is required');
      } else {
        cfg[key] = parse(values[setting], path);
      }
    }
  }
  cfg.SMTP = parseSmtp(section(raw, 'smtp', true));
  return Object.freeze(cfg);
}

export function readConfigFile(path, readFile = fs.readFileSync) {
  let source;
  try {
    source = readFile(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error(`Config file not found: ${path}`, { cause: err });
    throw new Error(`Cannot read config file ${path}: ${err.message}`, { cause: err });
  }
  let raw;
  try {
    raw = JSON.parse(source);
  } catch (err) {
    throw new Error(`Config file ${path} is not valid JSON: ${err.message}`, { cause: err });
  }
  return parseConfig(raw);
}

/** The process config: the file named by CONFIG_FILE, or config/santa.json. */
export const loadConfig = (env = process.env, readFile = fs.readFileSync) =>
  readConfigFile(env.CONFIG_FILE || DEFAULT_CONFIG_FILE, readFile);
