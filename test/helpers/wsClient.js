// Promise-based WS test client and HTTP shortcuts — see plan-impl.md §11.1
import { WebSocket } from 'ws';
import { createBody, person } from './fixtures.js';

const open = new Set();

export async function openSocket(wsUrl, { auth, autoPong = true } = {}) {
  const ws = new WebSocket(wsUrl, { autoPong });
  const messages = [];
  const byType = new Map(); // type -> { frames: [], cursor: 0, waiters: [] }
  const slot = (type) => {
    if (!byType.has(type)) byType.set(type, { frames: [], cursor: 0, waiters: [] });
    return byType.get(type);
  };

  const closed = new Promise((resolve) => {
    ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });

  ws.on('message', (data) => {
    const frame = JSON.parse(data.toString());
    messages.push(frame);
    const s = slot(frame.type);
    s.frames.push(frame);
    while (s.waiters.length && s.cursor < s.frames.length) s.waiters.shift()(s.frames[s.cursor++]);
  });

  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.on('error', () => {});

  const client = {
    ws,
    messages,
    closed,
    send: (obj) => ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)),
    // Resolves with the next frame of this type that hasn't been consumed yet, including ones that arrived earlier.
    next(type, { timeout = 1000 } = {}) {
      const s = slot(type);
      if (s.cursor < s.frames.length) return Promise.resolve(s.frames[s.cursor++]);
      return new Promise((resolve, reject) => {
        const waiter = (frame) => { clearTimeout(timer); resolve(frame); };
        const timer = setTimeout(() => {
          s.waiters.splice(s.waiters.indexOf(waiter), 1);
          reject(new Error(`timed out waiting for '${type}'`));
        }, timeout);
        s.waiters.push(waiter);
      });
    },
    // Rejects if an unconsumed frame of this type is present or arrives within the window.
    async none(type, { within = 150 } = {}) {
      await new Promise((r) => setTimeout(r, within));
      const s = slot(type);
      if (s.cursor < s.frames.length) throw new Error(`unexpected '${type}' frame: ${JSON.stringify(s.frames[s.cursor])}`);
    },
    all: (type) => messages.filter((m) => m.type === type),
    // Resolves once a frame of this type matching pred has been seen (consumed or not).
    async waitFor(type, pred, { timeout = 1000 } = {}) {
      const deadline = Date.now() + timeout;
      for (;;) {
        const hit = client.all(type).find(pred);
        if (hit) return hit;
        if (Date.now() > deadline) throw new Error(`timed out waiting for matching '${type}'`);
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    close: () => { ws.close(); return closed; },
  };

  open.add(client);
  closed.then(() => open.delete(client));
  if (auth) client.send({ type: 'auth', ...auth });
  return client;
}

export function closeAllClients() {
  for (const c of open) c.ws.terminate();
  open.clear();
}

async function post(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, body: await res.json() };
}

export const createSession = (base, body = createBody()) => post(`${base}/api/sessions`, body);

// The host never learns a guest's token (it only travels by email), so tests read it from the store.
export function inviteGuest(store, code, hostToken, name, funFact = '') {
  const { participantId } = store.invite(code, hostToken, person(name, funFact));
  const { token } = store.exportSession(code).participants.find((p) => p.id === participantId);
  return { name, pid: participantId, token };
}

export async function setupRoom(srv, { hostParticipates = true, guests = 4 } = {}) {
  const created = await createSession(srv.base, createBody({ participate: hostParticipates }));
  const { code, hostToken, participantId } = created.body;
  const host = { name: hostParticipates ? 'Host' : null, token: hostToken, pid: participantId };
  host.ws = await openSocket(srv.wsUrl, { auth: { code, token: hostToken } });
  await host.ws.next('welcome');

  const people = [];
  for (let i = 1; i <= guests; i++) {
    const p = inviteGuest(srv.app.store, code, hostToken, `P${i}`, `fact ${i}`);
    p.ws = await openSocket(srv.wsUrl, { auth: { code, token: p.token } });
    await p.ws.next('welcome');
    people.push(p);
  }
  return { code, host, people };
}
