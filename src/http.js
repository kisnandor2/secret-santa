// Express app: routes, security headers, static — see plan-impl.md §9
import net from 'node:net';
import path from 'node:path';
import express from 'express';
import { AppError, fail } from './errors.js';
import { THEMES } from './themes.js';
import { normalizeCode, parseCreateBody, parseJoinBody } from './validate.js';

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "worker-src 'self' blob:", // canvas-confetti may render in a blob worker
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

const LOOPBACK = Object.freeze(['127.0.0.1', '::1']);

// sockets on dual-stack listeners report IPv4 clients as ::ffff:a.b.c.d
const normalizeAddress = (address) => (address ?? '').replace(/^::ffff:/i, '').toLowerCase();

/** Hosting is open to localhost and the configured addresses only. Checked on every request. */
export function createHostGate(allowedIps) {
  const allowed = new Set([...LOOPBACK, ...allowedIps]);
  return (address) => address != null && allowed.has(normalizeAddress(address));
}

/**
 * The address a request really comes from. Only a connection from a trusted proxy (the
 * Cloudflare tunnel's connector) may name the client in CF-Connecting-IP; anyone else's
 * header is ignored, so it can't be spoofed by talking to the port directly. A proxied
 * request without a valid header resolves to null, which no gate allows.
 */
export function createClientAddress(trustedProxies = []) {
  const trusted = new Set(trustedProxies.map(normalizeAddress));
  return (req) => {
    const peer = normalizeAddress(req.socket.remoteAddress);
    if (!trusted.has(peer)) return peer;
    const header = req.headers['cf-connecting-ip'];
    return typeof header === 'string' && net.isIP(header.trim()) !== 0 ? normalizeAddress(header.trim()) : null;
  };
}

export function createHttpApp({
  store, publicDir, log, banners, persistence = null, canHostFrom = () => false,
  clientAddress = (req) => req.socket.remoteAddress,
}) {
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    next();
  });

  app.get('/healthz', (req, res) => res.json({ ok: true, sessions: store.size() }));

  const api = express.Router();
  api.use(express.json({ limit: '2kb', strict: true }));
  api.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  api.get('/capabilities', (req, res) => res.json({ canHost: canHostFrom(clientAddress(req)) }));

  api.get('/decorations', (req, res) => res.json({
    themes: THEMES,
    banners: banners.list().map((b) => b.name),
  }));

  api.get('/banners/:name', (req, res) => {
    const banner = banners.resolve(req.params.name);
    if (!banner) fail('NOT_FOUND', 'No such banner.');
    res.sendFile(path.resolve(banner.path), { headers: { 'Cache-Control': 'public, max-age=3600' } });
  });

  api.post('/sessions', (req, res) => {
    if (!canHostFrom(clientAddress(req))) fail('HOST_NOT_ALLOWED');
    const parsed = parseCreateBody(req.body);
    if (parsed.event.banner !== null && !banners.resolve(parsed.event.banner)) fail('UNKNOWN_BANNER');
    const out = store.createSession(parsed);
    log.info('session_created', { code: out.code, hostParticipates: out.participantId !== null });
    res.status(201).json(out);
  });

  api.post('/sessions/:code/join', (req, res) => {
    const code = normalizeCode(req.params.code);
    const out = store.join(code, parseJoinBody(req.body));
    log.info('participant_joined', { code });
    res.status(201).json({ code, ...out });
  });

  // one token -> one gift, never a participant list; a live session's gift only travels over the websocket
  api.get('/sessions/:code/result', (req, res) => {
    const code = normalizeCode(req.params.code);
    const result = persistence?.getArchivedResult(code, req.query.token) ?? null;
    if (!result) fail('NOT_FOUND', 'No gift found for that session and token.');
    res.json(result);
  });

  api.use((req, res) => res.status(404).json({ error: 'NOT_FOUND', message: 'Unknown API endpoint.' }));
  app.use('/api', api);

  app.use(express.static(publicDir, { index: 'index.html', etag: true, maxAge: 0 }));

  // SPA fallback: deep links like /?s=CODE or /anything render the app
  const indexFile = path.join(publicDir, 'index.html');
  app.use((req, res, next) => (req.method === 'GET' ? res.sendFile(indexFile) : next()));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof AppError) {
      return res.status(err.status).json({ error: err.code, message: err.message });
    }
    if (err.status === 404) { // sendFile on a banner removed between listing and serving
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Not found.' });
    }
    if (err.status >= 400 && err.status < 500) { // body-parser (bad JSON, too large), bad URL encoding, etc.
      return res.status(400).json({ error: 'INVALID_INPUT', message: 'Request body must be valid JSON under 2 kB.' });
    }
    log.error('http_error', { err });
    res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong.' });
  });

  return app;
}
