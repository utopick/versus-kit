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
| `TRUST_PROXY` | `0` | The number of reverse proxies in front, usually `1`, so the limits count real addresses. The address is read that many entries from the right of `X-Forwarded-For`, the part the proxies added, never from the left, which the client can write. |
| `DB_FILE` | `/data/versus.db` | The database file. |
| `MAX_ROOMS` | `500` | Open codes at once. |
| `MAX_CONN_PER_IP` | `8` | Sockets from one address (an IPv6 address counts as its /64). |
| `MAX_CONNS` | `2000` | Sockets in all. |
| `COUNT_AFTER_MS` | `20000` | How far into a match a rival must leave for the remaining player's win to count. |
| `MIN_ROUND_MS` | `20000` | How long a round must run for an agreed result to count. |
| `PAIR_PER_DAY` | `5` | Counted results between the same two players in 24 hours. |
| `WINS_PER_DAY` | `50` | Counted wins of one player in 24 hours. |
| `SAME_ADDRESS_COUNTS` | `0` | Set it to `1` to count matches between two players on the same address. It is off because one person with two identities could otherwise score against themselves, but it also means that classmates or siblings behind one router don't score against each other. |
| `PORT` | `8787` | The port inside the container. |

## HTTPS

The games are served over https, and an https page may only open secure `wss://` sockets, so the server must sit behind HTTPS with a certificate. On a home server, put it behind the reverse proxy you already use (Caddy, Traefik, Nginx Proxy Manager or a Cloudflare Tunnel), forward a hostname such as `versus.example.com` to port 8787, make sure WebSockets are allowed through, and set `TRUST_PROXY: "1"`. In Nginx Proxy Manager that means a proxy host with "Websockets Support" switched on, which also sends `X-Forwarded-For` the right way. Once `TRUST_PROXY` is on, only the proxy should be able to reach port 8787, because anyone who reaches it directly could write their own address into that header: keep the port closed on the router, and if the proxy runs on the same machine, publish it as `"127.0.0.1:8787:8787"` in `compose.yaml` (or put both containers on one Docker network and drop `ports:`). With Caddy the whole site block is:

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
- Joining a code is limited to 12 tries a minute per address, new identities to 20 an hour per address, new sockets to 60 a minute per address, and name changes to 10 an hour per player.
- Messages are capped at 4 KB and 30 a second per socket. A socket that doesn't say hello within 10 seconds, stops answering pings for a minute, or stops reading what it is sent (256 KB waiting) is dropped.
- A player can block up to 500 others, and identities that never picked a name are deleted after a day.
- Pages from other sites are refused at the handshake. Since a script can claim any origin, this only keeps other web pages out; the rules above apply to every socket.
- These counters live in memory only: no address is ever written to disk or to the log. Every 30 seconds the log gets one `limits` line with how many times each limit was hit (for example `limits join=14 conns=3`), which is how to spot someone trying codes or flooding the server. Errors are logged with their message only.
- The server answers only `GET` on `/`, `/health` and `/top`, with `nosniff`, a `default-src 'none'` content policy and no caching. A bad request gets a short JSON error, never a stack trace.
- The container runs as the `node` user on a read-only disk with no Linux capabilities and no privilege escalation, with 256 MB of memory and 64 processes at most.
