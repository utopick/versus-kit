// versus-kit server: matchmaking and match relay for small browser games. It pairs two players by code, at random
// or among friends, relays their match through itself (players never learn each other's address), passes only
// what each game's schema allows (games/*.js), and keeps names, friends, blocks and scores in SQLite (db.js).
// The protocol is in docs/PROTOCOL.md, what can and cannot pass between players in docs/SAFETY.md.
"use strict";
const http = require("http");
const net = require("net");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");
const { openDb } = require("./db.js");
const { val, fields, cleanMsg, checkGame } = require("./schema.js");
const WORDS = require("./words.js");

const env = (k, d) => (process.env[k] === undefined ? d : process.env[k]);
const PORT = +env("PORT", 8787);
const ORIGINS = env("ALLOWED_ORIGINS", "https://utopick.github.io").split(",").map((s) => s.trim()).filter(Boolean);
// The number of reverse proxies in front (usually 1): the client's address is that many entries from the right of
// X-Forwarded-For, the part the proxies added. The left part is whatever the client wrote, so it is never used.
const TRUST_PROXY = Math.max(0, Math.floor(+env("TRUST_PROXY", "0")) || 0);
const MAX_ROOMS = +env("MAX_ROOMS", 500);
const PER_IP = +env("MAX_CONN_PER_IP", 8);
const MAX_CONNS = +env("MAX_CONNS", 2000); // sockets in all
const MIN_ROUND_MS = +env("MIN_ROUND_MS", 20000); // an agreed result counts only for a round at least this long
const PAIR_PER_DAY = +env("PAIR_PER_DAY", 5); // counted results between the same two players in 24 hours
const WINS_PER_DAY = +env("WINS_PER_DAY", 50); // counted wins of one player in 24 hours
const DB_FILE = env("DB_FILE", path.join(__dirname, "versus.db"));
const COUNT_AFTER_MS = +env("COUNT_AFTER_MS", 20000); // a match left before this doesn't count for anyone
const WAIT_MS = 10 * 60 * 1000; // an unanswered code lives 10 minutes
const MAX_MSG = 4096;
const HELLO_MS = 10000; // a socket must say hello (or host/join, an old client) this soon
const MAX_BUFFER = 256 * 1024; // a client that stops reading is dropped once this much waits for it
const MAX_BLOCKS = 500; // per player
const CODE_ABC = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no I, L, O, 0, 1
const XCODE_LEN = 8; // transfer codes: 31^8, about 8.5e11 (see "Moving to another device" in docs/PROTOCOL.md)
const MAX_REAL = 200; // friends' real names carried along in one transfer
// An identity id: a UUID made by crypto.randomUUID() in the browser, or the 32 hex characters of identities made before.
const ID = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/, SECRET = /^[0-9a-f]{64}$/;

const GAMES = Object.create(null); // no prototype, so "__proto__" or "toString" is not a game
for (const f of fs.readdirSync(path.join(__dirname, "games")).filter((f) => f.endsWith(".js")).sort()) {
  const g = checkGame(require(path.join(__dirname, "games", f)));
  GAMES[g.id] = g;
}
const db = openDb(DB_FILE);

const online = new Map(); // "game id" -> socket of that player
const rooms = new Map(); // code -> { ws, made }
const xfers = new Map(); // transfer code -> { ws, made, real }: the identity of ws moves to whoever brings the code
const queues = new Map(); // "game key" -> Set of sockets waiting for a random rival
const fwait = new Set(); // sockets waiting for a friend
const conns = new Map(); // ip -> open sockets
const tries = new Map(); // "kind ip" -> timestamps, for the limits below (memory only)
const hits = {}; // limit kind -> refusals since the last sweep, logged as counts (no address)
// The log holds events and counts only: never a secret, an address or a real name.
const log = (...a) => console.log(new Date().toISOString(), ...a);

/** Origins allowed to open a socket: the list, any localhost page, or everything with "*". */
function originOK(o) {
  if (ORIGINS.includes("*")) return true;
  if (!o) return false;
  if (ORIGINS.includes(o)) return true;
  try { const u = new URL(o); return u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]"; } catch { return false; }
}
/** The address the limits count: the socket's, or the one the trusted proxies added to X-Forwarded-For. An IPv6
 * address counts as its /64, since one home or phone usually has a whole /64. */
