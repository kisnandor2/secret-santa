import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createClientAddress, createHttpApp, createHostGate } from '../src/http.js';
import { createStore } from '../src/store.js';
import { silentLog } from '../src/log.js';
import { startTestServer } from './helpers/server.js';
import { createBody, person } from './helpers/fixtures.js';

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));

let tempDir, bannerPath;

// 'gone.png' is listed but its file is missing, like a banner removed between listing and serving
const banners = {
  list: () => [{ name: 'tree.png', path: bannerPath, size: 100 }],
  resolve: (name) => {
    if (name === 'tree.png') return { name, path: bannerPath, size: 100 };
    if (name === 'gone.png') return { name, path: join(tempDir, 'gone.png'), size: 100 };
    return null;
  },
};

const mockPersistence = {
  getArchivedResult: (code, token) => {
    if (code === 'TEST-123' && token === 'valid-token') return { text: 'Archived gift text' };
    return null;
  },
};

describe('http', () => {
  let server, base, store;

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'santa-http-test-'));
    bannerPath = join(tempDir, 'tree.png');
    writeFileSync(bannerPath, Buffer.alloc(100));

    store = createStore({ maxSessions: 3, maxParticipants: 4 });
    server = http.createServer(createHttpApp({
      store,
      publicDir,
      log: silentLog,
      banners,
      persistence: mockPersistence,
      canHostFrom: () => true,
    }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  beforeEach(() => store.dispose());

  after(async () => {
    store.dispose();
    await new Promise((resolve) => server.close(resolve));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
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
    assert.equal(body.sessions, 0);
  });

  it('capabilities returns canHost based on canHostFrom', async () => {
    const res = await fetch(`${base}/api/capabilities`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.canHost, true);
  });

  it('decorations returns themes and banners', async () => {
    const res = await fetch(`${base}/api/decorations`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.themes));
    assert.ok(body.themes.length > 0);
    assert.deepEqual(body.banners, ['tree.png']);
  });

  it('banners/:name returns 404 for unknown banner', async () => {
    const res = await fetch(`${base}/api/banners/unknown.png`);
    await expectError(res, 404, 'NOT_FOUND');
  });

  it('banners/:name returns file for valid banner', async () => {
    const res = await fetch(`${base}/api/banners/tree.png`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(res.headers.get('cache-control'), 'public, max-age=3600');
    assert.equal((await res.arrayBuffer()).byteLength, 100);
  });

  it('banners/:name returns 404 when the file vanished after listing', async () => {
    const res = await fetch(`${base}/api/banners/gone.png`);
    await expectError(res, 404, 'NOT_FOUND');
  });

  it('POST /api/sessions creates a session', async () => {
    const res = await post('/api/sessions', createBody());
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(typeof body.code, 'string');
    assert.equal(typeof body.hostToken, 'string');
  });

  it('POST /api/sessions with invalid body returns 400', async () => {
    const res = await post('/api/sessions', { participate: 'not-a-boolean' });
    await expectError(res, 400, 'INVALID_INPUT');
  });

  it('POST /api/sessions with unknown banner returns 400', async () => {
    const res = await post('/api/sessions', createBody({ banner: 'unknown.png' }));
    await expectError(res, 400, 'UNKNOWN_BANNER');
  });

  it('POST /api/sessions/:code/join adds a participant', async () => {
    const created = await post('/api/sessions', createBody());
    const { code } = await created.json();
    const res = await post(`/api/sessions/${code}/join`, { name: 'Alice', funFact: 'fact' });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.code, code);
    assert.equal(typeof body.participantId, 'string');
    assert.equal(typeof body.token, 'string');
  });

  it('POST /api/sessions/:code/join returns 404 for unknown session', async () => {
    const res = await post('/api/sessions/UNKNOWN-999/join', { name: 'Alice', funFact: 'fact' });
    await expectError(res, 404, 'NOT_FOUND');
  });

  it('POST /api/sessions/:code/join returns 400 for invalid input', async () => {
    const created = await post('/api/sessions', createBody());
    const { code } = await created.json();
    const res = await post(`/api/sessions/${code}/join`, { name: '', funFact: 'fact' });
    await expectError(res, 400, 'INVALID_INPUT');
  });

  it('GET /api/sessions/:code/result returns archived gift', async () => {
    const res = await fetch(`${base}/api/sessions/TEST-123/result?token=valid-token`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.text, 'Archived gift text');
  });

  it('GET /api/sessions/:code/result returns 404 when none found', async () => {
    const res = await fetch(`${base}/api/sessions/TEST-123/result?token=invalid-token`);
    await expectError(res, 404, 'NOT_FOUND');
  });

  it('GET /api/sessions/:code/result returns 404 when persistence is null', async () => {
    const noPersistStore = createStore();
    const noPersistServer = http.createServer(createHttpApp({
      store: noPersistStore,
      publicDir,
      log: silentLog,
      banners,
      persistence: null,
      canHostFrom: () => true,
    }));
    await new Promise((resolve) => noPersistServer.listen(0, '127.0.0.1', resolve));
    const noPersistBase = `http://127.0.0.1:${noPersistServer.address().port}`;
    const res = await fetch(`${noPersistBase}/api/sessions/TEST-123/result?token=valid-token`);
    await expectError(res, 404, 'NOT_FOUND');
    noPersistStore.dispose();
    await new Promise((resolve) => noPersistServer.close(resolve));
  });

  it('unknown /api path returns 404 JSON', async () => {
    const res = await fetch(`${base}/api/unknown-endpoint`);
    await expectError(res, 404, 'NOT_FOUND');
  });

  it('invalid JSON returns 400', async () => {
    const res = await post('/api/sessions', 'not-json', { 'content-type': 'application/json' });
    await expectError(res, 400, 'INVALID_INPUT');
  });

  it('body over 2 kB returns 400', async () => {
    const largeBody = createBody({ funFact: 'x'.repeat(3000) });
    const res = await post('/api/sessions', largeBody);
    await expectError(res, 400, 'INVALID_INPUT');
  });

  it('non-AppError thrown by handler returns 500 and logs http_error', async () => {
    const logs = [];
    const recordingLog = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (ev, fields) => logs.push({ ev, fields }),
    };
    const throwingStore = createStore();
    throwingStore.createSession = () => { throw new Error('Unexpected error'); };
    const throwingServer = http.createServer(createHttpApp({
      store: throwingStore,
      publicDir,
      log: recordingLog,
      banners,
      canHostFrom: () => true,
    }));
    await new Promise((resolve) => throwingServer.listen(0, '127.0.0.1', resolve));
    const throwingBase = `http://127.0.0.1:${throwingServer.address().port}`;
    const res = await fetch(throwingBase + '/api/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(createBody()),
    });
    await expectError(res, 500, 'INTERNAL');
    assert.ok(logs.some((l) => l.ev === 'http_error'));
    throwingStore.dispose();
    await new Promise((resolve) => throwingServer.close(resolve));
  });
});

