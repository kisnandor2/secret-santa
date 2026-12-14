# Secret Santa — Technical Implementation Spec

Companion to `plan.md`. `plan.md` describes *what* to build and why. This
document describes *how*: module boundaries, interfaces, wire protocol, state
machine, error model, and test harness. Where the two disagree, **this file is
authoritative** for technical detail.

---

## 0. Decisions that refine `plan.md`

| # | Decision | Reason |
|---|---|---|
| D1 | **Node 24 LTS** (`node:24-alpine`), not Node 20 | Node 20 went end-of-life in April 2026. Node 24 is the active LTS line. |
| D2 | **Express 5** | Current major version. Errors thrown in async route handlers reach the error middleware, so routes need no try/catch. |
| D3 | **ESM** (`"type": "module"`) for both server and browser | One module system. The browser uses `<script type="module">` with no bundler. |
| D4 | `draw.assign(ids, randomInt)` takes `randomInt(maxExclusive)`, not a float `random()` | No float-to-int bias, and it maps directly onto `crypto.randomInt`. |
| D5 | Session state (`store`) and socket handling (`hub`) are separate modules | `store` stays fully synchronous with no I/O, so it can be unit-tested and the draw race is safe by construction. |
| D6 | Client identity is stored in `sessionStorage` (auto-resume) **and** `localStorage` (offer to resume) | Tabs in one browser share `localStorage`, so storing it there alone would break multi-tab rehearsals. See §8.3. |
| D7 | After authenticating, the server sends `welcome { role, state, ... }` | One message for the client to start from, replacing `waiting`/`joined_ack`. |
| D8 | Timers are injected into `store`; tests use a hand-written fake timer | Independent of how `mock.timers` behaves in a given Node version, and fully deterministic. |
| D9 | Strict CSP, with no inline script or style | Defense in depth for the one real threat, XSS through names and fun facts. |
| D10 | Sessions are optionally persisted to SQLite (`node:sqlite`, built into Node 24) via a listener on `store`'s existing events, not by making `store` do I/O | Keeps `store` synchronous and I/O-free (D5) so it stays unit-testable; persistence is a separate module (`persist.js`) the store doesn't know about. |
| D11 | A closed session is archived forever (`sessions_archive`/`participants_archive`), looked up by `(code, token)` — one token, one result, never a list | The token is already this app's only credential (128-bit, unguessable) and the client already holds it; reusing it needs no new auth concept. The event is single-purpose and torn down after Christmas, so "forever" is an acceptable retention choice here, not a general pattern. |

---

## 1. Repository layout

```
secret_santa/
├── plan.md
├── plan-impl.md
├── package.json
├── package-lock.json
├── Dockerfile
├── docker-compose.yml
├── .dockerignore
├── server.js                    # process entry: config, listen, signals
├── src/
│   ├── config.js                # env → frozen config object
│   ├── errors.js                # AppError + ERR catalogue
│   ├── validate.js              # input normalization/validation (pure)
│   ├── codes.js                 # session code + token + id generation
│   ├── draw.js                  # uniform single-cycle assignment (pure)
│   ├── store.js                 # session state machine (pure, sync, event-emitting)
│   ├── persist.js               # SQLite mirror of store sessions, for restart survival
│   ├── hub.js                   # WebSocket server: auth, registry, fan-out, heartbeat
│   ├── http.js                  # Express app: routes, security headers, static
│   ├── app.js                   # createApp(): wires store + http + hub onto one http.Server
│   └── log.js                   # one-line JSON logger (never logs secrets)
├── public/
│   ├── index.html
│   ├── style.css
│   ├── js/
│   │   ├── main.js              # bootstrap + view router
│   │   ├── api.js               # fetch wrappers for HTTP endpoints
│   │   ├── socket.js            # WS client with auth + reconnect/backoff
│   │   ├── identity.js          # session/local storage of {code, token, role}
│   │   ├── dom.js               # el() helper: textContent-only DOM building
│   │   ├── views.js             # render functions per view
│   │   └── reveal.js            # gift-box animation + confetti
│   └── vendor/
│       └── confetti.browser.min.js   # canvas-confetti@1.9.3, committed with license header
└── test/
    ├── helpers/
    │   ├── rng.js               # seeded randomInt (mulberry32)
    │   ├── fakeTimers.js        # deterministic setTimeout/clearTimeout/now
    │   ├── server.js            # startTestServer(): real app on port 0
    │   └── wsClient.js          # promise-based WS test client
    ├── validate.test.js
    ├── draw.test.js
    ├── store.test.js
    ├── persist.test.js
    ├── http.test.js
    ├── ws.test.js
    └── e2e/
        └── flow.test.js         # optional, Playwright
```

**Dependency rule:** `draw`, `validate`, `codes`, and `errors` are leaves.
`store` depends only on those. `hub` and `http` depend on `store`. `persist`
depends only on `store`'s public API (`on`, `exportSession`). `app`
depends on everything. Nothing in `src/` imports from `public/` or `test/`.

---

## 2. `package.json`

```json
{
  "name": "secret-santa",
  "private": true,
  "type": "module",
  "engines": { "node": ">=24" },
  "scripts": {
    "start": "node server.js",
    "test": "node --test --test-reporter=spec 'test/*.test.js'",
    "test:e2e": "node --test --test-reporter=spec 'test/e2e/*.test.js'",
    "test:all": "npm test && npm run test:e2e"
  },
  "dependencies": {
    "express": "^5.1.0",
    "ws": "^8.18.0"
  },
  "devDependencies": {
    "playwright": "^1.48.0"
  }
}
```

Glob patterns are quoted so that Node expands them, not the shell. That keeps
the behavior identical on every OS. `canvas-confetti` isn't a dependency: its
browser build is committed under `public/vendor/`.

---

## 3. Configuration (`src/config.js`)

Configuration is read from `config/santa.json` at startup. The path can be
overridden with the `CONFIG_FILE` environment variable. Docker publishing
settings (`HOST_PORT`, `HOST_BIND`) remain in the environment.

| JSON key | Default | Meaning |
|---|---|---|
| `server.port` | `3000` | HTTP listen port inside the container |
| `server.logLevel` | `info` | `debug` \| `info` \| `warn` \| `error` |
| `limits.maxSessions` | `20` | Concurrent live sessions |
| `limits.maxParticipants` | `50` | Per session, including a participating host |
| `hosting.allowedIps` | `[]` | IP addresses that may create sessions, plus loopback (`127.0.0.1`, `::1`) |
| `storage.dbPath` | `data/sessions.db` | SQLite file for session persistence |
| `storage.bannerDir` | `null` | Folder with banner images (png/jpg/webp, at most 1 MB each) |

Internal timings not in the config file: `HEARTBEAT_MS: 30000`, `AUTH_TIMEOUT_MS: 5000`.

`loadConfig(env = process.env, readFile)` reads and validates the config file,
returning `Object.freeze({...})` with flat keys (`PORT`, `LOG_LEVEL`,
`MAX_SESSIONS`, `MAX_PARTICIPANTS`, `ALLOWED_HOST_IPS`, `DB_PATH`, `BANNER_DIR`).
An invalid value fails fast at startup with a clear message. Tests pass explicit
overrides to `createApp()` and never touch `process.env`.

---

## 4. Error model (`src/errors.js`)

