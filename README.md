# Secret Santa

A small self-hosted web app for a remote Secret Santa draw. One container, no
accounts and no email. Sessions are persisted to SQLite so they survive a restart.

- The **host** creates a session and shares the code or link. By default the host
  takes part in the draw too. Tick "I do NOT participate" to only organise.
- **Participants** join with a name and a fun fact (anyone with the session code
  can join). A fun fact is only ever shown to whoever draws that person, not even
  to the host.
- The host clicks **Draw** and sets a deadline for the gifts. Each giver writes a
  gift for their match: text (1–800 characters), a photo, or both, and can change
  it until the presents are opened. Late gifts are accepted, with a raised eyebrow.
  Photos are shrunk in the browser and stripped of their camera metadata.
- Only the host sees the presents: one wrapped box per gift, and how many are
  still missing. The host opens them one by one, then delivers them. Each
  receiver opens their own gift, and nobody else ever sees it.
- Each session has a title, a name for the game (Secret Gifter unless you call it
  something else, e.g. Secret Valentine), a theme and a banner. The join link
  shows them before anyone joins.
- From a hosting address, **All sessions** on the start page lists every session
  on the server with its stage and counts: open any of them as host, change its
  title, game name, theme or banner (everyone in it sees the change at once), end
  it, or delete it for good, ended ones included.
- Everyone is placed in one random circle, so nobody draws themselves and no two
  people draw each other.
- Sessions never expire. Only the host ends a session.
- Closed sessions are archived. A participant who still has their token can look
  up their gift later.

## Quick start

Requirements: Docker with the Compose plugin.

```bash
./start.sh        # build and start on port 81
./start.sh 80     # ...or on any other port, e.g. 80
```

Open `http://<server>:81/` (or your chosen port) and share that address.

```bash
docker compose logs -f     # follow logs
docker compose down        # stop
```

Sessions are persisted to SQLite in the data folder (`DATA_DIR`, default
`./data`), so they survive a restart and `docker compose down`. Deleting that
folder deletes every session and archived result.

### Upgrading from an older version

Databases from this version's predecessors with deadlines (schema 2 to 4)
are upgraded in place on startup. Databases from the first open-join and the
invite-only builds have another layout; the app refuses to start on them rather
than guess. Move such a file aside once:

```bash
docker compose run --rm --entrypoint sh santa -c 'mv /data/sessions.db /data/sessions-old.db'
```

## Deploying on a server: things to check

The app needs **no `127.0.0.1` or host configuration**. Inside the container it
listens on all interfaces, on port 3000. Compose publishes that on all host
interfaces, on port 81 by default.

1. **Port is free.** `ss -ltnp | grep -E ':(80|81) '`. Port 80 is often taken by
   nginx or Apache. If it is, keep 81 or pick another port.
2. **Firewall / security group.**
   - A cloud security group or network firewall must allow **inbound TCP** on the
     chosen port.
   - **`ufw` does not protect Docker ports.** Docker writes its own iptables rules,
     so a published port is reachable even if `ufw` says it's closed. Rely on the
     network firewall, or use `HOST_BIND` (step 4).
   - With **firewalld**, Docker uses its own `docker` zone. If other machines can't
     connect, check `firewall-cmd --get-active-zones`.
3. **Rootless Docker** can't bind ports below 1024, which includes 80 and 81. Use
   normal (rootful) Docker, set `sudo sysctl net.ipv4.ip_unprivileged_port_start=80`,
   or use a port such as 8081.
4. **Behind a reverse proxy** (nginx, Caddy, Traefik) on the same host:
   - Start with `HOST_BIND=127.0.0.1 ./start.sh 8081`, so only the proxy can reach
     the app.
   - The proxy must forward **WebSocket upgrades on `/ws`**: the `Upgrade` and
     `Connection` headers. It must also allow idle connections longer than 60 s.
     The server pings every 30 s.
   - Use the proxy for HTTPS if the server is reachable from the internet. On a
     trusted internal network, plain HTTP on 81 is fine.
   - **Hosting behind a proxy needs `hosting.trustedProxies`.** The app decides
     who may create a session from the client's address, and behind a proxy every
     connection comes from the proxy. Only connections from an address listed in
     `hosting.trustedProxies` may name the real client in a `CF-Connecting-IP`
     header; from anyone else that header is ignored, so it can't be spoofed.
   - **Cloudflare Tunnel** (`cloudflared` on the same host, pointed at
     `http://127.0.0.1:<port>`): Cloudflare sets `CF-Connecting-IP`, and
     cloudflared reaches the container from the compose network's gateway, which
     `docker-compose.yml` pins to `172.30.99.1`. So set
     `"trustedProxies": ["172.30.99.1"]`, and list the public IPs of the people
     who may host in `allowedIps`.
   - **Other proxies** must set the header themselves, e.g. nginx:
     `proxy_set_header CF-Connecting-IP $remote_addr;`, and list the address the
     container sees them connect from.