describe('http - HOST_NOT_ALLOWED', () => {
  let server, base, store;

  before(async () => {
    store = createStore();
    server = http.createServer(createHttpApp({
      store,
      publicDir,
      log: silentLog,
      banners,
      canHostFrom: () => false,
    }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    store.dispose();
    await new Promise((resolve) => server.close(resolve));
  });

  it('POST /api/sessions returns 403 when canHostFrom returns false', async () => {
    const res = await fetch(base + '/api/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(createBody()),
    });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.error, 'HOST_NOT_ALLOWED');
  });
});

describe('createHostGate', () => {
  it('allows loopback IPv4', () => {
    const canHost = createHostGate([]);
    assert.equal(canHost('127.0.0.1'), true);
  });

  it('allows loopback IPv6', () => {
    const canHost = createHostGate([]);
    assert.equal(canHost('::1'), true);
  });

  it('allows loopback as ::ffff:127.0.0.1', () => {
    const canHost = createHostGate([]);
    assert.equal(canHost('::ffff:127.0.0.1'), true);
  });

  it('allows configured IPv4 address', () => {
    const canHost = createHostGate(['192.168.1.100']);
    assert.equal(canHost('192.168.1.100'), true);
  });

  it('allows configured IPv4 in ::ffff: form', () => {
    const canHost = createHostGate(['192.168.1.100']);
    assert.equal(canHost('::ffff:192.168.1.100'), true);
  });

  it('denies unconfigured address', () => {
    const canHost = createHostGate(['192.168.1.100']);
    assert.equal(canHost('192.168.1.200'), false);
  });

  it('allows upper-case IPv6', () => {
    const canHost = createHostGate(['2001:db8::1']);
    assert.equal(canHost('2001:DB8::1'), true);
  });

  it('denies undefined address', () => {
    const canHost = createHostGate(['192.168.1.100']);
    assert.equal(canHost(undefined), false);
  });
});