```js
export class AppError extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status; }
}

export const ERR = Object.freeze({
  INVALID_INPUT:       { status: 400, message: 'Invalid input.' },
  FORBIDDEN:           { status: 403, message: 'Only the host can do that.' },
  HOST_NOT_ALLOWED:    { status: 403, message: 'Hosting is only available from approved addresses.' },
  NOT_FOUND:           { status: 404, message: 'Session not found. Check the code.' },
  NAME_TAKEN:          { status: 409, message: 'That name is already taken in this session.' },
  ALREADY_DRAWN:       { status: 409, message: 'The draw has already happened.' },
  SESSION_FULL:        { status: 409, message: 'This session is full.' },
  TOO_FEW:             { status: 409, message: 'At least 3 participants are needed to draw.' },
  CANNOT_REMOVE_HOST:  { status: 409, message: 'The host cannot be removed.' },
  UNKNOWN_PARTICIPANT: { status: 404, message: 'No such participant.' },
  UNKNOWN_BANNER:      { status: 400, message: 'That banner is not available.' },
  WRONG_STAGE:         { status: 409, message: 'That is not possible at this stage of the session.' },
  GIFTS_MISSING:       { status: 409, message: 'Every participant needs a gift before the presents can be opened.' },
  NOT_ALL_OPENED:      { status: 409, message: 'Open every gift before delivering them.' },
  UNKNOWN_GIFT:        { status: 404, message: 'No such gift.' },
  NOT_DELIVERED:       { status: 409, message: 'Gifts have not been delivered yet.' },
  SESSION_LIMIT:       { status: 503, message: 'Too many active sessions. Try again later.' },
});

export const fail = (key, message) => { throw new AppError(key, message ?? ERR[key].message, ERR[key].status); };
```

- HTTP: the error middleware maps an `AppError` to `res.status(e.status).json({ error: e.code, message: e.message })`.
  The body-parser errors `entity.parse.failed` and `entity.too.large` become `400 INVALID_INPUT`.
  Anything else becomes `500 { error: "INTERNAL" }` and is logged with its stack trace.
- WS: an `AppError` thrown while handling a client message becomes
  `{ type: "error", re: <client msg type>, error: e.code, message }`. The socket stays open.

---

## 5. Pure modules

### 5.1 `src/validate.js`

```js
normalizeCode(raw)            // → "FROSTY-427"  | fail INVALID_INPUT
parseName(raw)                // → { name, nameKey } | fail INVALID_INPUT
parseFunFact(raw)             // → string (may be "") | fail INVALID_INPUT
parseEventName(raw)           // → string | null | fail INVALID_INPUT
parseTheme(raw)               // → theme id | null | fail INVALID_INPUT
parseBanner(raw)              // → banner name | null | fail UNKNOWN_BANNER
parseGiftText(raw)            // → string | fail INVALID_INPUT; keeps line breaks (see below)
parseCreateBody(body)         // → { participate: true|false, event, name?, nameKey?, funFact? }
parseJoinBody(body)           // → { name, nameKey, funFact }
```

Single-line fields (names, fun facts, event names) collapse all whitespace into
single spaces. A gift is often a poem, so `parseGiftText` keeps its lines: it
turns `\r\n` and `\r` into `\n` and tabs into two spaces, strips trailing
whitespace on each line, allows at most one blank line in a row, trims the whole
text, and rejects every other control or invisible character. 1–800 code points,
a newline counting as one; 800 code points of 4-byte characters still fit the
4 kB WebSocket frame limit.

Rules:
- `typeof raw === 'string'` is required. Anything else is `INVALID_INPUT`.
- `clean(s) = s.normalize('NFC').replace(/\s+/g, ' ').trim()`.
- Reject control characters and bidi overrides: `/[\u0000-\u001F\u007F-\u009F...]/`.
- Length is counted in code points (`[...s].length`): name 1–40, funFact 0–200,
  eventName 1–60, gift 1–800.
- `nameKey = name.replace(/[‌‍]/g, '').toLocaleLowerCase('und')` for uniqueness checks.
- Code: `raw.trim().toUpperCase()` must match `/^[A-Z]{3,10}-\d{3}$/`.
- `participate` defaults to `true` when absent. An explicit `false` ignores
  `name` and `funFact` even if they're present.

### 5.2 `src/codes.js`

```js
export function createCodeGen(randomInt = crypto.randomInt) {
  return () => `${WORDS[randomInt(WORDS.length)]}-${100 + randomInt(900)}`;
}
export const newToken = () => crypto.randomBytes(16).toString('base64url'); // 128-bit
export const newId    = () => crypto.randomUUID();
export function tokenEquals(a, b) {               // constant-time for equal lengths
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const A = Buffer.from(a), B = Buffer.from(b);
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}
```

`WORDS` is a fixed list of 32 festive words, each 3–10 letters long (e.g.
FROSTY, JINGLE, TINSEL, COCOA, SLEIGH…). That gives 32 × 900 = 28,800 codes. The
store retries on collision up to 10 times, then throws `SESSION_LIMIT`.
Session codes aren't secrets: the tokens are. A guessed code only lets
someone *join*, which the host can see and undo with remove.

### 5.3 `src/draw.js`

```js
/**
 * Seat everyone in a uniformly random circle (Fisher–Yates), then each person
 * gives to the next one. Every n-cycle comes from exactly n rotations of the
 * seating, so all (n-1)! cycles are equally likely.
 * @param {readonly string[]} ids  length >= 2
 * @param {(maxExclusive:number)=>number} randomInt
 * @returns {Map<string,string>} giver id → receiver id
 */
export function assign(ids, randomInt) {
  if (ids.length < 2) throw new RangeError('need at least 2 ids');
  const a = [...ids];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);             // 0 <= j <= i
    [a[i], a[j]] = [a[j], a[i]];
  }
  return new Map(a.map((id, k) => [id, a[(k + 1) % a.length]]));
}

/**
 * Shuffles an array in place (Fisher–Yates).
 * @param {any[]} a
 * @param {(maxExclusive:number)=>number} randomInt
 * @returns {any[]} the same array, shuffled
 */
export function shuffle(a, randomInt) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
```

Properties guaranteed for n ≥ 3 (and tested):
- it's a bijection
- it has no fixed points
- it's one n-cycle
- it has no 2-cycles
- every cycle is equally likely, each with probability 1/(n−1)!

### 5.4 `src/themes.js` and `src/banners.js`

```js
// themes.js
export const THEMES = Object.freeze([
  Object.freeze({ id: 'classic', label: 'Classic Christmas' }),
  Object.freeze({ id: 'frost', label: 'Winter frost' }),
  Object.freeze({ id: 'cabin', label: 'Cosy cabin' }),
  Object.freeze({ id: 'minimal', label: 'Minimal' }),
]);
export const themeById = (id) => THEMES.find((t) => t.id === id) ?? null;

// banners.js
export function createBannerCatalog({ dir, fs = nodeFs }) {
  // Lists banner images in `dir`: png/jpg/webp, up to 1 MB, safe names only.
  // A `null` dir means no banners. The folder is read on every call, so files
  // an admin adds or removes show up without a restart.
  return { list(), resolve(name) };
}
```

The catalog throws if `dir` is not null and not a directory. The `list()`
result is `[{ name, path, size }]` sorted by name. `resolve(name)` returns
`{ name, path, size }` or `null`.

---

### 5.5 `src/images.js`

`parseImage(buffer)` → `{ type, bytes }` or `fail`. The type comes from the
file's own signature (PNG, JPEG, WebP), never its name or the request's claim;
at most 5 MB (`IMAGE_TOO_LARGE`), anything else `UNSUPPORTED_IMAGE`. The bytes
come back without metadata: PNG text, time and EXIF chunks, JPEG APP1–APP13/APP15
segments and comments (APP0 and APP14 stay), WebP EXIF and XMP chunks with their
VP8X flags cleared. A damaged file is refused rather than passed through.

## 6. `src/store.js` — session state machine

### 6.1 Factory

```js
export function createStore({
  ttlMs,                       // 120 * 60_000
  maxSessions,                 // 20
  maxParticipants,             // 50
  randomInt = crypto.randomInt,
  genCode   = createCodeGen(randomInt),
  genToken  = newToken,
  genId     = newId,
  timers    = { setTimeout, clearTimeout },
  now       = Date.now,
}) → Store
```

### 6.2 Internal shape

```js
/** @typedef {{ id, token, name, nameKey, funFact, isHost: boolean, assignedTo: string|null }} Participant */
/** @typedef {{ id, text, opened: boolean }} Gift */
/** @typedef {{
 *   code, hostToken, hostParticipantId: string|null, createdAt: number,
 *   state: 'waiting'|'drawn'|'opened'|'delivered',
 *   event: { name: string|null, theme: string|null, banner: string|null },
 *   participants: Map<string, Participant>,   // insertion order = join order
 *   gifts: Map<giverId, Gift>,
 *   boardOrder: string[],                     // shuffled gift giver ids, set at opening
 *   claimed: Set<string>                      // participant ids who opened their own gift
 * }} Session */
const sessions = new Map();   // code → Session
```

