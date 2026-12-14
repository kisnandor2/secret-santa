import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { defaultConfig } from '../src/config.js';
import { silentLog } from '../src/log.js';

const cleanup = [];

after(() => {
  for (const path of cleanup) {
    try { rmSync(path, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('createApp', () => {
  it('uses defaults from defaultConfig', async () => {
    const app = createApp({ PORT: 0, DB_PATH: ':memory:', log: silentLog });
    assert.ok(app.server);
    assert.ok(app.store);
    assert.ok(app.hub);
    assert.equal(app.config.MAX_SESSIONS, defaultConfig().MAX_SESSIONS);
    assert.equal(app.config.MAX_PARTICIPANTS, defaultConfig().MAX_PARTICIPANTS);
    await app.close();
  });

  it('applies overrides to config', async () => {
    const app = createApp({
      PORT: 0,
      DB_PATH: ':memory:',
      MAX_SESSIONS: 5,
      MAX_PARTICIPANTS: 10,
      log: silentLog,
    });
    assert.equal(app.config.MAX_SESSIONS, 5);
    assert.equal(app.config.MAX_PARTICIPANTS, 10);
    await app.close();
  });

  it('persistence: null disables persistence', async () => {
    const app = createApp({ PORT: 0, persistence: null, log: silentLog });
    assert.equal(app.persistence, null);
    await app.close();
  });

  it('DB_PATH file persistence restores a session after restart', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'santa-test-'));
    cleanup.push(tempDir);
    const dbPath = join(tempDir, 'sessions.db');

    const app1 = createApp({ PORT: 0, DB_PATH: dbPath, log: silentLog });
    const created = app1.store.createSession({
      participate: true,
      event: { name: null, game: null, theme: null, banner: null },
      name: 'Host',
      nameKey: 'host',
      funFact: 'fact',
    });
    assert.equal(app1.store.size(), 1);
    await app1.close();

    const app2 = createApp({ PORT: 0, DB_PATH: dbPath, log: silentLog });
    assert.equal(app2.store.size(), 1);
    const restored = app2.store.exportSession(created.code);
    assert.ok(restored);
    assert.equal(restored.code, created.code);
    await app2.close();
  });

  it('BANNER_DIR null creates catalog with no banners', async () => {
    const app = createApp({ PORT: 0, DB_PATH: ':memory:', BANNER_DIR: null, log: silentLog });
    assert.deepEqual(app.banners.list(), []);
    await app.close();
  });

  it('BANNER_DIR with real directory lists banners', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'santa-banners-'));
    cleanup.push(tempDir);
    writeFileSync(join(tempDir, 'test.png'), Buffer.alloc(100));

    const app = createApp({ PORT: 0, DB_PATH: ':memory:', BANNER_DIR: tempDir, log: silentLog });
    const list = app.banners.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].name, 'test.png');
    await app.close();
  });

  it('listen starts server on given port', async () => {
    const app = createApp({ PORT: 0, DB_PATH: ':memory:', log: silentLog });
    const port = await app.listen(0);
    assert.ok(port > 0);
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(res.status, 200);
    await app.close();
  });

  it('listen uses config PORT when no argument given', async () => {
    const app = createApp({ PORT: 0, DB_PATH: ':memory:', log: silentLog });
    const port = await app.listen();
    assert.ok(port > 0);
    await app.close();
  });

  it('close shuts down server and cleans up resources', async () => {
    const app = createApp({ PORT: 0, DB_PATH: ':memory:', log: silentLog });
    await app.listen(0);
    await app.close();
    assert.equal(app.store.size(), 0);
  });

  it('upgrade handler destroys sockets whose path is not /ws', async () => {
    const app = createApp({ PORT: 0, DB_PATH: ':memory:', log: silentLog });
    const port = await app.listen(0);

    const destroyed = await new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write('GET /not-ws HTTP/1.1\r\n');
        socket.write('Host: localhost\r\n');
        socket.write('Upgrade: websocket\r\n');
        socket.write('Connection: Upgrade\r\n');
        socket.write('\r\n');
      });

      socket.on('close', () => resolve(true));
      socket.on('error', () => resolve(true));
      setTimeout(() => reject(new Error('Socket not destroyed')), 1000);
    });

    assert.equal(destroyed, true);
    await app.close();
  });

  it('upgrade handler accepts /ws', async () => {
    const app = createApp({ PORT: 0, DB_PATH: ':memory:', log: silentLog });
    const port = await app.listen(0);

    const upgraded = await new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write('GET /ws HTTP/1.1\r\n');
        socket.write('Host: localhost\r\n');
        socket.write('Upgrade: websocket\r\n');
        socket.write('Connection: Upgrade\r\n');
        socket.write('Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n');
        socket.write('Sec-WebSocket-Version: 13\r\n');
        socket.write('\r\n');
      });

      let data = '';
      socket.on('data', (chunk) => {
        data += chunk.toString();
        if (data.includes('HTTP/1.1 101')) {
          socket.destroy();
          resolve(true);
        }
      });

      socket.on('error', () => resolve(false));
      setTimeout(() => reject(new Error('No upgrade response')), 1000);
    });

    assert.equal(upgraded, true);
    await app.close();
  });

  it('upgrade handler handles malformed URLs', async () => {
    const app = createApp({ PORT: 0, DB_PATH: ':memory:', log: silentLog });
    const port = await app.listen(0);

    const destroyed = await new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write('GET // HTTP/1.1\r\n');
        socket.write('Host: localhost\r\n');
        socket.write('Upgrade: websocket\r\n');
        socket.write('Connection: Upgrade\r\n');
        socket.write('\r\n');
      });

      socket.on('close', () => resolve(true));
      socket.on('error', () => resolve(true));
      setTimeout(() => reject(new Error('Socket not destroyed')), 1000);
    });

    assert.equal(destroyed, true);
    await app.close();
  });
});