describe('createClientAddress', () => {
  const req = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });

  it('uses the socket address when no proxy is trusted', () => {
    const clientAddress = createClientAddress([]);
    assert.equal(clientAddress(req('198.51.100.9', { 'cf-connecting-ip': '203.0.113.7' })), '198.51.100.9');
  });

  it('ignores CF-Connecting-IP from an untrusted peer', () => {
    const clientAddress = createClientAddress(['172.30.99.1']);
    assert.equal(clientAddress(req('::ffff:198.51.100.9', { 'cf-connecting-ip': '203.0.113.7' })), '198.51.100.9');
  });

  it('takes CF-Connecting-IP from a trusted proxy', () => {
    const clientAddress = createClientAddress(['172.30.99.1']);
    assert.equal(clientAddress(req('::ffff:172.30.99.1', { 'cf-connecting-ip': ' 203.0.113.7 ' })), '203.0.113.7');
  });

  it('normalizes an IPv6 client from a trusted proxy', () => {
    const clientAddress = createClientAddress(['172.30.99.1']);
    assert.equal(clientAddress(req('172.30.99.1', { 'cf-connecting-ip': '2001:DB8::1' })), '2001:db8::1');
  });

  it('resolves a trusted proxy without a valid header to null, never to the proxy itself', () => {
    const clientAddress = createClientAddress(['127.0.0.1']);
    assert.equal(clientAddress(req('127.0.0.1')), null);
    assert.equal(clientAddress(req('127.0.0.1', { 'cf-connecting-ip': 'not-an-ip' })), null);
    assert.equal(clientAddress(req('127.0.0.1', { 'cf-connecting-ip': ['203.0.113.7'] })), null);
  });

  it('a null address can never host, even with loopback allowed', () => {
    assert.equal(createHostGate([])(null), false);
  });
});

describe('host gate behind a trusted proxy (real app)', () => {
  let srv;
  // the test client connects from 127.0.0.1, so it plays the part of the tunnel connector
  before(async () => { srv = await startTestServer({ ALLOWED_HOST_IPS: ['203.0.113.7'], TRUSTED_PROXY_IPS: ['127.0.0.1'] }); });
  after(() => srv.close());

  const canHost = async (headers) => (await (await fetch(srv.base + '/api/capabilities', { headers })).json()).canHost;

  it('lets an allowed client host through the proxy', async () => {
    assert.equal(await canHost({ 'cf-connecting-ip': '203.0.113.7' }), true);
  });

  it('refuses other clients through the proxy, although the proxy itself is loopback', async () => {
    assert.equal(await canHost({ 'cf-connecting-ip': '198.51.100.9' }), false);
    assert.equal(await canHost({}), false);
  });

  it('refuses to create a session for a client that is not allowed', async () => {
    const res = await fetch(srv.base + '/api/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.9' },
      body: JSON.stringify(createBody()),
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, 'HOST_NOT_ALLOWED');
  });

  it('creates a session for an allowed client', async () => {
    const res = await fetch(srv.base + '/api/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7' },
      body: JSON.stringify(createBody()),
    });
    assert.equal(res.status, 201);
  });
});