A participating host's `Participant.token` **is** `hostToken`, so the host
only ever uses one token. Sessions never expire; they are only deleted when
the host closes them.

### 6.3 Public API

All methods are **synchronous**. Mutating methods emit events *after* the state
change is complete.

| Method | Auth | Allowed in | Effect / return | Errors |
|---|---|---|---|---|
| `createSession(parsedCreate)` | – | – | Creates the session and adds the host as a participant if they participate. → `{ code, hostToken, participantId \| null }` | `SESSION_LIMIT` |
| `join(code, parsedJoin)` | – | `waiting` | Adds a participant → `{ participantId, token }`. Emits `participants_changed`. | `NOT_FOUND`, `ALREADY_DRAWN`, `NAME_TAKEN`, `SESSION_FULL` |
| `authenticate(code, token)` | token | any | → `{ role: 'host'\|'participant', participantId \| null }` or `null` | `NOT_FOUND` |
| `removeParticipant(code, token, id)` | host | `waiting` | Deletes the participant. Emits `removed`, then `participants_changed`. | `FORBIDDEN`, `ALREADY_DRAWN`, `UNKNOWN_PARTICIPANT`, `CANNOT_REMOVE_HOST` |
| `draw(code, token, deadline)` | host | `waiting` | Sets `state = 'drawn'` **first**, then the deadline and `assignedTo` on everyone. Emits `drawn`. | `FORBIDDEN`, `ALREADY_DRAWN`, `TOO_FEW` |
| `setDeadline(code, token, deadline)` | host | `drawn` | Moves the deadline. Emits `deadline_changed`. | `FORBIDDEN`, `WRONG_STAGE` |
| `writeGift(code, token, text)` | participant | `drawn` | Writes or rewrites the gift for the participant's match, before or after the deadline. Emits `gift_written { participantId }` (the giver). | `FORBIDDEN`, `WRONG_STAGE` |
| `openPresents(code, token)` | host | `drawn` | Sets `state = 'opened'`, shuffles `boardOrder`. Emits `opened`. | `FORBIDDEN`, `WRONG_STAGE`, `GIFTS_MISSING` |
| `unwrapGift(code, token, giftId)` | host | `opened` | Marks one gift as opened. Emits `gift_unwrapped`. | `FORBIDDEN`, `WRONG_STAGE`, `UNKNOWN_GIFT` |
| `deliver(code, token)` | host | `opened` | Sets `state = 'delivered'`. Emits `delivered`. | `FORBIDDEN`, `WRONG_STAGE`, `NOT_ALL_OPENED` |
| `claimGift(code, token)` | participant | `delivered` | Marks the receiver as having claimed their gift. → `{ text }`. Emits `gift_claimed`. | `FORBIDDEN`, `NOT_DELIVERED` |
| `close(code, token)` | host | any | Deletes the session. Emits `closed { reason: 'host' }`. | `FORBIDDEN`, `NOT_FOUND` |
| `eventOf(code)` | (caller) | any | → `{ name, theme, banner }` | `NOT_FOUND` |
| `stageOf(code)` | (caller) | any | → `{ state, deadline }`: what every member may know | `NOT_FOUND` |
| `publicView(code)` | – | any | → `{ event, joinable }`, for the join page | `NOT_FOUND` |
| `summaries()` | (overview) | – | → per live session: state, dates, event, counts | |
| `hostAccess(code)` | (overview) | any | → `{ hostToken, name }` | `NOT_FOUND` |
| `setEvent(code, event)` | (overview) | any | Replaces title, game name, theme, banner. Emits `event_changed`. | `NOT_FOUND` |
| `end(code)` | (overview) | any | Like `close`, without a token. Emits `closed { reason: 'host' }`. | `NOT_FOUND` |
| `remove(code)` | (overview) | any | Deletes without archiving. Emits `closed { reason: 'deleted' }`. | `NOT_FOUND` |

The overview methods take no token: their routes answer the hosting addresses only.
| `hostView(code)` | (caller) | any | → `{ state, expected, participants: [{ id, name, funFact, isHost, claimed }] }` (no tokens, no assignments) | `NOT_FOUND` |
| `matchFor(code, participantId)` | (caller) | drawn+ | → `{ assignedName, assignedFunFact }` or `null` | `NOT_FOUND` |
| `ownGift(code, participantId)` | (caller) | delivered | → `{ claimed, text }` or `null` | `NOT_FOUND` |
| `sentGift(code, participantId)` | (caller) | drawn+ | → the text this participant wrote, or `null` | `NOT_FOUND` |
| `board(code)` | (caller) | drawn/opened | → `[{ id, opened, text }]` or `[]` | `NOT_FOUND` |
| `participantName(code, participantId)` | (caller) | any | → string or `null` | |
| `on(listener)` | – | – | Subscribes. → `unsubscribe()` | |
| `size()` | – | – | Number of live sessions (for tests and `/healthz`) | |
| `dispose()` | – | – | Clears all sessions (for tests and shutdown) | |
| `exportSession(code)` | – | any | → full session snapshot (tokens, `assignedTo`, gifts) for `persist.js`, or `null` | |
| `restoreSessions(list)` | – | – | Rehydrates sessions from snapshots at startup. → `[code]` | |

`hostView`, `matchFor`, `ownGift`, `sentGift`, `board`, `stageOf`, `eventOf` and `participantName` don't
check authorization themselves. Only `hub` calls them, and only for a socket that
has already authenticated with the right role (§7.3).

Check order inside `join` matters, so that errors are deterministic:
`NOT_FOUND → ALREADY_DRAWN → SESSION_FULL → NAME_TAKEN`.

Check order inside `draw`:
`NOT_FOUND → FORBIDDEN → ALREADY_DRAWN → TOO_FEW`.

**Race safety:** `draw` contains no `await` and no callback between checking
`state === 'waiting'` and setting `state = 'drawn'`. Node runs one message
handler at a time, so two `start_draw` messages are serialized, and the second
is rejected with `ALREADY_DRAWN`. Keep this invariant. A comment in the code
must say so.

### 6.4 State machine

```
            createSession
                 │
                 ▼
          ┌────────────┐  join / removeParticipant
          │  waiting   │◄──────────────┐
          └─────┬──────┘───────────────┘
                │ draw (host, n ≥ 3)
                ▼
          ┌────────────┐  writeGift (givers, also after the deadline)
          │   drawn    │  setDeadline (host)
          └─────┬──────┘
                │ openPresents (host, all gifts in)
                ▼
          ┌────────────┐  unwrapGift (host)
          │   opened   │
          └─────┬──────┘
                │ deliver (host, all opened)
                ▼
          ┌────────────┐  claimGift (receivers)
          │ delivered  │
          └─────┬──────┘
                │
           close (host) from any state
                ▼
           (deleted — emits closed)
```

### 6.5 Events

```js
{ type: 'created', code }
{ type: 'participants_changed', code }
{ type: 'removed',  code, participantId }
{ type: 'drawn',    code }
{ type: 'gift_written', code, participantId }   // the giver
{ type: 'deadline_changed', code }
{ type: 'opened',   code }
{ type: 'gift_unwrapped', code }
{ type: 'delivered', code }
{ type: 'gift_claimed', code, participantId }
{ type: 'closed',   code, reason: 'host' }
```

Events carry only identifiers. The hub pulls whatever view it needs. A
listener that throws is caught and logged, so it can't break the store.

### 6.6 Persistence

Sessions never expire; they are only deleted when the host closes them.
Persistence is handled by `src/persist.js` (§6.7).

### 6.7 `src/persist.js` — surviving a restart

```js
export function createPersistence({ dbPath, store, log, now }) → {
  loadAll(),                  // → snapshot[] for store.restoreSessions()
  getArchivedResult(code, token), // → { text } | null for a closed session
  close(),                    // unsubscribes from store and closes the DB handle
}
```

It's a plain listener on `store.on(...)`, so `store` itself stays synchronous
and I/O-free (D5, D10):

