# Running the server

The server is `server/server.js` with its helpers (`db.js`, `schema.js`, `words.js` and the `games/` folder). It needs Node 22.13 or newer, for `node:sqlite`, and one package, [`ws`](https://github.com/websockets/ws).

## With Docker

```sh
cd server
docker compose up -d --build
curl http://localhost:8787/health      # {"ok":true,"rooms":0,"online":0}
```

The container runs as the `node` user on a read-only filesystem with no Linux capabilities. The only writable place is the `/data` volume, which holds the database (`/data/versus.db`). Settings live in `compose.yaml`:

| Variable | Default | What it does |
|---|---|---|
| `ALLOWED_ORIGINS` | `https://utopick.github.io` | Pages allowed to connect, comma separated. Pages on `localhost` are always allowed, and `*` allows any page. |
| `TRUST_PROXY` | `0` | Set it to `1` behind a reverse proxy, so the limits count real addresses (`X-Forwarded-For`). |
| `DB_FILE` | `/data/versus.db` | The database file. |
| `MAX_ROOMS` | `500` | Open codes at once. |
| `MAX_CONN_PER_IP` | `8` | Sockets from one address. |
| `COUNT_AFTER_MS` | `20000` | How far into a match a rival must leave for the remaining player's win to count. |
| `PORT` | `8787` | The port inside the container. |

## HTTPS

The games are served over https, and an https page may only open secure `wss://` sockets, so the server must sit behind HTTPS with a certificate. On a home server, put it behind the reverse proxy you already use (Caddy, Traefik, Nginx Proxy Manager or a Cloudflare Tunnel), forward a hostname such as `versus.example.com` to port 8787, make sure WebSockets are allowed through, and set `TRUST_PROXY: "1"`. With Caddy the whole site block is:

```
versus.example.com {
    reverse_proxy coh-versus:8787
}
```

Players then enter `versus.example.com` (or `wss://versus.example.com`) as the matchmaking server in the game's settings.

## Updating a running server

The server keeps its data in the volume, so updating it means replacing the program and starting it again:

1. Copy the new `server/` folder over the old one, but keep your own `compose.yaml` if you changed it (for example `TRUST_PROXY` or the network). The new `compose.yaml` adds the `volumes:` lines for `/data`, so copy those two blocks into yours.
2. Run `docker compose up -d --build`.
3. Check `curl http://localhost:8787/health` and the log (`docker logs coh-versus`): the first line lists the games and the database file.

The database creates or upgrades its tables when the server starts (one migration per schema version, tracked in SQLite's `user_version`), so there is nothing to run by hand. To back it up, copy `/data/versus.db` while the server is stopped, or use `sqlite3 versus.db ".backup copy.db"` while it runs.

## Limits

- Codes use 31 letters and digits (no I, L, O, 0 or 1), work once and last 10 minutes unanswered.
- Joining a code is limited to 12 tries a minute per address, and new identities to 20 an hour per address.
- Messages are capped at 4 KB and 30 a second per socket, and dead sockets are dropped after a minute.
- Pages from other sites are refused at the handshake.
- These counters live in memory only: no address is ever written to disk.