5. **Test from a different machine**, not from the server itself:
   ```bash
   curl http://<server-ip>:81/healthz     # -> {"ok":true,"sessions":0}
   ```
   A machine's own firewall can drop traffic to its own LAN IP, so a test from the
   server tells you little.
6. **Health.** `docker inspect --format '{{.State.Health.Status}}' $(docker compose ps -q)`
   should show `healthy` within about 30 s.
7. **Dry run.** Use 3 browser windows (or a phone): create, join, draw, reveal,
   refresh one participant, then click **End session**. Ended sessions don't count
   toward the limit of 20 sessions at once.

### "Copy link" on plain HTTP

Browsers only allow the modern clipboard API on HTTPS or `localhost`. On
`http://<ip>:81` the app falls back to an older method. If a browser still refuses,
the link is also shown in a field under the session code: tap it and copy by hand.

### Banners

Ready-made banners, one per theme (1200×300 PNG), are in `collab/banners/`
locally; copy them into the banner folder (`storage.bannerDir`) to offer them.
Any PNG, JPG or WebP up to 1 MB works.

### Caching and CDNs

Each release's scripts and styles are served under `/a/<release>/…` and the page
itself is never cached, so a browser can't mix files of two releases, whatever
a CDN's browser cache TTL says.

## Configuration

Publishing options are read from the shell, or from a `.env` file next to
`docker-compose.yml`:

| Variable | Default | Meaning |
|---|---|---|
| `HOST_PORT` | `81` | Published port. `./start.sh <port>` sets it. |
| `HOST_BIND` | `0.0.0.0` | Host address to publish on. Use `127.0.0.1` behind a local reverse proxy or Cloudflare Tunnel. |
| `DATA_DIR` | `./data` | Host folder mounted at `/data` in the container: the database and banners. `start.sh` creates it. |

App settings live in `config/santa.json` (see `config/santa.example.json`):

| Key | Default | Meaning |
|---|---|---|
| `server.port` | `3000` | HTTP listen port inside the container |
| `server.logLevel` | `info` | `debug`, `info`, `warn` or `error` |
| `limits.maxSessions` | `20` | Sessions that can exist at once |
| `limits.maxParticipants` | `50` | Per session, host included |
| `hosting.allowedIps` | `[]` | IP addresses that may create sessions, on top of `127.0.0.1` and `::1` |
| `hosting.trustedProxies` | `[]` | Proxies whose `CF-Connecting-IP` header names the real client (see "Behind a reverse proxy") |
| `storage.dbPath` | `data/sessions.db` | SQLite file for sessions and the archive; its folder is created if missing |
| `storage.bannerDir` | none | Folder with banner images (png/jpg/webp, at most 1 MB each); without it there are no banners |

The example file uses the container paths `/data/sessions.db` and `/data/banners`,
both inside the `DATA_DIR` mount.
The config file is read at startup only.

Only the listed addresses see the **Host** option, and the server refuses to
create a session from anywhere else. Inside Docker, a browser on the server
itself does not count as `127.0.0.1`: it arrives through Docker's network, so
host from an allowed address instead.

**How long data is kept:** sessions have no expiry, live or ended. People can see
their match and gifts for as long as the session exists and their browser keeps
its sign-in. A session is gone only when it is deleted from **All sessions**, or
when the database file is. Someone who clears their browser data or switches
device can't get back in: there are no accounts and no recovery.

Back up the data folder if you want to keep results for good. Treat the
backup as secret: it holds every name, gift, token and the full draw.

The logs never contain names, fun facts, tokens, assignments or gift text.

## Development

Requires Node 24 or newer. `npm start` reads `config/santa.json` like the
container does; for a local run, a file with only `{}` is enough: the database
goes to `data/sessions.db` (git-ignored), there are no banners, and only
localhost may host.

```bash
npm install
echo '{}' > config/santa.json      # once, local settings
npm start                          # http://localhost:3000
npm test                           # unit and integration tests (~3 s)
node --test test/store.test.js     # run one file
npm run test:e2e                   # browser tests (Playwright; needs Chromium or Chrome)
docker build --target test .       # run the test suite inside Docker
```

Design and technical details are in [`plan.md`](plan.md) and
[`plan-impl.md`](plan-impl.md).