| Store event | Action |
|---|---|
| `created`, `participants_changed`, `removed`, `drawn`, `gift_written`, `opened`, `gift_unwrapped`, `delivered`, `gift_claimed` | `store.exportSession(code)`, then upsert the session's row and fully replace its participant and gift rows, inside one transaction |
| `closed` | Archive the session, then delete its live rows |

Uses `node:sqlite` (`DatabaseSync`, built into Node 24, no new dependency),
with schema version 5 (`PRAGMA user_version`): `sessions`, `participants`,
`gifts`, `gift_images` (live), plus `sessions_archive`, `participants_archive`,
`gifts_archive`, `gift_images_archive` (closed sessions, kept forever).
Participant rows have a `seq` column to preserve join order; the board order is
stored as JSON on the session row. A gift's `text` may be NULL (a photo-only
gift). Photos live in their own table: gift rows are rewritten on every change,
a photo row only on the `gift_written` event that changed it.

Versions 2 (no deadline), 3 (gift text required, no photos) and 4 (no game
name) are upgraded in place, in one transaction, by the steps in `UPGRADES`. Version 0 (the open-join
build) and 1 (the invite-only build) have other layouts: a database with app
tables and either of those versions is refused at startup, never migrated. The
database folder is created if it is missing. Writes are synchronous and transactional (`BEGIN`/`COMMIT`/`ROLLBACK`),
so a session's row is never left half-written. A write that fails *after*
startup is logged (`persist_failed`) and the in-memory store is unaffected —
persistence is a mirror, never a dependency of correctness while the process is up.

**Fail fast at startup:** opening the DB and running `CREATE TABLE IF NOT
EXISTS` (a real write) happens inside `createPersistence`'s constructor, not
lazily on the first event. If `DB_PATH` names a missing directory, a
read-only filesystem, or anything else that can't be opened and written to,
`createPersistence` throws immediately, naming `DB_PATH` and the underlying
error. `createApp` calls it before building the HTTP server, so the process
never starts listening — no half-up app silently running without
persistence.

**Startup (`app.js`):** `createPersistence(...)` is constructed right after
`store`, then `store.restoreSessions(persistence.loadAll())` runs before
`listen()`. `app.close()` calls `persistence.close()`.

Since the DB holds tokens in plaintext, `DB_PATH` must point at a volume no
one else can read; see §12.

### 6.8 Archive: looking up a gift after the session is gone (D11)

When `closed` runs (host close only, since sessions never expire), it first
copies whatever is currently on disk for that session into
`sessions_archive`/`participants_archive`/`gifts_archive`, then deletes the
live rows. This is the only place that writes the archive; the live tables and
`store.restoreSessions()` never see it.

`code` is **not** the archive's key: the 28,800-code space (§5.2) gets reused
over an event's lifetime, so the same code can belong to many archived
sessions over time. `sessions_archive` has its own surrogate
`archive_id INTEGER PRIMARY KEY AUTOINCREMENT`; `participants_archive` and
`gifts_archive` reference it, not `code`.

```js
persistence.getArchivedResult(code, token)  // → { text } | null
```

Looks up every archived session under `code` (most recent first), and within
each one, every participant, comparing `token` with `tokenEquals` (the same
constant-time comparison `store.authenticate` uses). Returns the first match
whose giver's gift resolves to a text — i.e. **one token → one gift**,
never a participant list, and never anyone else's gift. A wrong token, an
unknown code, or a session that closed before delivery all return `null`;
the HTTP layer turns that into a uniform 404, same as an unknown code
elsewhere, so there's nothing to distinguish by probing it.

HTTP:

| Method | Path | Request | Response |
|---|---|---|---|
| `GET` | `/api/sessions/:code/result?token=...` | – | `200 { text }`, or `404 NOT_FOUND` if there's nothing for that `(code, token)` pair |

Client (`identity.js`/`main.js`): a session that closes with a delivered result
no longer wipes the stored identity immediately. `main.js` calls
`GET .../result` with the token it already has; if a result comes back, it's
shown and the identity is *kept*, so the "Continue as X?" banner on a later
visit can show the same result again. If nothing comes back (never delivered,
wrong token), the identity is cleared.

---

## 7. `src/hub.js` — WebSocket layer

### 7.1 Factory

```js
export function createHub({ store, heartbeatMs, authTimeoutMs, log }) → {
  handleUpgrade(req, socket, head),   // called by app.js for path === '/ws'
  closeAll(code = 1001, reason = 'server shutting down'),
  stats() → { sockets, sessions },
}
```

It uses `new WebSocketServer({ noServer: true, maxPayload: 4096, clientTracking: true })`.
`app.js` sends upgrades for any path other than `/ws` to `socket.destroy()`.

### 7.2 Registry

```js
// code → { hosts: Set<WebSocket>, members: Map<participantId, Set<WebSocket>> }
const rooms = new Map();
```

Each socket holds `ws.ctx = { code, token, role, participantId, alive: true }`
after it authenticates. A participating host's socket is added to `hosts`
**and** to `members[hostParticipantId]`. That makes `connected` correct for
the host's own card and lets the same fan-out code deliver the host's result.

`connected(code, pid) = rooms.get(code)?.members.get(pid)?.size > 0`

### 7.3 Socket lifecycle

1. **Connection opens.** Start `authTimer = setTimeout(() => ws.close(1008, 'auth timeout'), authTimeoutMs)`.
2. **First message must be** `{ type: 'auth', code, token }`. Otherwise the server closes with `4001`.
   - `normalizeCode` fails or the session doesn't exist → close `4004`.
   - `store.authenticate` returns `null` → close `4001`.
   - Success: clear `authTimer`, set `ws.ctx`, register the socket, send the
     welcome sequence (§7.5), and broadcast `participants_update` to hosts,
     since `connected` changed.
3. **Later messages** are parsed as JSON. Invalid JSON or an unknown `type`
   gets an `error INVALID_INPUT` reply. Each message is sent to its handler,
   and any `AppError` becomes an `error` message.
4. **Socket closes.** Remove it from the registry and, if the session still
   exists, broadcast `participants_update` to hosts.
5. **Heartbeat.** Every `heartbeatMs`, any socket whose `alive` flag is still
   false is terminated. Every other socket has `alive` set to false and is
   sent `ws.ping()`, and its `pong` sets `alive` back to true. Browsers answer
   pings automatically, so the client needs no code for this.

### 7.4 Store event → wire fan-out

| Store event | Action |
|---|---|
| `participants_changed` | `participants_update` to every socket in `hosts` |
| `removed { participantId }` | That participant's sockets: send `removed`, then close `4011`. Drop them from the registry. |
| `drawn` | Every socket in `members[pid]`: `match` (`matchFor(pid)`). `stage` to everyone; `participants_update` and `board` to hosts. |
| `gift_written { participantId }` | The giver's sockets: `sent_gift`. `participants_update` and `board` to hosts. |
| `opened` | `stage` to everyone; `participants_update` and `board` to hosts. |
| `gift_unwrapped` | `participants_update` and `board` to hosts. |
| `deadline_changed` | `stage` to everyone. |
| `delivered` | `stage` to everyone; `participants_update` and `board` to hosts. Every socket in `members[pid]`: `own_gift` (`ownGift(pid)`). |
| `gift_claimed { participantId }` | That participant's sockets: `own_gift` (`ownGift(pid)`). Broadcast `participants_update` to hosts. |
| `closed { reason }` | Every socket in the room: `session_closed { reason }`, then close `4010`. Delete the room. |

### 7.5 Welcome sequence (on successful auth)

- **Everyone:** `welcome`, then `stage`.
- **Host:** then `participants_update` and `board`.
- **Anyone with a participantId** (a participating host too): `match` once drawn,
  `sent_gift` once they have written, `own_gift` once delivered.

The board, its counts and every opened gift go to hosts only. A participant
never learns anything about other people's gifts, not even how many are in.

This one sequence handles first connect, refresh, reconnect, and being
offline at draw time.

### 7.6 Close codes