function ipOf(req) {
  let ip = req.socket.remoteAddress || "";
  if (TRUST_PROXY) {
    const hops = String(req.headers["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
    const h = hops[hops.length - TRUST_PROXY];
    if (h && net.isIP(h)) ip = h;
  }
  return addrKey(ip);
}
function addrKey(ip) {
  ip = String(ip).replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
  if (net.isIPv6(ip)) {
    const [h, t] = ip.split("::"), a = h ? h.split(":") : [], b = t ? t.split(":") : [];
    const all = t === undefined ? a : [...a, ...Array(8 - a.length - b.length).fill("0"), ...b];
    return all.slice(0, 4).map((x) => parseInt(x, 16).toString(16)).join(":") + "::/64";
  }
  return ip || "?";
}
/** true when `who` already did `kind` `max` times in the last `ms` (the refused tries are not counted). */
function tooMany(kind, who, max, ms) {
  const now = Date.now(), k = kind + " " + who, list = (tries.get(k) || []).filter((t) => now - t < ms);
  tries.set(k, list);
  if (list.length >= max) { hits[kind] = (hits[kind] || 0) + 1; return true; }
  list.push(now);
  return false;
}
function newCode(len = 4) {
  for (let n = 0; n < 50; n++) {
    let c = "";
    for (let i = 0; i < len; i++) c += CODE_ABC[crypto.randomInt(CODE_ABC.length)];
    if (!rooms.has(c) && !xfers.has(c)) return c;
  }
  return null;
}
const sha = (s) => crypto.createHash("sha256").update(s).digest();
const send = (ws, m) => {
  if (!ws || ws.readyState !== 1) return;
  if (ws.bufferedAmount > MAX_BUFFER) { hits.buffer = (hits.buffer || 0) + 1; return ws.terminate(); } // it stopped reading
  ws.send(JSON.stringify(m));
};
const err = (ws, e) => send(ws, { t: "err", e });
/** A friend's real name: letters, marks, digits, spaces and . ' - only (so no markup, control, direction or invisible
 * characters), at most 2 marks in a row, 24 characters at most. The same rule is in client/versus-kit.js. */
const realName = (s) => Array.from(typeof s === "string" ? s.normalize("NFC").replace(/[^\p{L}\p{M}\p{N}\p{Zs}.'’-]/gu, "")
  .replace(/(\p{M}{2})\p{M}+/gu, "$1").replace(/\s+/g, " ").trim() : "").slice(0, 24).join("").trim();
const rivalOf = (ws) => ws.match && ws.match.p[1 - ws.side];
const isOnline = (g, id) => online.has(g + " " + id);

function unwait(ws) {
  const w = ws.wait;
  if (!w) return;
  ws.wait = null;
  if (w.kind === "code") rooms.delete(w.code);
  else if (w.kind === "xfer") xfers.delete(w.code);
  else if (w.kind === "queue") w.q.delete(ws);
  else fwait.delete(ws);
}
/** The two players are matched: each gets the other's public name and card. Old clients get the old start. */
function pair(a, b, mode) {
  const m = { mode, game: a.g.id, p: [a, b], fr: [false, false], real: null };
  a.match = b.match = m; a.side = 0; b.side = 1;
  round(m);
  log("match", m.game, mode);
}
function round(m) {
  Object.assign(m, { start: Date.now(), res: [null, null], again: [false, false], gone: null, seed: crypto.randomInt(2 ** 31) });
  m.p.forEach((ws, i) => {
    const o = m.p[1 - i];
    if (m.mode === "legacy") send(ws, { t: "start", you: i, seed: m.seed, ice: [], rival: { name: "", av: "", ...o.card } });
    else send(ws, { t: "start", you: i, seed: m.seed, mode: m.mode, rival: { id: o.me.id, name: o.me.name, card: o.card } });
  });
}
/** A player leaves a match (or their socket closes). The other is told how far in it was. */
function leave(ws, why) {
  unwait(ws);
  const m = ws.match;
  if (!m) return;
  ws.match = null;
  const o = m.p[1 - ws.side], live = m.res[0] == null && m.res[1] == null;
  m.gone = { side: ws.side, ms: Date.now() - m.start, live };
  if (o && o.match === m) send(o, { t: "left", why, live, ms: m.gone.ms });
}
/** A normal result counts when both sides agree on the winner. When the rival left mid-match, a win counts only
 * if the match was past COUNT_AFTER_MS when they left. */
function result(ws, win) {
  const m = ws.match;
  if (!m || m.mode === "legacy" || m.res[ws.side] != null) return;
  m.res[ws.side] = win === true;
  const [r0, r1] = m.res;
  let ok = false, to = [ws];
  if (r0 != null && r1 != null) { to = m.p; ok = r0 !== r1 && Date.now() - m.start >= MIN_ROUND_MS && record(m, r0 ? 0 : 1, "agree"); }
  else if (m.gone) ok = win === true && m.gone.live && m.gone.ms >= COUNT_AFTER_MS && record(m, ws.side, "left");
  else return;
  for (const p of to) if (p.match === m || p === ws) send(p, { t: "rec", ok });
}
/** Saves a result unless it looks farmed: the same identity twice, the same pair too often in a day, or one player
 * winning too often in a day. Two players on one address count normally (siblings, classmates). false when not counted. */
function record(m, winSide, how) {
  const w = m.p[winSide], l = m.p[1 - winSide], g = m.game, day = Date.now() - 864e5;
  const why = w.me.id === l.me.id ? "self" : db.pairCount(g, w.me.id, l.me.id, day) >= PAIR_PER_DAY ? "pair" : db.winCount(g, w.me.id, day) >= WINS_PER_DAY ? "wins" : "";
  if (why) { log("result", g, how, "not counted:", why); return false; }
  db.result(g, w.me.id, l.me.id, how);
  log("result", g, how);
  return true;
}

/** The socket now speaks for this identity; an older socket of the same identity is closed. */
function login(ws, g, id, name) {
  ws.g = g; ws.me = { id, name };
  const k = g.id + " " + id, old = online.get(k);
  if (old && old !== ws) { err(old, "elsewhere"); old.dead = true; old.close(); } // dead: ignored while it closes
  online.set(k, ws);
}

const handlers = {
  hello(ws, m) {
    if (ws.me || ws.legacy) return;
    const g = typeof m.game === "string" && GAMES[m.game];
    if (!g) return err(ws, "game");
    if (m.v !== 1) return err(ws, "update");
    if (!ID.test(m.id) || !SECRET.test(m.secret)) return err(ws, "id");
    let p = db.player(g.id, m.id);
    if (p && m.new === true) return err(ws, "idtaken"); // a brand-new id that someone already has: the client makes another
    if (p && !crypto.timingSafeEqual(Buffer.from(p.hash, "hex"), sha(m.secret))) return err(ws, "secret");
    if (!p) {
      if (tooMany("reg", ws.ip, 20, 3600e3)) return err(ws, "slow");
      db.addPlayer(g.id, m.id, sha(m.secret).toString("hex"));
      p = { name: null };
    }
    login(ws, g, m.id, p.name);
    send(ws, { t: "me", id: m.id, name: p.name, words: WORDS });
  },
  /** "Move to another device": a one-time code for this identity, alive while this socket waits (10 minutes at most).
   * `real` is this device's map of friends' real names, kept in memory only until the code is used or dropped. */
  xfer(ws, m) {
    if (tooMany("xfer", ws.g.id + " " + ws.me.id, 5, 3600e3) || tooMany("xfer", ws.ip, 10, 3600e3)) return err(ws, "slow");
    if (rooms.size + xfers.size >= MAX_ROOMS) return err(ws, "full");
    const code = newCode(XCODE_LEN);
    if (!code) return err(ws, "full");
    const real = {}, r = m.real && typeof m.real === "object" && !Array.isArray(m.real) ? m.real : {};
    for (const id of Object.keys(r).slice(0, MAX_REAL)) {
      const n = ID.test(id) && realName(r[id]);
      if (n && db.isFriend(ws.g.id, ws.me.id, id)) real[id] = n;
    }
    ws.wait = { kind: "xfer", code }; xfers.set(code, { ws, made: Date.now(), real });
    send(ws, { t: "xcode", code });
  },
  /** A new device brings a transfer code instead of saying hello: it gets the identity with a new secret, and the old
   * secret stops working at once. Wrong codes are limited per address, like code joins but tighter. */
  xtake(ws, m) {
    if (ws.me || ws.legacy) return;
    const g = typeof m.game === "string" && GAMES[m.game];
    if (!g) return err(ws, "game");
    if (m.v !== 1) return err(ws, "update");
    if (tooMany("xtake", ws.ip, 10, 3600e3)) return err(ws, "slow");
    const code = (typeof m.code === "string" ? m.code : "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, XCODE_LEN), x = xfers.get(code);
    if (!x || x.ws.g !== g || Date.now() - x.made > WAIT_MS) return err(ws, "nocode");
    const old = x.ws, id = old.me.id, secret = crypto.randomBytes(32).toString("hex");
    unwait(old);
    db.setHash(g.id, id, sha(secret).toString("hex"));
    send(old, { t: "moved" }); old.dead = true; old.close();
    login(ws, g, id, db.player(g.id, id).name);
    send(ws, { t: "xid", id, secret, real: x.real });
    send(ws, { t: "me", id, name: ws.me.name, words: WORDS });
    log("moved", g.id);
  },
  name(ws, m) {
    const w = Array.isArray(m.w) ? m.w : [];
    if (w.length !== 3 || !WORDS.every((l, i) => l.includes(w[i]))) return err(ws, "name");
    if (tooMany("name", ws.g.id + " " + ws.me.id, 10, 3600e3)) return err(ws, "slow");
    const name = w.join("_");
    if (!db.setName(ws.g.id, ws.me.id, name)) return err(ws, "taken");
    ws.me.name = name;
    send(ws, { t: "me", id: ws.me.id, name });
  },
  host(ws, m) {
    if (rooms.size >= MAX_ROOMS) return err(ws, "full");
    const code = newCode();
    if (!code) return err(ws, "full");
    ws.card = fields(ws.g.card, ws.legacy ? m : m.card) || {};
    ws.wait = { kind: "code", code }; rooms.set(code, { ws, made: Date.now() });
    send(ws, { t: "code", code });
  },
  join(ws, m) {
    if (tooMany("join", ws.ip, 12, 60000)) return err(ws, "slow"); // stops guessing codes
    const code = (typeof m.code === "string" ? m.code : "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4), r = rooms.get(code);
    // a blocked pair looks exactly like a wrong code, so a block is never revealed
    if (!r || r.ws === ws || !!r.ws.legacy !== !!ws.legacy || r.ws.g !== ws.g || (ws.me && db.blocked(ws.g.id, r.ws.me.id, ws.me.id))) return err(ws, "nocode");
    unwait(r.ws);
    ws.card = fields(ws.g.card, ws.legacy ? m : m.card) || {};
    pair(r.ws, ws, ws.legacy ? "legacy" : "code");
  },
  queue(ws, m) {
    const key = ws.g.key ? val(ws.g.key, m.key) : "";
    if (key === undefined) return err(ws, "key");
    ws.card = fields(ws.g.card, m.card) || {};
    const qk = ws.g.id + " " + key, q = queues.get(qk) || new Set();
    queues.set(qk, q);
    for (const o of q) {
      if (o.me.id === ws.me.id || db.blocked(ws.g.id, o.me.id, ws.me.id)) continue;
      unwait(o);
      if (!q.size) queues.delete(qk);
      return pair(o, ws, "random");
    }
    q.add(ws); ws.wait = { kind: "queue", q };
    send(ws, { t: "wait", mode: "random" });
  },
  fwait(ws, m) {
    const g = ws.g.id, me = ws.me.id, target = typeof m.id === "string" && ID.test(m.id) ? m.id : null;
    if (target && !db.isFriend(g, me, target)) return err(ws, "nofriend");
    ws.card = fields(ws.g.card, m.card) || {}; ws.target = target;
    for (const o of fwait) {
      if (o.g !== ws.g || o.me.id === me || (target && o.me.id !== target) || (o.target && o.target !== me) || !db.isFriend(g, me, o.me.id)) continue;
      unwait(o);
      return pair(o, ws, "friend");
    }
    fwait.add(ws); ws.wait = { kind: "friend" };
    const t = target && online.get(g + " " + target);
    if (t && !tooMany("invite", g + " " + me + " " + target, 3, 60000)) send(t, { t: "invited", id: me, name: ws.me.name });
    send(ws, { t: "wait", mode: "friend" });
  },
  cancel(ws) { unwait(ws); },
  m(ws, m) {
    const o = rivalOf(ws), d = o && !ws.match.gone && cleanMsg(ws.g, m.d);
    if (d) send(o, o.legacy ? { t: "r", d } : { t: "m", d });
  },
  result(ws, m) { result(ws, m.win); },
  again(ws) {
    const m = ws.match;
    if (!m || m.gone || m.mode === "legacy" || m.again[ws.side]) return; // once a round, so it can't be used to signal
    m.again[ws.side] = true;
    if (m.again[1 - ws.side]) round(m); else send(rivalOf(ws), { t: "again" });
  },
  leave(ws) { leave(ws, "left"); },
  /** "Add friend": only in a code match, and only when both press it. */
  friend(ws) {
    const m = ws.match, o = rivalOf(ws);
    if (!m || m.mode !== "code" || m.gone || m.fr[ws.side] || db.isFriend(m.game, ws.me.id, o.me.id)) return;
    m.fr[ws.side] = true;
    if (!m.fr[1 - ws.side]) return send(o, { t: "fask" });
    db.befriend(m.game, ws.me.id, o.me.id);
    m.real = [true, true]; // each side may now send its real name once
    for (const p of m.p) send(p, { t: "friended", id: rivalOf(p).me.id, name: rivalOf(p).me.name });
  },
  /** The one piece of text a player can send: their real name, once, to a friend just made. Never stored here. */
  real(ws, m) {
    const mt = ws.match;
    if (!mt || !mt.real || !mt.real[ws.side] || mt.gone) return;
    mt.real[ws.side] = false;
    const o = rivalOf(ws), name = realName(m.name);
    if (name && db.isFriend(mt.game, ws.me.id, o.me.id)) send(o, { t: "real", id: ws.me.id, name }); // still friends: no block since
  },
  unfriend(ws, m) { if (ID.test(m.id)) db.unfriend(ws.g.id, ws.me.id, m.id); },
  block(ws, m) {
    if (!ID.test(m.id) || m.id === ws.me.id || !db.player(ws.g.id, m.id) || db.blockCount(ws.g.id, ws.me.id) >= MAX_BLOCKS) return;
    db.block(ws.g.id, ws.me.id, m.id); // silent: the other player is not told
  },
  unblock(ws, m) { if (ID.test(m.id)) db.unblock(ws.g.id, ws.me.id, m.id); },
  lists(ws) {
    const g = ws.g.id;
    send(ws, { t: "lists", friends: db.friends(g, ws.me.id).map((f) => ({ ...f, online: isOnline(g, f.id) })), blocks: db.blocks(g, ws.me.id) });
  },
  top(ws) { send(ws, { t: "top", list: db.top(ws.g.id, 20), me: db.rank(ws.g.id, ws.me.id) }); },
};
const NEEDS_NAME = new Set(["host", "join", "queue", "fwait", "xfer"]);
const NAMELESS = new Set(["hello", "name", "cancel"]); // all a player without a public name may do
const FREE = new Set(["hello", "xtake", "ping"]); // before hello
const LEGACY = new Set(["host", "join", "m", "leave"]); // what an old client may do

const HEADERS = { "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer", "cache-control": "no-store" };
const server = http.createServer((req, res) => {
  try {
    const u = new URL(req.url, "http://x"), json = { ...HEADERS, "content-type": "application/json" };
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, json); return res.end('{"error":"method"}'); }
    if (u.pathname === "/health") { res.writeHead(200, json); return res.end(JSON.stringify({ ok: true, rooms: rooms.size, online: online.size })); }
    if (u.pathname === "/top") {
      const g = GAMES[u.searchParams.get("game") || ""], o = req.headers.origin;
      const h = { ...json, ...(o && originOK(o) ? { "access-control-allow-origin": o, vary: "origin" } : {}) };
      if (!g) { res.writeHead(404, h); return res.end('{"error":"game"}'); }
      res.writeHead(200, h);
      return res.end(JSON.stringify({ game: g.id, list: db.top(g.id, 50) }));
    }
    res.writeHead(200, { ...HEADERS, "content-type": "text/plain" });
    res.end("versus-kit server. Enter this address in a game's matchmaking server setting.\n");
  } catch (e) {
    log("error http", e && e.message); // no details to the client
    if (!res.headersSent) res.writeHead(500, { ...HEADERS, "content-type": "application/json" });
    res.end('{"error":"server"}');
  }
});
server.headersTimeout = 10000; server.requestTimeout = 10000; // slow handshakes don't hold sockets open
// Refused at the handshake, before a socket opens: pages from other sites, too many sockets from one address or in all,
// and an address that opens sockets too fast. A script can send any Origin header it likes, so the origin check only
// keeps other web pages out; everything a socket says is checked the same way whatever its origin.
const verifyClient = (info, done) => {
  if (!originOK(info.origin)) return done(false, 403, "Origin not allowed");
  const ip = ipOf(info.req);
  if (wss.clients.size >= MAX_CONNS) { hits.full = (hits.full || 0) + 1; return done(false, 503, "Server full"); }
  if ((conns.get(ip) || 0) >= PER_IP || tooMany("conn", ip, 60, 60000)) { hits.conns = (hits.conns || 0) + 1; return done(false, 429, "Too many connections"); }
  done(true);
};
const wss = new WebSocketServer({ server, maxPayload: MAX_MSG, verifyClient });

wss.on("connection", (ws, req) => {
  const ip = ipOf(req);
  conns.set(ip, (conns.get(ip) || 0) + 1);
  Object.assign(ws, { ip, alive: true, tokens: 60, last: Date.now(), me: null, g: null, wait: null, match: null });
  const hello = setTimeout(() => { if (!ws.me && !ws.legacy) ws.terminate(); }, HELLO_MS);
  ws.on("pong", () => { ws.alive = true; });
  ws.on("message", (raw, bin) => {
    const now = Date.now(); // token bucket: 30 messages a second, bursts of 60
    ws.tokens = Math.min(60, ws.tokens + ((now - ws.last) / 1000) * 30); ws.last = now;
    if (bin || ws.dead || --ws.tokens < 0) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== "object" || typeof m.t !== "string") return;
    if (m.t === "ping") return send(ws, { t: "pong" });
    if (m.t === "r") m.t = "m"; // old clients' relay message
    // An old Call of Hangul (before versus-kit) starts with host or join: it gets a code match with old clients only.
    if (!ws.me && !ws.legacy && (m.t === "host" || m.t === "join")) { ws.legacy = true; ws.g = GAMES.coh; ws.me = null; }
    if (ws.legacy ? !LEGACY.has(m.t) : !ws.me && !FREE.has(m.t)) return ws.legacy ? undefined : err(ws, "hello");
    if (!Object.hasOwn(handlers, m.t)) return;
    if (ws.me && !ws.me.name && !NAMELESS.has(m.t)) return err(ws, "noname");
    if (NEEDS_NAME.has(m.t)) {
      if (ws.match && ws.match.gone) ws.match = null; // the rival left: the old match is over for this purpose
      if (ws.match || ws.wait) return err(ws, "busy");
    }
    try { handlers[m.t](ws, m); } catch (e) { log("error", m.t, e && e.message); } // one bad message never stops the server
  });
  ws.on("close", () => {
    clearTimeout(hello);
    conns.set(ip, (conns.get(ip) || 1) - 1);
    if (conns.get(ip) <= 0) conns.delete(ip);
    leave(ws, "gone");
    if (ws.me && online.get(ws.g.id + " " + ws.me.id) === ws) online.delete(ws.g.id + " " + ws.me.id);
  });
  ws.on("error", () => {});
});

let lastPurge = 0;
const sweep = setInterval(() => {
  for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); }
  const now = Date.now();
  for (const r of [...rooms.values(), ...xfers.values()]) if (now - r.made > WAIT_MS) { err(r.ws, "expired"); unwait(r.ws); }
  for (const [k, list] of tries) if (!list.some((t) => now - t < 3600e3)) tries.delete(k);
  if (Object.keys(hits).length) { log("limits", Object.entries(hits).map(([k, n]) => k + "=" + n).join(" ")); for (const k in hits) delete hits[k]; }
  if (now - lastPurge > 3600e3) { lastPurge = now; db.purge(now - 864e5); } // identities that never picked a name, after a day
}, 30000);
wss.on("close", () => clearInterval(sweep));

if (require.main === module) {
  server.listen(PORT, () => log(`listening on ${PORT}; origins ${ORIGINS.join(" ")}; games ${Object.keys(GAMES).join(" ")}; db ${DB_FILE}`));
  const stop = () => { log("stopping"); wss.close(); server.close(() => { db.close(); process.exit(0); }); setTimeout(() => process.exit(0), 2000).unref(); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
}
module.exports = { server, wss, db, GAMES };
