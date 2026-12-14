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

function createTestJpeg() {
  const exifSegment = Buffer.from([
    0xff, 0xe1, 0x00, 0x12, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00,
  ]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    exifSegment,
    Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]),
    Buffer.from([0x11, 0x22]),
    Buffer.from([0xff, 0xd9]),
  ]);
}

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
  getArchivedImage: (code, token, which) => {
    if (code === 'TEST-123' && token === 'valid-token' && which === 'received') {
      return { type: 'image/jpeg', bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) };
    }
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

  it('GET /api/sessions/:code/public returns 200 with event and joinable true', async () => {
    const created = await post('/api/sessions', createBody({ eventName: 'Test Event', theme: 'frost' }));
    const { code } = await created.json();
    const res = await fetch(`${base}/api/sessions/${code}/public`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.event, { name: 'Test Event', game: null, theme: 'frost', banner: null });
    assert.equal(body.joinable, true);
  });

  it('GET /api/sessions/:code/public returns joinable false after draw', async () => {
    const created = await post('/api/sessions', createBody());
    const { code, hostToken } = await created.json();
    await post(`/api/sessions/${code}/join`, { name: 'Alice', funFact: 'fact1' });
    await post(`/api/sessions/${code}/join`, { name: 'Bob', funFact: 'fact2' });
    store.draw(code, hostToken, Date.now() + 86400000);
    const res = await fetch(`${base}/api/sessions/${code}/public`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.joinable, false);
  });

  // an unknown or ended session is an ordinary answer, so a browser logs no error for it
  it('GET /api/sessions/:code/public answers an unknown session with no event and not joinable', async () => {
    const res = await fetch(`${base}/api/sessions/UNKNOWN-999/public`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { event: null, joinable: false });
  });

  it('GET /api/sessions/:code/public answers an ended session the same way', async () => {
    const created = await post('/api/sessions', createBody());
    const { code, hostToken } = await created.json();
    store.close(code, hostToken);
    const res = await fetch(`${base}/api/sessions/${code}/public`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { event: null, joinable: false });
  });

  it('GET /api/sessions/:code/public returns 400 for bad code shape', async () => {
    const res = await fetch(`${base}/api/sessions/not-a-code/public`);
    await expectError(res, 400, 'INVALID_INPUT');
  });

  it('GET /api/sessions/:code/result returns archived gift', async () => {
    const res = await fetch(`${base}/api/sessions/TEST-123/result?token=valid-token`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.text, 'Archived gift text');
  });

  it('GET /api/sessions/:code/result answers null when none found', async () => {
    const res = await fetch(`${base}/api/sessions/TEST-123/result?token=invalid-token`);
    assert.equal(res.status, 200);
    assert.equal(await res.json(), null);
  });

  it('GET /api/sessions/:code/result answers null when persistence is null', async () => {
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
    assert.equal(res.status, 200);
    assert.equal(await res.json(), null);
    noPersistStore.dispose();
    await new Promise((resolve) => noPersistServer.close(resolve));
  });

  it('GET /api/sessions/:code/result/image returns archived image', async () => {
    const res = await fetch(`${base}/api/sessions/TEST-123/result/image?which=received`, { headers: { 'X-Santa-Token': 'valid-token' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.deepEqual(bytes, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  });

  it('GET /api/sessions/:code/result/image returns 404 when none found', async () => {
    const res = await fetch(`${base}/api/sessions/TEST-123/result/image?which=received&token=invalid-token`);
    await expectError(res, 404, 'NOT_FOUND');
  });

  it('GET /api/sessions/:code/result/image returns 404 when persistence is null', async () => {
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
    const res = await fetch(`${noPersistBase}/api/sessions/TEST-123/result/image?which=received&token=valid-token`);
    await expectError(res, 404, 'NOT_FOUND');
    noPersistStore.dispose();
    await new Promise((resolve) => noPersistServer.close(resolve));
  });

  it('GET /api/sessions/:code/result/image defaults to received when which is invalid', async () => {
    const res = await fetch(`${base}/api/sessions/TEST-123/result/image?which=invalid`, { headers: { 'X-Santa-Token': 'valid-token' } });
    assert.equal(res.status, 200);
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

describe('http - admin routes', () => {
  describe('with allowed address', () => {
    let server, base, store, persistence;

    before(async () => {
      store = createStore();
      const deleted = new Set();
      persistence = {
        listArchived: () => [
          { archiveId: 1, code: 'TEST-100', createdAt: 1000, closedAt: 2000, state: 'drawn', deadline: null,
            event: { name: 'Old Event', game: null, theme: null, banner: null },
            participants: 3, gifts: 3, opened: 0, claimed: 0 },
        ],
        deleteArchived: (archiveId) => {
          if (deleted.has(archiveId) || archiveId !== 1) return false;
          deleted.add(archiveId);
          return true;
        },
        getArchivedResult: () => null,
        getArchivedImage: () => null,
      };
      server = http.createServer(createHttpApp({
        store,
        publicDir,
        log: silentLog,
        banners,
        persistence,
        canHostFrom: () => true,
      }));
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${server.address().port}`;
    });

    beforeEach(() => store.dispose());

    after(async () => {
      store.dispose();
      await new Promise((resolve) => server.close(resolve));
    });

    it('GET /api/admin/sessions returns live and ended sessions', async () => {
      const created = await fetch(base + '/api/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(createBody()),
      });
      const { code } = await created.json();
      const res = await fetch(`${base}/api/admin/sessions`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(Array.isArray(body.live));
      assert.ok(Array.isArray(body.ended));
      assert.equal(body.live.length, 1);
      assert.equal(body.live[0].code, code);
      assert.equal(body.ended.length, 1);
      assert.equal(body.ended[0].archiveId, 1);
    });

    it('POST /api/admin/sessions/:code/host returns host token and name', async () => {
      const created = await fetch(base + '/api/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(createBody({ name: 'HostName' })),
      });
      const { code } = await created.json();
      const res = await fetch(`${base}/api/admin/sessions/${code}/host`, { method: 'POST' });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(typeof body.hostToken, 'string');
      assert.equal(body.name, 'HostName');
    });

    it('PUT /api/admin/sessions/:code/event updates store and returns 204', async () => {
      const created = await fetch(base + '/api/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(createBody()),
      });
      const { code } = await created.json();
      const res = await fetch(`${base}/api/admin/sessions/${code}/event`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ eventName: 'Updated Event', gameName: 'Updated Game', theme: 'cabin', banner: 'tree.png' }),
      });
      assert.equal(res.status, 204);
      const event = store.eventOf(code);
      assert.equal(event.name, 'Updated Event');
      assert.equal(event.game, 'Updated Game');
      assert.equal(event.theme, 'cabin');
      assert.equal(event.banner, 'tree.png');
    });

    it('PUT /api/admin/sessions/:code/event returns 400 for UNKNOWN_BANNER', async () => {
      const created = await fetch(base + '/api/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(createBody()),
      });
      const { code } = await created.json();
      const res = await fetch(`${base}/api/admin/sessions/${code}/event`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ banner: 'unknown.png' }),
      });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.equal(body.error, 'UNKNOWN_BANNER');
    });

    it('PUT /api/admin/sessions/:code/event returns 400 for INVALID_INPUT with 61-character event name', async () => {
      const created = await fetch(base + '/api/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(createBody()),
      });
      const { code } = await created.json();
      const res = await fetch(`${base}/api/admin/sessions/${code}/event`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ eventName: 'x'.repeat(61) }),
      });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.equal(body.error, 'INVALID_INPUT');
    });

    it('POST /api/admin/sessions/:code/end removes session from live store', async () => {
      const created = await fetch(base + '/api/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(createBody()),
      });
      const { code } = await created.json();
      assert.equal(store.size(), 1);
      const res = await fetch(`${base}/api/admin/sessions/${code}/end`, { method: 'POST' });
      assert.equal(res.status, 204);
      assert.equal(store.size(), 0);
    });

    it('DELETE /api/admin/sessions/:code removes session from live store', async () => {
      const created = await fetch(base + '/api/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(createBody()),
      });
      const { code } = await created.json();
      assert.equal(store.size(), 1);
      const res = await fetch(`${base}/api/admin/sessions/${code}`, { method: 'DELETE' });
      assert.equal(res.status, 204);
      assert.equal(store.size(), 0);
    });

    it('DELETE /api/admin/archive/:archiveId returns 204 then 404', async () => {
      const res1 = await fetch(`${base}/api/admin/archive/1`, { method: 'DELETE' });
      assert.equal(res1.status, 204);
      const res2 = await fetch(`${base}/api/admin/archive/1`, { method: 'DELETE' });
      assert.equal(res2.status, 404);
    });

    it('DELETE /api/admin/archive/:archiveId returns 404 for non-numeric id', async () => {
      const res = await fetch(`${base}/api/admin/archive/abc`, { method: 'DELETE' });
      assert.equal(res.status, 404);
    });

    it('DELETE /api/admin/archive/:archiveId returns 404 for id over 15 digits', async () => {
      const res = await fetch(`${base}/api/admin/archive/${'1'.repeat(16)}`, { method: 'DELETE' });
      assert.equal(res.status, 404);
    });

    it('admin routes return 404 for unknown session codes', async () => {
      const res1 = await fetch(`${base}/api/admin/sessions/UNKNOWN-999/host`, { method: 'POST' });
      assert.equal(res1.status, 404);
      const res2 = await fetch(`${base}/api/admin/sessions/UNKNOWN-999/event`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ eventName: 'Test' }),
      });
      assert.equal(res2.status, 404);
      const res3 = await fetch(`${base}/api/admin/sessions/UNKNOWN-999/end`, { method: 'POST' });
      assert.equal(res3.status, 404);
      const res4 = await fetch(`${base}/api/admin/sessions/UNKNOWN-999`, { method: 'DELETE' });
      assert.equal(res4.status, 404);
    });
  });

  describe('with refused address', () => {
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

    it('GET /api/admin/sessions returns 403', async () => {
      const res = await fetch(`${base}/api/admin/sessions`);
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.error, 'HOST_NOT_ALLOWED');
    });

    it('POST /api/admin/sessions/:code/host returns 403', async () => {
      const res = await fetch(`${base}/api/admin/sessions/TEST-123/host`, { method: 'POST' });
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.error, 'HOST_NOT_ALLOWED');
    });

    it('PUT /api/admin/sessions/:code/event returns 403', async () => {
      const res = await fetch(`${base}/api/admin/sessions/TEST-123/event`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ eventName: 'Test' }),
      });
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.error, 'HOST_NOT_ALLOWED');
    });

    it('POST /api/admin/sessions/:code/end returns 403', async () => {
      const res = await fetch(`${base}/api/admin/sessions/TEST-123/end`, { method: 'POST' });
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.error, 'HOST_NOT_ALLOWED');
    });

    it('DELETE /api/admin/sessions/:code returns 403', async () => {
      const res = await fetch(`${base}/api/admin/sessions/TEST-123`, { method: 'DELETE' });
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.error, 'HOST_NOT_ALLOWED');
    });

    it('DELETE /api/admin/archive/:archiveId returns 403', async () => {
      const res = await fetch(`${base}/api/admin/archive/1`, { method: 'DELETE' });
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.error, 'HOST_NOT_ALLOWED');
    });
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

describe('http - gift images', () => {
  let server, base, store;

  before(async () => {
    store = createStore();
    server = http.createServer(createHttpApp({
      store,
      publicDir,
      log: silentLog,
      banners,
      canHostFrom: () => true,
    }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  beforeEach(() => store.dispose());

  after(async () => {
    store.dispose();
    await new Promise((resolve) => server.close(resolve));
  });

  const post = async (path, body) => {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  async function setupDrawnSession() {
    const created = await post('/api/sessions', createBody());
    const { code, hostToken } = created.body;
    const p1 = await post(`/api/sessions/${code}/join`, person('Alice'));
    const p2 = await post(`/api/sessions/${code}/join`, person('Bob'));
    store.draw(code, hostToken, Date.now() + 86_400_000);
    return { code, hostToken, p1: p1.body, p2: p2.body };
  }

  it('PUT /api/sessions/:code/gift-image uploads an image successfully', async () => {
    const { code, p1 } = await setupDrawnSession();
    const jpeg = createTestJpeg();
    const res = await fetch(`${base}/api/sessions/${code}/gift-image`, {
      method: 'PUT',
      headers: { 'X-Santa-Token': p1.token, 'Content-Type': 'image/jpeg' },
      body: jpeg,
    });
    assert.equal(res.status, 204);
    const stripped = store.exportSession(code).gifts.find((g) => g.giverId === p1.participantId).image.bytes;
    assert.ok(!stripped.includes(0xe1));
  });

  it('PUT /api/sessions/:code/gift-image returns 415 for unsupported image type', async () => {
    const { code, p1 } = await setupDrawnSession();
    const res = await fetch(`${base}/api/sessions/${code}/gift-image`, {
      method: 'PUT',
      headers: { 'X-Santa-Token': p1.token, 'Content-Type': 'image/gif' },
      body: Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
    });
    assert.equal(res.status, 415);
    const body = await res.json();
    assert.equal(body.error, 'UNSUPPORTED_IMAGE');
  });

  it('PUT /api/sessions/:code/gift-image returns 415 for bad image bytes', async () => {
    const { code, p1 } = await setupDrawnSession();
    const res = await fetch(`${base}/api/sessions/${code}/gift-image`, {
      method: 'PUT',
      headers: { 'X-Santa-Token': p1.token, 'Content-Type': 'image/jpeg' },
      body: Buffer.from([0x00, 0x01, 0x02]),
    });
    assert.equal(res.status, 415);
    const body = await res.json();
    assert.equal(body.error, 'UNSUPPORTED_IMAGE');
  });

  it('PUT /api/sessions/:code/gift-image returns 413 for image over 5 MB', async () => {
    const { code, p1 } = await setupDrawnSession();
    const largeImage = Buffer.alloc(6 * 1024 * 1024);
    const res = await fetch(`${base}/api/sessions/${code}/gift-image`, {
      method: 'PUT',
      headers: { 'X-Santa-Token': p1.token, 'Content-Type': 'image/jpeg' },
      body: largeImage,
    });
    assert.equal(res.status, 413);
    const body = await res.json();
    assert.equal(body.error, 'IMAGE_TOO_LARGE');
  });

  it('PUT /api/sessions/:code/gift-image returns 403 without token', async () => {
    const { code } = await setupDrawnSession();
    const res = await fetch(`${base}/api/sessions/${code}/gift-image`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg' },
      body: createTestJpeg(),
    });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.error, 'FORBIDDEN');
  });

  it('PUT /api/sessions/:code/gift-image returns 409 outside writing stage', async () => {
    const created = await post('/api/sessions', createBody());
    const { code } = created.body;
    const p1 = await post(`/api/sessions/${code}/join`, person('Alice'));
    const res = await fetch(`${base}/api/sessions/${code}/gift-image`, {
      method: 'PUT',
      headers: { 'X-Santa-Token': p1.body.token, 'Content-Type': 'image/jpeg' },
      body: createTestJpeg(),
    });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.error, 'WRONG_STAGE');
  });

  it('PUT /api/sessions/:code/gift-image returns 404 for unknown session', async () => {
    const res = await fetch(`${base}/api/sessions/UNKNOWN-999/gift-image`, {
      method: 'PUT',
      headers: { 'X-Santa-Token': 'some-token', 'Content-Type': 'image/jpeg' },
      body: createTestJpeg(),
    });
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error, 'NOT_FOUND');
  });

  it('PUT /api/sessions/:code/gift-image returns 400 for bad code shape', async () => {
    const res = await fetch(`${base}/api/sessions/not-a-code/gift-image`, {
      method: 'PUT',
      headers: { 'X-Santa-Token': 'some-token', 'Content-Type': 'image/jpeg' },
      body: createTestJpeg(),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, 'INVALID_INPUT');
  });

  it('DELETE /api/sessions/:code/gift-image removes the image', async () => {
    const { code, p1 } = await setupDrawnSession();
    store.writeGift(code, p1.token, 'some text');
    await fetch(`${base}/api/sessions/${code}/gift-image`, {
      method: 'PUT',
      headers: { 'X-Santa-Token': p1.token, 'Content-Type': 'image/jpeg' },
      body: createTestJpeg(),
    });
    const res = await fetch(`${base}/api/sessions/${code}/gift-image`, {
      method: 'DELETE',
      headers: { 'X-Santa-Token': p1.token },
    });
    assert.equal(res.status, 204);
    const gift = store.exportSession(code).gifts.find((g) => g.giverId === p1.participantId);
    assert.equal(gift.image, null);
  });

  it('DELETE /api/sessions/:code/gift-image returns 400 when it would leave the gift empty', async () => {
    const { code, p1 } = await setupDrawnSession();
    await fetch(`${base}/api/sessions/${code}/gift-image`, {
      method: 'PUT',
      headers: { 'X-Santa-Token': p1.token, 'Content-Type': 'image/jpeg' },
      body: createTestJpeg(),
    });
    const res = await fetch(`${base}/api/sessions/${code}/gift-image`, {
      method: 'DELETE',
      headers: { 'X-Santa-Token': p1.token },
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, 'GIFT_EMPTY');
  });

  it('GET /api/sessions/:code/gifts/:giftId/image returns image for giver', async () => {
    const { code, p1 } = await setupDrawnSession();
    await fetch(`${base}/api/sessions/${code}/gift-image`, {
      method: 'PUT',
      headers: { 'X-Santa-Token': p1.token, 'Content-Type': 'image/jpeg' },
      body: createTestJpeg(),
    });
    const gift = store.exportSession(code).gifts.find((g) => g.giverId === p1.participantId);
    const res = await fetch(`${base}/api/sessions/${code}/gifts/${gift.id}/image`, {
      headers: { 'X-Santa-Token': p1.token },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.equal(res.headers.get('content-disposition'), 'inline');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.ok(bytes.length > 0);
    assert.ok(!bytes.includes(0xe1));
  });

  it('GET /api/sessions/:code/gifts/:giftId/image returns 403 for unauthorized participant', async () => {
    const { code, p1, p2 } = await setupDrawnSession();
    await fetch(`${base}/api/sessions/${code}/gift-image`, {
      method: 'PUT',
      headers: { 'X-Santa-Token': p1.token, 'Content-Type': 'image/jpeg' },
      body: createTestJpeg(),
    });
    const gift = store.exportSession(code).gifts.find((g) => g.giverId === p1.participantId);
    const res = await fetch(`${base}/api/sessions/${code}/gifts/${gift.id}/image`, {
      headers: { 'X-Santa-Token': p2.token },
    });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.error, 'FORBIDDEN');
  });

  it('GET /api/sessions/:code/gifts/:giftId/image returns image for host after unwrap', async () => {
    const { code, hostToken, p1, p2 } = await setupDrawnSession();
    store.writeGift(code, p1.token, 'gift text');
    store.writeGift(code, p2.token, 'gift text 2');
    await fetch(`${base}/api/sessions/${code}/gift-image`, {
      method: 'PUT',
      headers: { 'X-Santa-Token': p1.token, 'Content-Type': 'image/jpeg' },
      body: createTestJpeg(),
    });
    const gift = store.exportSession(code).gifts.find((g) => g.giverId === p1.participantId);
    store.writeGift(code, hostToken, 'host gift');
    store.openPresents(code, hostToken);
    store.unwrapGift(code, hostToken, gift.id);
    const res = await fetch(`${base}/api/sessions/${code}/gifts/${gift.id}/image`, {
      headers: { 'X-Santa-Token': hostToken },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
  });

  it('GET /api/sessions/:code/gifts/:giftId/image returns image for receiver after delivery and claim', async () => {
    const { code, hostToken, p1, p2 } = await setupDrawnSession();
    const receiverId = store.exportSession(code).participants.find((p) => p.id === p1.participantId).assignedTo;
    const receiverToken = store.exportSession(code).participants.find((p) => p.id === receiverId).token;
    await fetch(`${base}/api/sessions/${code}/gift-image`, {
      method: 'PUT',
      headers: { 'X-Santa-Token': p1.token, 'Content-Type': 'image/jpeg' },
      body: createTestJpeg(),
    });
    const gift = store.exportSession(code).gifts.find((g) => g.giverId === p1.participantId);
    store.writeGift(code, p1.token, 'gift text');
    store.writeGift(code, p2.token, 'gift text 2');
    store.writeGift(code, hostToken, 'host gift');
    store.openPresents(code, hostToken);
    store.board(code).forEach((box) => store.unwrapGift(code, hostToken, box.id));
    store.deliver(code, hostToken);
    store.claimGift(code, receiverToken);
    const res = await fetch(`${base}/api/sessions/${code}/gifts/${gift.id}/image`, {
      headers: { 'X-Santa-Token': receiverToken },
    });
    assert.equal(res.status, 200);
  });

  it('GET /api/sessions/:code/gifts/:giftId/image returns 404 for unknown gift', async () => {
    const { code, p1 } = await setupDrawnSession();
    const res = await fetch(`${base}/api/sessions/${code}/gifts/unknown-id/image`, {
      headers: { 'X-Santa-Token': p1.token },
    });
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error, 'UNKNOWN_GIFT');
  });

  it('GET /api/sessions/:code/gifts/:giftId/image returns 404 for gift without photo', async () => {
    const { code, p1 } = await setupDrawnSession();
    store.writeGift(code, p1.token, 'text only gift');
    const gift = store.exportSession(code).gifts.find((g) => g.giverId === p1.participantId);
    const res = await fetch(`${base}/api/sessions/${code}/gifts/${gift.id}/image`, {
      headers: { 'X-Santa-Token': p1.token },
    });
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error, 'NOT_FOUND');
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