| Code | Meaning | Client behavior |
|---|---|---|
| `1000/1001/1006…` | normal / network / server restart | Reconnect with backoff |
| `1008` | Auth timed out (e.g. phone suspended mid-connect) | Reconnect with backoff, keep identity |
| `4001` | Auth failed | Forget identity, go to landing ("Your session link is invalid") |
| `4004` | Session not found | Check archive; if no gift found, forget identity and go to landing ("Session ended or not found") |
| `4010` | Session closed (by host) | Check archive; if gift found, show it; otherwise forget identity and show "Session ended" |
| `4011` | Removed by host | Forget identity, show "The host removed you from this session" |

The client treats any close code from 4000 to 4999 as **terminal** and does
not reconnect.

---

## 8. Wire protocol

All frames are UTF-8 JSON objects with a string `type` field.

### 8.1 HTTP

| Method | Path | Request | Response |
|---|---|---|---|
| `POST` | `/api/sessions` | `{ participate?: boolean, name?, funFact?, eventName?, theme?, banner? }` | `201 { code, hostToken, participantId: string \| null }` |
| `POST` | `/api/sessions/:code/join` | `{ name: string, funFact?: string }` | `201 { code, participantId, token }` (`code` comes back normalized) |
| `GET`  | `/api/sessions/:code/result?token=...` | – | `200 { event, assignedName, assignedFunFact, text, image, sent, sentImage }`, or `200 null` when there is nothing to find — see §6.8 |
| `GET`  | `/api/capabilities` | – | `200 { canHost: boolean }` |
| `GET`  | `/api/decorations` | – | `200 { themes, banners }` |
| `GET`  | `/api/banners/:name` | – | `200` (image) or `404` |
| `GET`  | `/api/sessions/:code/public` | – | `200 { event, joinable }`: the look before joining, nothing about people; `{ event: null, joinable: false }` for an unknown or ended session |
| `GET`  | `/api/admin/sessions` | hosting address | `200 { live, ended }`: summaries with counts, never names or gifts |
| `POST` | `/api/admin/sessions/:code/host` | hosting address | `200 { code, hostToken, name }`: open that session as its host |
| `PUT`  | `/api/admin/sessions/:code/event` | hosting address, `{ eventName, gameName, theme, banner }` | `204`; everyone in it gets an `event` frame |
| `POST` | `/api/admin/sessions/:code/end` | hosting address | `204`: ended and archived, like End session |
| `DELETE` | `/api/admin/sessions/:code` | hosting address | `204`: gone for good, nothing archived |
| `DELETE` | `/api/admin/archive/:archiveId` | hosting address | `204`, or `404`: an ended session gone for good |
| `PUT`  | `/api/sessions/:code/gift-image` | raw PNG/JPEG/WebP ≤ 5 MB, `X-Santa-Token` | `204`; `413 IMAGE_TOO_LARGE`, `415 UNSUPPORTED_IMAGE` |
| `DELETE` | `/api/sessions/:code/gift-image` | `X-Santa-Token` | `204`; `400 GIFT_EMPTY` if nothing would be left |
| `GET`  | `/api/sessions/:code/gifts/:giftId/image` | `X-Santa-Token` | the photo; giver always, host once unwrapped, receiver once opened, else `403` |
| `GET`  | `/api/sessions/:code/result/image?which=received\|sent` | `X-Santa-Token` | an archived photo, or `404` |
| `GET`  | `/healthz` | – | `200 { ok: true, sessions: n }` |
| `GET`  | `/`, `/index.html` | – | The page, `no-store`, its links pointing at `/a/<release>/…` (§9.1) |
| `GET`  | `/a/<release>/*` | – | This release's files from `public/`, `immutable`, a year; another release: `404` |
| `GET`  | `/*` | – | Unversioned files from `public/` (`no-store`); unknown non-API paths serve the page. |

Every `/api/*` response sets `Cache-Control: no-store`. Unknown `/api/*` paths
return `404 { error: "NOT_FOUND" }`.

### 8.2 WebSocket messages

Client → server:

```ts
{ type: 'auth', code: string, token: string }          // must be first
{ type: 'start_draw', deadline: number }                // host; epoch ms, future, within a year
{ type: 'set_deadline', deadline: number }              // host, while gifts are written
{ type: 'write_gift', text: string }                    // participant
{ type: 'open_presents' }                               // host
{ type: 'unwrap_gift', id: string }                     // host
{ type: 'deliver' }                                     // host
{ type: 'claim_gift' }                                  // participant
{ type: 'remove_participant', id: string }              // host
{ type: 'close_session' }                               // host
```

Server → client:

```ts
{ type: 'welcome', role: 'host'|'participant', code: string,
  state: 'waiting'|'drawn'|'opened'|'delivered', participantId: string|null, name: string|null,
  event: { name: string|null, theme: string|null, banner: string|null } }

{ type: 'stage', state: string, deadline: number|null }  // everyone
{ type: 'event', event: { name, game, theme, banner } }  // everyone, when the overview changes it

{ type: 'participants_update', state: string, expected: number,
  participants: { id: string, name: string, funFact: string,
                  isHost: boolean, connected: boolean, claimed: boolean }[] }  // hosts only

{ type: 'board', state: string, expected: number,
  boxes: { id: string, opened: boolean, text: string|null }[] }   // hosts only

{ type: 'match', assignedName: string, assignedFunFact: string }  // own match only
{ type: 'sent_gift', text: string }                              // the gift this person wrote
{ type: 'own_gift', claimed: boolean, text: string|null }         // own gift after delivery
{ type: 'removed' }
{ type: 'session_closed', reason: 'host' }
{ type: 'error', re: string|null, error: string, message: string }
```

**Invariant (asserted in tests):** no server frame ever contains a `token`
other than in the HTTP response to its owner. No frame ever contains an
`assignedTo` field. A socket only ever receives the `match` for its own
`participantId`, and only its own `sent_gift` and `own_gift`. Only a host
socket ever receives `board`.

### 8.3 Client identity storage (`public/js/identity.js`)

The value stored is `{ code, token, role, name }`.

- On create or join, write it to **both** `sessionStorage['santa.id']` and
  `localStorage['santa.id']`. Update the URL to `/?s=<CODE>` with `history.replaceState`.
- On load:
  1. If `sessionStorage` has an identity, resume it automatically by
     connecting the WS. This is the refresh case.
  2. Otherwise, if `localStorage` has one, the landing page shows a banner
     **"Continue as Alice (FROSTY-427)? [Continue] [Start fresh]"**. This
     covers a closed tab without hijacking a second tab during a rehearsal.
  3. If the URL has `?s=CODE` and there's no identity, open the join form
     with the code filled in. The host's screen shows this link and a
     "Copy link" button.
