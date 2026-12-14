// createApp(): wires store + http + hub onto one http.Server — see plan-impl.md §10
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { defaultConfig } from './config.js';
import { createLogger } from './log.js';
import { createStore } from './store.js';
import { createPersistence } from './persist.js';
import { loadAssets } from './assets.js';
import { createBannerCatalog } from './banners.js';
import { createClientAddress, createHostGate, createHttpApp } from './http.js';
import { createHub } from './hub.js';

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));

// overrides: any config key (PORT, DB_PATH, BANNER_DIR, ...) on top of defaultConfig(),
// plus optional `log`, `store` and `persistence` instances
export function createApp(overrides = {}) {
  const { log: logOverride, store: storeOverride, persistence: persistenceOverride, ...configOverrides } = overrides;
  const config = { ...defaultConfig(), ...configOverrides };
  const log = logOverride ?? createLogger(config.LOG_LEVEL);
  const store = storeOverride ?? createStore({
    maxSessions: config.MAX_SESSIONS,
    maxParticipants: config.MAX_PARTICIPANTS,
    onListenerError: (err) => log.error('store_listener_error', { err }),
  });
  const banners = createBannerCatalog({ dir: config.BANNER_DIR });
  const assets = loadAssets({ publicDir });

  const persistence = persistenceOverride !== undefined ? persistenceOverride
    : createPersistence({ dbPath: config.DB_PATH, store, log });

  if (persistence) {
    const restored = store.restoreSessions(persistence.loadAll());
    log.info('sessions_restored', { restored: restored.length });
  }

  const server = http.createServer(createHttpApp({
    store, publicDir, log, banners, persistence, canHostFrom: createHostGate(config.ALLOWED_HOST_IPS),
    clientAddress: createClientAddress(config.TRUSTED_PROXY_IPS), assets,
  }));
  const hub = createHub({ store, heartbeatMs: config.HEARTBEAT_MS, authTimeoutMs: config.AUTH_TIMEOUT_MS, log });

  // Must never throw: an exception here is uncaught and takes down the process (and every session).
  server.on('upgrade', (req, socket, head) => {
    let pathname = null;
    try { pathname = new URL(req.url, 'http://x').pathname; } catch { /* malformed URL, e.g. "//" */ }
    if (pathname === '/ws') hub.handleUpgrade(req, socket, head);
    else socket.destroy();
  });

  return {
    server,
    store,
    hub,
    config,
    persistence,
    banners,
    assets,
    listen: (port = config.PORT) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, () => resolve(server.address().port));
    }),
    close: async () => {
      hub.closeAll();
      store.dispose();
      persistence?.close();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
