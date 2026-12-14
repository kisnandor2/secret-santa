// Express app: routes, security headers, static — see plan-impl.md §9
import net from 'node:net';
import path from 'node:path';
import express from 'express';
import { loadAssets } from './assets.js';
import { AppError, ERR, fail } from './errors.js';
import { MAX_IMAGE_BYTES, parseImage } from './images.js';
import { THEMES } from './themes.js';
import { normalizeCode, parseCreateBody, parseEventBody, parseJoinBody } from './validate.js';

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:", // blob: photos fetched with the token, then shown from memory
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
  clientAddress = (req) => req.socket.remoteAddress, assets = loadAssets({ publicDir }),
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

  // The look of a session before joining it; nothing about the people in it. An unknown or ended session
  // is a normal answer to a lookup, not an error: the join form only learns that there is nothing to show.
  api.get('/sessions/:code/public', (req, res) => {
    const code = normalizeCode(req.params.code);
    try {
      res.json(store.publicView(code));
    } catch (err) {
      if (err.code !== 'NOT_FOUND') throw err;
      res.json({ event: null, joinable: false });
    }
  });

  // the sessions overview: everything here is for the hosting addresses only
  const admin = express.Router();
  admin.use((req, res, next) => {
    if (!canHostFrom(clientAddress(req))) fail('HOST_NOT_ALLOWED');
    next();
  });
  admin.get('/sessions', (req, res) => res.json({ live: store.summaries(), ended: persistence?.listArchived() ?? [] }));
  admin.post('/sessions/:code/host', (req, res) => {
    const code = normalizeCode(req.params.code);
    res.json({ code, ...store.hostAccess(code) });
  });
  admin.put('/sessions/:code/event', (req, res) => {
    const code = normalizeCode(req.params.code);
    const event = parseEventBody(req.body);
    if (event.banner !== null && !banners.resolve(event.banner)) fail('UNKNOWN_BANNER');
    store.setEvent(code, event);
    log.info('admin_event_changed', { code });
    res.status(204).end();
  });
  admin.post('/sessions/:code/end', (req, res) => {
    const code = normalizeCode(req.params.code);
    store.end(code);
    log.info('admin_session_ended', { code });
    res.status(204).end();
  });
  admin.delete('/sessions/:code', (req, res) => {
    const code = normalizeCode(req.params.code);
    store.remove(code);
    log.info('admin_session_deleted', { code });
    res.status(204).end();
  });
  admin.delete('/archive/:archiveId', (req, res) => {
    const archiveId = /^\d{1,15}$/.test(req.params.archiveId) ? Number(req.params.archiveId) : null;
    if (archiveId === null || !persistence?.deleteArchived(archiveId)) fail('NOT_FOUND', 'No such ended session.');
    log.info('admin_archive_deleted', { archiveId });
    res.status(204).end();
  });
  api.use('/admin', admin);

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
  // photos: the token goes in a header, never the URL, so it stays out of logs and browser history
  const tokenOf = (req) => req.get('x-santa-token');
  const sendImage = (res, { type, bytes }) => res.set({ 'Content-Type': type, 'Content-Disposition': 'inline' }).send(bytes);
  const imageBody = express.raw({ type: ['image/png', 'image/jpeg', 'image/webp'], limit: MAX_IMAGE_BYTES });

  api.put('/sessions/:code/gift-image', imageBody, (req, res) => {
    const code = normalizeCode(req.params.code);
    store.setGiftImage(code, tokenOf(req), parseImage(req.body));
    log.info('gift_image_set', { code });
    res.status(204).end();
  });

  api.delete('/sessions/:code/gift-image', (req, res) => {
    const code = normalizeCode(req.params.code);
    store.setGiftImage(code, tokenOf(req), null);
    log.info('gift_image_removed', { code });
    res.status(204).end();
  });

  api.get('/sessions/:code/gifts/:giftId/image', (req, res) => {
    sendImage(res, store.giftImage(normalizeCode(req.params.code), tokenOf(req), req.params.giftId));
  });

  api.get('/sessions/:code/result/image', (req, res) => {
    const which = req.query.which === 'sent' ? 'sent' : 'received';
    const image = persistence?.getArchivedImage(normalizeCode(req.params.code), tokenOf(req), which) ?? null;
    if (!image) fail('NOT_FOUND', 'No such photo.');
    sendImage(res, image);
  });

  api.get('/sessions/:code/result', (req, res) => {
    const code = normalizeCode(req.params.code);
    // null when there is nothing to find (never drawn, deleted, wrong token): a normal answer, not an error
    res.json(persistence?.getArchivedResult(code, req.query.token) ?? null);
  });

  api.use((req, res) => res.status(404).json({ error: 'NOT_FOUND', message: 'Unknown API endpoint.' }));
  app.use('/api', api);

  // the page itself is never cached: it names the release every other file comes from
  const sendIndex = (req, res) => res.set('Cache-Control', 'no-store').type('html').send(assets.indexHtml);
  app.get(['/', '/index.html'], sendIndex);
  // one release's files never change under their prefix, so browsers and CDNs may keep them for good
  app.use(assets.prefix, express.static(publicDir, { index: false, immutable: true, maxAge: '365d' }));
  // an older release's prefix: a 404 makes such a page fail visibly instead of mixing in newer files
  app.use('/a', (req, res) => res.status(404).type('text').send('Not found.'));
  // unversioned paths still answer, for pages opened before a restart, but are never cached
  app.use(express.static(publicDir, { index: false, setHeaders: (res) => res.set('Cache-Control', 'no-store') }));

  // SPA fallback: deep links like /?s=CODE or /anything render the app
  app.use((req, res, next) => (req.method === 'GET' ? sendIndex(req, res) : next()));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof AppError) {
      return res.status(err.status).json({ error: err.code, message: err.message });
    }
    if (err.type === 'entity.too.large' && req.is('image/*')) {
      return res.status(ERR.IMAGE_TOO_LARGE.status).json({ error: 'IMAGE_TOO_LARGE', message: ERR.IMAGE_TOO_LARGE.message });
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