- A terminal close code (4xxx) clears both storages — **except** `4010`
  (`session_closed`) and, when an identity is in play, `4004` ("session not
  found"): both check `GET /api/sessions/:code/result` (§6.8) first, and
  only clear storage if that comes back empty. `4010` is what a socket still
  open when the host closes gets; `4004` is what a **same-tab reload**
  afterward gets instead, since `sessionStorage` survives a reload and
  auto-resume (`1.` above) tries to reconnect to a session that's now gone —
  so that path needs the same fallback, not just the message handler. If a
  result comes back on either path, the identity is kept so "Continue" can
  show it again later; `2.` above (the "Continue" banner, reached once
  `sessionStorage` is actually gone, e.g. the tab was closed) does the same
  archive check before attempting a live reconnect, for exactly this reason.

All storage access is wrapped in try/catch. If storage isn't available, the
app still works, just without resuming.

### 8.4 Client view state machine (`public/js/main.js`)

```
landing ──Host──► hostCreate ──POST ok──► hostRoom(waiting) ──drawn──► hostRoom(drawn) ──opened──► hostRoom(opened) ──delivered──► hostRoom(delivered)
   │
   └─Participant─► join ──POST ok──► waiting ──match──► writing ──opened──► waiting for delivery ──own_gift──► delivered(box closed) ──tap──► delivered(opened)
any ──terminal close (delivered, result found in archive)──► ended(message + gift)
any ──terminal close (otherwise)──► ended(message)
```

- The view is derived from `(role, server state, local flags)`. The client
  never assumes state the server hasn't confirmed.
- On the host, the board shows one wrapped box per gift and "N more gifts
  expected" / "All in" (drawn); the host unwraps them one at a time and each
  plays in the gift dialog (opened); after delivery each card shows "gift
  waiting" or "gift opened".
- On a participant, `match` shows who to write for, the deadline and a
  countdown; after the deadline the page teases the latecomer, and still saves.
  Once opened, the participant waits; once delivered, they see one wrapped gift
  of their own and tap to open it. A participant never sees the board.
- The Draw button is enabled when `participants.length >= 3 && state === 'waiting'`.
  It opens a native `<dialog>` asking for the deadline (a week ahead at 18:00
  suggested). On confirm it sends `start_draw { deadline }` and disables the
  button until the `stage` frame arrives.
- Animations follow server frames, never local guesses: a box that turns from
  wrapped to opened on the host's board plays the unwrap; `stage` moving from
  `opened` to `delivered` plays the delivery shuffle; `own_gift` turning claimed
  plays the unwrap of one's own gift.
- Messages re-render the page while someone types: the focused field, its
  selection and the scroll position come back when the same view does.

### 8.5 WS client (`public/js/socket.js`)

- `connect({ code, token, onMessage, onTerminal, onStatus })`.
- URL: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`.
- It sends `auth` on `open`.
- Backoff on non-terminal close: 500 ms, 1 s, 2 s, 4 s, then every 5 s,
  with ±20% jitter. The counter resets after a successful `welcome`.
- `onStatus('connected'|'reconnecting')` controls the "reconnecting…" banner.

### 8.6 DOM safety (`public/js/dom.js`)

```js
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) node.append(c instanceof Node ? c : document.createTextNode(String(c ?? '')));
  return node;
}
```

**Rule:** `innerHTML`, `outerHTML`, `insertAdjacentHTML`, and `document.write`
aren't used anywhere in `public/js/`. A unit test greps for them and fails if
it finds one (§11.4).

### 8.7 Gift boxes and the gift dialog (`public/js/presents.js`)

- `giftBox({ opened, label, onOpen, big, disabled })`: box, lid and SVG bow; an
  opened gift keeps its box with the lid tipped open. A button when it has `onOpen`.
- `createGiftDialog()`: one modal. `show(text, { unwrap })` shakes the box, lifts
  the lid, then the text fills the dialog and scrolls inside it. A click outside
  or Escape closes it and cancels an unwrap still playing. Animations use the Web
  Animations API, so the sequence follows their `finished` promises, not timers.
- `prepareDelivery(boxes).play(target)`: copies the board's boxes into a layer of
  their own, shuffles them and sends them into `target`. Purely visual; the order
  is random on every screen and says nothing about who gets which gift.

---

### 8.8 Photo gifts (`public/js/photo.js`)

- `preparePhoto(file)`: decodes the chosen file (with the camera's rotation),
  shrinks it to at most 1600 px on its longer side and re-encodes it as JPEG.
  The canvas leaves the camera's metadata behind; the server strips again (§5.5).
- The writer offers "Add a photo" / "Replace photo" / "Remove photo". A photo is
  uploaded as soon as it is chosen; the `sent_gift` frame confirms it. "Remove
  photo" is disabled while the gift has no saved text, since a gift needs one or
  the other.
- Photos are fetched with the token in a header and shown from object URLs,
  cached by photo id and released when the person leaves the session.

## 9. `src/http.js` — Express app

```js
export function createHttpApp({ store, publicDir, log, banners, persistence, canHostFrom }) → express.Application
```

Middleware order:
1. `app.disable('x-powered-by')`.
2. Security headers on every response:
   ```
   Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self';
     img-src 'self' data:; connect-src 'self' ws: wss:; worker-src 'self' blob:;
     frame-ancestors 'none'; base-uri 'none'; form-action 'self'
   X-Content-Type-Options: nosniff
   Referrer-Policy: no-referrer
   ```
   `worker-src blob:` is there because canvas-confetti may render in a worker
   created from a blob URL.
3. `GET /healthz`.
4. Router `/api`: `express.json({ limit: '2kb', strict: true })`, then
   `no-store`, then the routes, then `404`.
5. `express.static(publicDir, { index: 'index.html', etag: true, maxAge: 0 })`.
6. SPA fallback: a `GET` for anything else returns `index.html`.
7. Error middleware (§4).

The route handlers are thin:

```js
api.get('/capabilities', (req, res) => res.json({ canHost: canHostFrom(req.socket.remoteAddress) }));

api.get('/decorations', (req, res) => res.json({
  themes: THEMES,
  banners: banners.list().map(b => b.name),
}));

api.get('/banners/:name', (req, res) => {
  const banner = banners.resolve(req.params.name);
  if (!banner) fail('NOT_FOUND', 'No such banner.');
  res.sendFile(path.resolve(banner.path), { headers: { 'Cache-Control': 'public, max-age=3600' } });
});

