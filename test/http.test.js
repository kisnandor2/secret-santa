import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createHttpApp } from '../src/http.js';
import { createStore } from '../src/store.js';
import { silentLog } from '../src/log.js';
import { createBody, futureDate } from './helpers/fixtures.js';

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));

const banners = {
  list: () => [{ name: 'tree.png' }],
  resolve: (name) => (name === 'tree.png' ? { name } : null),
};

// Exercises the Express layer on its own (no WebSocket hub) — see plan-impl.md §11.3
describe('http', () => {
  let server, base, store;

  before(async () => {
    store = createStore({ maxSessions: 3, maxParticipants: 4 });
    server = http.createServer(createHttpApp({ store, publicDir, log: silentLog, banners, maxEventDays: 30 }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  beforeEach(() => store.dispose()); // maxSessions is tiny; start every test empty

  after(async () => {
    store.dispose();
    await new Promise((resolve) => server.close(resolve));
  });

  const post = (path, body, headers = { 'content-type': 'application/json' }) =>
    fetch(base + path, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });

  async function expectError(res, status, error) {
    assert.equal(res.status, status);
    const body = await res.json();
    assert.equal(body.error, error);
    assert.equal(typeof body.message, 'string');
    assert.ok(body.message.length > 0);
  }

  it('healthz returns 200 with session count', async () => {
    const res = await fetch(`${base}/healthz`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(typeof body.sessions, 'number');
  });

  it('/ returns HTML with security headers', async () => {
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('x-powered-by'), null);
  });

  it('deep links fall back to index.html', async () => {
    const res = await fetch(`${base}/some/deep/link?s=FROSTY-427`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
  });

  it('create with host participating returns code, hostToken and participantId', async () => {
    const res = await post('/api/sessions', createBody({ name: 'Alice', funFact: 'likes snow' }));
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.deepEqual(Object.keys(body).sort(), ['code', 'hostToken', 'participantId']);
    assert.match(body.code, /^[A-Z]{3,10}-\d{3}$/);
    assert.equal(typeof body.hostToken, 'string');
    assert.equal(typeof body.participantId, 'string');
    const view = store.hostView(body.code);
    assert.deepEqual(view.organiser, { name: 'Alice', email: 'alice@example.com', delivery: 'pending' });
    assert.equal(view.participants[0].funFact, 'likes snow');
    assert.equal(view.event.name, 'Office party');
    assert.equal(view.event.endDate, futureDate());
  });

  it('create with host opted out returns participantId null', async () => {
    const res = await post('/api/sessions', createBody({ participate: false }));
    assert.equal(res.status, 201);
    assert.equal((await res.json()).participantId, null);
  });

  it('create stores the event decoration, including a banner from the catalog', async () => {
    const res = await post('/api/sessions', createBody({
      event: { theme: 'frost', accent: '#2A7AB8', emoji: '❄️', banner: 'tree.png' },
    }));
    assert.equal(res.status, 201);
    const { event } = store.hostView((await res.json()).code);
    assert.deepEqual([event.theme, event.accent, event.emoji, event.banner], ['frost', '#2a7ab8', '❄️', 'tree.png']);
  });

  it('a banner the catalog does not have gives 400 UNKNOWN_BANNER', async () => {
    await expectError(await post('/api/sessions', createBody({ event: { banner: 'missing.png' } })), 400, 'UNKNOWN_BANNER');
    await expectError(await post('/api/sessions', createBody({ event: { banner: '../tree.png' } })), 400, 'UNKNOWN_BANNER');
    assert.equal(store.size(), 0);
  });

  it('an end date beyond the configured maximum gives 400 INVALID_INPUT', async () => {
    await expectError(await post('/api/sessions', createBody({ event: { endDate: futureDate(40) } })), 400, 'INVALID_INPUT');
  });

  it('missing name, email or event settings give 400 INVALID_INPUT', async () => {
    for (const drop of ['name', 'email', 'event']) {
      const body = createBody();
      delete body[drop];
      await expectError(await post('/api/sessions', body), 400, 'INVALID_INPUT');
    }
  });

  it('there is no open join endpoint', async () => {
    const { code } = await (await post('/api/sessions', createBody())).json();
    await expectError(await post(`/api/sessions/${code}/join`, { name: 'Bob' }), 404, 'NOT_FOUND');
  });

  it('too many sessions gives 503 SESSION_LIMIT', async () => {
    for (let i = 0; i < 3; i++) assert.equal((await post('/api/sessions', createBody({ participate: false }))).status, 201);
    await expectError(await post('/api/sessions', createBody({ participate: false })), 503, 'SESSION_LIMIT');
  });

  it('malformed JSON gives 400 INVALID_INPUT', async () => {
    await expectError(await post('/api/sessions', '{"name": '), 400, 'INVALID_INPUT');
  });

  it('body over 2 kB gives 400 INVALID_INPUT', async () => {
    // otherwise-valid body padded with an ignored field, so only the 2 kB limit can reject it
    await expectError(await post('/api/sessions', { ...createBody(), pad: 'x'.repeat(3000) }), 400, 'INVALID_INPUT');
  });

  it('api responses have Cache-Control no-store', async () => {
    const ok = await post('/api/sessions', createBody());
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    const bad = await post('/api/sessions', {});
    assert.equal(bad.headers.get('cache-control'), 'no-store');
  });

  it('malformed percent-encoding in the code gives 400, not 500', async () => {
    await expectError(await fetch(`${base}/api/sessions/%E0%A4%A/result?token=x`), 400, 'INVALID_INPUT');
  });

  it('unknown /api path gives 404 JSON', async () => {
    await expectError(await fetch(`${base}/api/nope`), 404, 'NOT_FOUND');
  });

  it('XSS-shaped name and fun fact round-trip unchanged as data', async () => {
    const name = '<img src=x onerror=alert(1)>';
    const body = { ...createBody({ funFact: '<b>hi</b>' }), name };
    const { code, hostToken } = await (await post('/api/sessions', body)).json();
    const view = store.hostView(code);
    assert.equal(view.participants[0].name, name);
    assert.equal(view.participants[0].funFact, '<b>hi</b>');
    assert.equal(typeof hostToken, 'string');
  });
});
