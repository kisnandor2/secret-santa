// Server settings: defaults plus the JSON config file — see plan-impl.md §3
import fs from 'node:fs';
import net from 'node:net';

export const DEFAULT_CONFIG_FILE = 'config/santa.json';

const LEVELS = ['debug', 'info', 'warn', 'error'];

const DEFAULTS = Object.freeze({
  PORT: 3000,
  LOG_LEVEL: 'info',
  MAX_SESSIONS: 20,
  MAX_PARTICIPANTS: 50,
  ALLOWED_HOST_IPS: Object.freeze([]),
  TRUSTED_PROXY_IPS: Object.freeze([]),
  DB_PATH: 'data/sessions.db',
  BANNER_DIR: null,
  // internal timings, not configurable through the file
  HEARTBEAT_MS: 30000,
  AUTH_TIMEOUT_MS: 5000,
});

/** Built-in settings, used where the config file is silent: a local data/sessions.db, no banners, nobody else may host. */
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

const ipList = (v, key) => {
  if (!Array.isArray(v) || !v.every((ip) => typeof ip === 'string' && net.isIP(ip) !== 0)) {
    invalid(key, 'must be a list of IP addresses, like ["203.0.113.7"]');
  }
  return Object.freeze([...new Set(v.map((ip) => ip.toLowerCase()))]);
};

const oneOf = (values) => (v, key) => {
  if (!values.includes(v)) invalid(key, `must be one of ${values.join(', ')}`);
  return v;
};

// section -> setting -> [config key, parse]; every setting is optional and falls back to DEFAULTS
const SCHEMA = {
  server: {
    port: ['PORT', integer(0, 65535)],
    logLevel: ['LOG_LEVEL', oneOf(LEVELS)],
  },
  limits: {
    maxSessions: ['MAX_SESSIONS', integer(1, Infinity)],
    maxParticipants: ['MAX_PARTICIPANTS', integer(3, 1000)],
  },
  hosting: {
    allowedIps: ['ALLOWED_HOST_IPS', ipList],
    // connections from these may name the real client in CF-Connecting-IP (the Cloudflare tunnel)
    trustedProxies: ['TRUSTED_PROXY_IPS', ipList],
  },
  storage: {
    dbPath: ['DB_PATH', text],
    bannerDir: ['BANNER_DIR', text],
  },
};

function section(raw, name) {
  const value = raw[name];
  if (value === undefined) return {};
  if (!isPlainObject(value)) invalid(name, 'must be an object');
  return value;
}

function rejectUnknown(obj, known, prefix) {
  for (const key of Object.keys(obj)) {
    if (!Object.hasOwn(known, key)) invalid(prefix ? `${prefix}.${key}` : key, 'is not a known setting');
  }
}

/**
 * Validates a parsed config file against the schema and maps it onto the flat
 * config keys the app uses. Unknown keys and wrong types throw, naming the offending key.
 */
export function parseConfig(raw) {
  if (!isPlainObject(raw)) throw new Error('Invalid config: the file must contain a JSON object');
  rejectUnknown(raw, SCHEMA, '');
  const cfg = { ...DEFAULTS };
  for (const [name, settings] of Object.entries(SCHEMA)) {
    const values = section(raw, name);
    rejectUnknown(values, settings, name);
    for (const [setting, [key, parse]] of Object.entries(settings)) {
      if (values[setting] !== undefined) cfg[key] = parse(values[setting], `${name}.${setting}`);
    }
  }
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