api.post('/sessions', (req, res) => {
  if (!canHostFrom(req.socket.remoteAddress)) fail('HOST_NOT_ALLOWED');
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

api.get('/sessions/:code/result', (req, res) => {
  const code = normalizeCode(req.params.code);
  const result = persistence?.getArchivedResult(code, req.query.token) ?? null;
  if (!result) fail('NOT_FOUND', 'No gift found for that session and token.');
  res.json(result);
});
```

**Hosting restrictions:** `POST /api/sessions` is only allowed from loopback
(`127.0.0.1`, `::1`) and the addresses in `hosting.allowedIps`. The check uses
the socket address (`req.socket.remoteAddress`); there is no proxy header trust.

---

### 9.1 Release-versioned assets (`src/assets.js`)

A CDN or browser cache must never mix files of two releases: an old `main.js`
talking to a new server sent messages the server no longer accepted.
`loadAssets({ publicDir })` hashes every file under `public/` once at startup
(12 hex characters of SHA-256 over names and contents) and rewrites the relative
`src`/`href` in `index.html` to `/a/<hash>/…`. Imports between modules are
relative, so they resolve under the same prefix: a page and every file it loads
always come from one release. The page is `no-store`; the prefixed files are
`public, max-age=31536000, immutable`; an unknown prefix is a plain `404`, so a
page from a previous release fails visibly instead of loading newer files.

## 10. `src/app.js` and `server.js`

```js
// src/app.js
export function createApp(overrides = {}) {
  const config = { ...loadConfig(), ...overrides };
  const log    = overrides.log ?? createLogger(config.LOG_LEVEL);
  const store  = overrides.store ?? createStore({ ttlMs: config.SESSION_TTL_MIN * 60_000, ... });
  const app    = createHttpApp({ store, publicDir, log });
  const server = http.createServer(app);
  const hub    = createHub({ store, heartbeatMs: config.HEARTBEAT_MS, authTimeoutMs: config.AUTH_TIMEOUT_MS, log });
  server.on('upgrade', (req, sock, head) => {   // must never throw: it would crash the process
    let pathname = null;
    try { pathname = new URL(req.url, 'http://x').pathname; } catch {}
    pathname === '/ws' ? hub.handleUpgrade(req, sock, head) : sock.destroy();
  });
  return {
    server, store, hub,
    listen: (port = config.PORT) => new Promise(r => server.listen(port, () => r(server.address().port))),
    close:  async () => { hub.closeAll(); store.dispose(); await new Promise(r => server.close(r)); },
  };
}
```

`server.js` creates the app with `createApp()` and calls `listen()`. On
`SIGTERM` or `SIGINT` it calls `close()`, with a 3 s hard `process.exit(0)`
fallback. On `uncaughtException` it logs the error and exits with status 1,
and Docker's restart policy brings the container back.

### 10.1 Logging (`src/log.js`)

Logs are one JSON line per event on stdout:
`{"t":"2026-12-12T10:00:00.000Z","lvl":"info","ev":"draw_done","code":"FROSTY-427","n":10}`.

**Never logged:** tokens, names, fun facts, assignments, or request bodies.
Logged: event name, session code, counts, error codes, and close codes. That
gives enough to debug the event without leaking who drew whom to anyone who
can read `docker logs`.

---

## 11. Test architecture

`npm test` runs on Node's built-in test runner with no extra dependencies.
The suite has to finish in under 5 s.

### 11.1 Helpers

```js
// test/helpers/rng.js — deterministic randomInt for reproducible draws
export function seededRandomInt(seed) {
  let s = seed >>> 0;
  const next = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
  return (max) => Math.floor(next() * max);
}

// test/helpers/fakeTimers.js
export function fakeTimers() → { setTimeout, clearTimeout, now, advance(ms), pending() }

// test/helpers/server.js
export async function startTestServer(overrides) → { base, wsUrl, app, close }
  // createApp({ PORT: 0, HEARTBEAT_MS: 200, AUTH_TIMEOUT_MS: 200, log: silentLog, ...overrides })

// test/helpers/wsClient.js
export async function openSocket(wsUrl, { auth } = {}) → {
  messages,                        // every parsed frame received, in order
  send(obj),
  next(type, { timeout = 1000 }),  // resolves with the next unseen frame of that type
  none(type, { within = 150 }),    // asserts no frame of that type arrives
  closed,                          // Promise<{ code, reason }>
  close(),
}
// http shortcuts
export const createSession = (base, body) => post(`${base}/api/sessions`, body);
export const join = (base, code, body) => post(`${base}/api/sessions/${code}/join`, body);
export async function setupRoom(base, wsUrl, { hostParticipates = true, joiners = 4 }) →
  { code, host: { token, pid, ws }, people: [{ name, token, pid, ws }] }
```

Each test file starts its own server in `before` and closes it in `after`,
and each test creates its own session. That keeps tests isolated without
restarting the server.

### 11.2 Unit test matrix

**`config.test.js`**
- Validates the config file schema: unknown keys, wrong types, missing required
  sections are rejected.
- IP list validation: valid IPs are accepted, invalid IPs are rejected.
- File not found and invalid JSON both throw clear errors.

**`validate.test.js`**
- Names: trim and collapse whitespace, the 1/40 length boundaries (40 accepted,
  41 rejected), and length counted in code points (emoji count as 1).
  Control characters and non-strings are rejected.
- Codes: `frosty-427` → `FROSTY-427`. `FROSTY427`, `F-1` and `""` are rejected.
- Event names, themes, banners: validation and blank handling.
- Gift text: 1-800 characters.
- Create body: `{}` means participate with a missing name, so it's rejected.
  `{ participate: false }` is OK. `{ participate: 'no' }` is rejected.

**`codes.test.js`**
- Codes match the expected format.
- Tokens are base64url strings.
- `tokenEquals` is constant-time and handles non-strings.

**`draw.test.js`**
- For n = 2..30, with 200 seeds each: bijective, no fixed points, a single
  n-cycle, and (for n ≥ 3) no 2-cycles.
- The same seed gives the same output.
- Uniformity for n = 4 with `seededRandomInt(42)`, 6000 runs: each of the 6
  possible cycles appears 1000 ± 200 times.
- n < 2 throws `RangeError`.

**`log.test.js`**
- JSON output format.
- Level filtering works.
- Never logs tokens, names, or assignments.

**`banners.test.js`**
- Lists banners from a directory.
- Rejects files over 1 MB.
- Resolves banner names to paths.

**`themes.test.js`**
- Theme list is frozen.
- `themeById` works.

**`errors.test.js`**
- Error codes map to status codes.
- `fail` throws AppError with the right fields.

**`store.test.js`** (`seededRandomInt`)
- Create, with the host participating: one participant, `isHost: true`, whose
  token equals `hostToken`.
- Create with the host opting out: 0 participants and `hostParticipantId === null`.
- Code collision: `genCode` returns `A-100, A-100, B-200`, so the second
  session gets `B-200`. A generator that always collides throws
  `SESSION_LIMIT` after 10 attempts.
- `join` error precedence, one case per code in the §6.3 order.
- `NAME_TAKEN` for `" ALICE "` against host `"Alice"`.
- `authenticate`: host token → host role. Participant token → participant
  role. Wrong token → `null`. A token from session A used in session B → `null`.
- `removeParticipant`: works and emits `removed` and then
  `participants_changed`. Removing the host gives `CANNOT_REMOVE_HOST`.
  Removing with a participant token gives `FORBIDDEN`. Removing after the
  draw gives `ALREADY_DRAWN`.
- `draw` thresholds: host participating + 2 joiners → OK. Host opted out + 2
  joiners → `TOO_FEW`. Host opted out + 3 joiners → OK.
- `draw` twice → `ALREADY_DRAWN`, with the assignments unchanged.
- `draw` with an opted-out host: the host never appears as a giver or a receiver.
- Gift stages: `writeGift` works in drawn, rejected in other stages. `openPresents`
  rejected if gifts missing. `unwrapGift` works in opened. `deliver` rejected if
  not all opened. `claimGift` works in delivered.
- `matchFor`, `ownGift`, `board` return the right data for each stage.
- `hostView` never contains `token`, `nameKey`, or `assignedTo`.
- Sessions never expire; only the host closes them.
- `dispose` leaves `size()` at 0.
- A listener that throws doesn't stop other listeners from running.

**`persist.test.js`**

Uses a real SQLite file in a temp directory (`fs.mkdtempSync`), never
`:memory:`, since the point is surviving a process restart.

- All state-changing events mirror the full session (including tokens,
  `assignedTo`, and gifts) into SQLite; `closed` archives then deletes it.
- A second `createStore` + `createPersistence` pointed at the same file
  restores a session via `restoreSessions(persistence.loadAll())`, with
  `authenticate`, `matchFor`, `ownGift`, and `hostView` all matching the
  pre-restart store.
- Full app-level restart: `startTestServer({ DB_PATH })`, create/join/draw/write/open/deliver
  over real HTTP/WS, `app.close()` (simulating a crash — no `closed` event),
  then a second `startTestServer({ DB_PATH })` against the same file. A
  participant's gift after reconnecting matches what they had before the restart.
- Two sessions in the same DB file persist, close, and restore independently
  (closing one doesn't touch the other's rows).
- `createPersistence` (and `createApp`, transitively) throws immediately,
  naming `DB_PATH`, if the DB file can't be opened and written to (e.g. a
  missing directory) — and never reaches `listen()`.
- Archive (§6.8): a closed, delivered session's gift is retrievable per
  participant by their own token, never anyone else's, and never a list. A
  session closed before delivery has no archived result. A session code reused
  for an unrelated later session doesn't leak the old archive into a lookup
  against the new one (`archive_id`, not `code`, scopes each archived session).
  `GET /api/sessions/:code/result` is a uniform 404 for a wrong token, a
  missing token.

### 11.3 Integration tests

**`http.test.js`**
- `/healthz` returns 200. `/` returns HTML with a `Content-Security-Policy` header.
- `/api/capabilities` returns `{ canHost }` based on the socket address.
- `/api/decorations` returns themes and banner names.
- `/api/banners/:name` serves a banner image or 404.
- A create/join round-trip returns the documented status codes and bodies.
- Every error code reachable over HTTP returns `{ error, message }` with the
  right status.
- Malformed JSON and a body over 2 kB both return 400 `INVALID_INPUT`.
- `/api/*` responses carry `Cache-Control: no-store`. Unknown `/api/x`
  returns 404 JSON.
- An XSS-shaped name round-trips unchanged as JSON data.
- Hosting restrictions: POST /api/sessions from a non-loopback address not in
  allowedIps gets 403 HOST_NOT_ALLOWED.

**`app.test.js`**
- Wires store, http, hub onto one server.
- Persistence is created when DB_PATH is set.
- Sessions are restored on startup.

**`static.test.js`**
- Static files are served from public/.
- SPA fallback works for unknown paths.

**`ws.test.js`**
- **Auth:**
  - no auth within `AUTH_TIMEOUT_MS` → closed with 1008 (retryable)
  - bad token → 4001
  - unknown code → 4004
  - first message not `auth` → 4001
  - a request to `/other` fails to upgrade
- **Presence:** the host receives `participants_update` when a participant
  connects (`connected: true`) and after they close (`connected: false`).
- **Authz:** `start_draw`, `remove_participant`, and `close_session` sent
  from a participant socket each get `error FORBIDDEN`.
- **Happy path, host participating:** host + 4 joiners connected, `start_draw`,
  each writes a gift, host opens presents, unwraps each, delivers.
  - Each participant receives `match`, `board` updates, `own_gift`.
  - The host receives `board` and `participants_update` throughout.
  - Collecting the 5 matches as (own name → assignedName) gives a single
    5-cycle with no one assigned to themselves.
- **Happy path, host opted out:** host + 5 joiners.
  - The host receives `board` and `participants_update`, never `match`.
  - No match names the host.
- **Privacy sweep** after both happy paths, over every frame seen by every
  socket:
  - no `token` field
  - no `assignedTo` field
  - each socket sees at most one distinct `match`, matching
    `store.matchFor(itsPid)`
  - each socket sees at most one `own_gift`, matching `store.ownGift(itsPid)`
- **Race:**
  - Two host sockets each send `start_draw` in the same tick, and one socket
    sends it twice back-to-back.
  - The draw happens exactly once: every member gets exactly one
    `match`, and the losing requests get `error ALREADY_DRAWN`.
- **Reconnect after draw:** close a participant's socket, open a new one with
  the same token, and get `welcome { state: 'drawn' }` with a `match`
  identical to the first.
- **Offline at draw time:** a participant who joined over HTTP but had no
  open socket gets their match on their first connect after the draw.
- **Host reconnect:**
  - Before the draw, a new host socket gets `participants_update` and can draw.
  - After the draw, a participating host gets the same `match`.
- **Two tabs:**
  - The same token on 2 sockets shows as one participant entry.
  - Closing one socket leaves `connected: true`. Closing both gives `false`.
  - Both sockets receive the match and gift.
- **Remove:**
  - The removed person's sockets get `removed` and then close with 4011.
  - The host list shrinks.
  - That person's token is then rejected with 4001.
- **Close:**
  - Every socket gets `session_closed { reason: 'host' }` and closes with 4010.
  - A later HTTP join returns 404.
- **Heartbeat:** with `HEARTBEAT_MS = 200`, a socket that has automatic pong
  disabled is terminated within 2 intervals, and the host sees `connected: false`.
- **Bad frames:** invalid JSON and unknown `type` each give
  `error INVALID_INPUT`, and the socket stays open.

### 11.4 Static guard test (inside `validate.test.js` or its own file)
- Read every file in `public/js/*.js` and assert that none contains
  `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or `document.write`.
- Assert that `public/index.html` contains no inline `<script>` without `src`
  and no `style=` attribute, since the CSP would block them anyway.

### 11.5 E2E (`test/e2e/flow.test.js`, Playwright)

Run with `npx playwright install chromium` once, then `npm run test:e2e`.

- Start the server on port 0 and launch Chromium headless.
- Use 4 **separate browser contexts**, so each has its own storage: the host
  (participating) and three participants, one of them named
  `<img src=x onerror=window.__xss=1>`.
- The host creates a session, and the participants join through
  `/?s=<CODE>`. The host's list shows 4 cards, and the XSS name appears as
  literal text in the DOM (`textContent` matches, and there's no `img`
  element in the list).
- The host clicks Draw and confirms the suggested deadline. Each participant writes a
  gift; no participant page ever shows a board or a counter. The host opens presents,
  unwraps each, then delivers. Each participant opens their own gift and gets exactly
  the one written for them.
- A participant whose clock (Playwright's fake clock) passes the deadline gets the late
  lines and can still save. The host moves the deadline and the participant sees it.
- Reload one participant page. The same gift is shown, with no new draw.
- In every context, `window.__xss` is undefined.
- The shared test server runs with `DB_PATH` set (a temp sqlite file), so the
  archive path (§6.8) is actually exercised, not silently disabled.
- **Closed-session archive, three distinct ways back to the same gift:**
  - A participant still on the delivered view when the host ends the session
    sees `session_closed` directly: the message changes, the gift stays open,
    same text.
  - Reloading that same tab afterward goes through auto-resume
    (`sessionStorage` survives a reload) and gets a WS `4004` against the
    now-gone live session; `onTerminal`'s 4004 branch falls back to the
    archive instead of the plain "Session ended or not found." dead end.
  - Closing the tab and reopening the share link (`sessionStorage` gone,
    `localStorage` remains) shows the "Continue as Alice?" banner; Continue
    checks the archive before attempting a live reconnect.
  - A stranger with no identity at all hitting the same link after close
    just gets the ordinary join form (404s quietly, no console errors).

### 11.6 Docker test stage

```dockerfile
FROM node:24-alpine AS base
WORKDIR /app
COPY package.json package-lock.json ./

FROM base AS test
RUN npm ci
COPY . .
RUN npm test

FROM base AS runtime
ENV NODE_ENV=production
RUN npm ci --omit=dev && npm cache clean --force
COPY server.js ./
COPY src ./src
COPY public ./public
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -qO- http://127.0.0.1:3000/healthz >/dev/null || exit 1
CMD ["node", "server.js"]
```

On the target server, `docker build --target test .` proves the code works on
that machine's Docker before `docker compose up`. The default build target is
`runtime`, the last stage.

---

## 12. Deployment files

**`docker-compose.yml`**
```yaml
services:
  santa:
    build: .
    image: secret-santa:local
    ports: ["${HOST_BIND:-0.0.0.0}:${HOST_PORT:-81}:3000"]
    restart: unless-stopped
    init: true                  # proper PID 1 signal forwarding / zombie reaping
    read_only: true             # app only writes to the /data volume below
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    environment:
      CONFIG_FILE: "/config/santa.json"
    volumes:
      - santa-data:/data
      - ./config/santa.json:/config/santa.json:ro
      - ./banners:/banners:ro

volumes:
  santa-data:
```

The Dockerfile creates `/data`, `chown`s it to the `node` user (the one the
container runs as, under `read_only: true`), and declares it a `VOLUME` so it
survives `docker compose restart`/`up` even without the named volume above.
`DB_PATH` holds session tokens in plaintext (D10) — acceptable here since
this is a single-purpose, short-lived app taken down after the event, but
that's a real tradeoff, not a non-issue, if this code is ever reused for
something with a real threat model. Don't back up or publish the volume.

**`.dockerignore`**: `node_modules`, `.git`, `test/`, `*.md`, `.env*`,
`data/`, `banners/`, `.claude/`, `collab/`.

If the app sits behind a reverse proxy, the proxy must forward
`Upgrade`/`Connection` headers on `/ws` and allow idle connections for more
than 60 s (heartbeats every 30 s keep them alive).

---

## 13. Build order and definition of done

| Step | Deliverable | Done when |
|---|---|---|
| 1 | `package.json`, `config.js`, `errors.js`, `validate.js` + tests | `npm test` is green |
| 2 | `draw.js` + tests | All properties pass, including the uniformity check |
| 3 | `codes.js`, `log.js`, `themes.js`, `banners.js` + tests | Unit tests green |
| 4 | `store.js` + tests | The §11.2 store matrix is green, including all gift stages |
| 5 | `persist.js` + tests | §11.2 persist matrix is green, including archive |
| 6 | `http.js`, `app.js`, `server.js` + `http.test.js`, `app.test.js` | `curl` create/join works locally, hosting restrictions work |
| 7 | `hub.js` + `ws.test.js` | The §11.3 WS matrix is green, including privacy and race |
| 8 | Frontend: `dom`, `identity`, `api`, `socket`, `views`, `main` | Manual flow works in 4 browser profiles, and the static guard test is green |
| 9 | `reveal.js`, CSS, animations, `prefers-reduced-motion` | Works on a phone-sized viewport |
| 10 | Playwright E2E | `npm run test:all` is green |
| 11 | Dockerfile + compose | `docker build --target test .` passes, and `/healthz` is OK through port 81 |
| 12 | Pre-event checklist (`plan.md`) on the real server | Dry run done from a second machine and a phone |

**Definition of done:** steps 1–11 are green, and no log line contains a
name, token, assignment, or gift text (spot-check `docker logs` after the dry run).
