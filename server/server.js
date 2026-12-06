// versus-kit server: matchmaking and match relay for small browser games. It pairs two players by code, at random
// or among friends, relays their match through itself (players never learn each other's address), passes only
// what each game's schema allows (games/*.js), and keeps names, friends, blocks and scores in SQLite (db.js).
// The protocol is in docs/PROTOCOL.md, what can and cannot pass between players in docs/SAFETY.md.
"use strict";
const http = require("http");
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
const TRUST_PROXY = env("TRUST_PROXY", "0") === "1";
const MAX_ROOMS = +env("MAX_ROOMS", 500);
const PER_IP = +env("MAX_CONN_PER_IP", 8);
const DB_FILE = env("DB_FILE", path.join(__dirname, "versus.db"));
const COUNT_AFTER_MS = +env("COUNT_AFTER_MS", 20000); // a match left before this doesn't count for anyone
const WAIT_MS = 10 * 60 * 1000; // an unanswered code lives 10 minutes
const MAX_MSG = 4096;
const CODE_ABC = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no I, L, O, 0, 1
const ID = /^[0-9a-f]{32}$/, SECRET = /^[0-9a-f]{64}$/;

const GAMES = {};
for (const f of fs.readdirSync(path.join(__dirname, "games")).filter((f) => f.endsWith(".js")).sort()) {
  const g = checkGame(require(path.join(__dirname, "games", f)));
  GAMES[g.id] = g;
}
const db = openDb(DB_FILE);

const online = new Map(); // "game id" -> socket of that player
const rooms = new Map(); // code -> { ws, made }
const queues = new Map(); // "game key" -> Set of sockets waiting for a random rival
const fwait = new Set(); // sockets waiting for a friend
const conns = new Map(); // ip -> open sockets
const tries = new Map(); // "kind ip" -> timestamps, for the limits below (memory only)
const log = (...a) => console.log(new Date().toISOString(), ...a);

/** Origins allowed to open a socket: the list, any localhost page, or everything with "*". */
function originOK(o) {
  if (ORIGINS.includes("*")) return true;
  if (!o) return false;
  if (ORIGINS.includes(o)) return true;
  try { const u = new URL(o); return u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]"; } catch { return false; }
}
const ipOf = (req) => (TRUST_PROXY && req.headers["x-forwarded-for"] ? String(req.headers["x-forwarded-for"]).split(",")[0].trim() : req.socket.remoteAddress) || "?";
/** true when this address did `kind` more than `max` times in the last `ms`. */
function tooMany(kind, ip, max, ms) {
  const now = Date.now(), k = kind + " " + ip, list = (tries.get(k) || []).filter((t) => now - t < ms);
  list.push(now); tries.set(k, list);
  return list.length > max;
}
function newCode() {
  for (let n = 0; n < 50; n++) {
    let c = "";
    for (let i = 0; i < 4; i++) c += CODE_ABC[crypto.randomInt(CODE_ABC.length)];
    if (!rooms.has(c)) return c;
  }
  return null;
}
const sha = (s) => crypto.createHash("sha256").update(s).digest();
const send = (ws, m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };
const err = (ws, e) => send(ws, { t: "err", e });
const rivalOf = (ws) => ws.match && ws.match.p[1 - ws.side];
const isOnline = (g, id) => online.has(g + " " + id);

function unwait(ws) {
  const w = ws.wait;
  if (!w) return;
  ws.wait = null;
  if (w.kind === "code") rooms.delete(w.code);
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
  if (r0 != null && r1 != null) { ok = r0 !== r1; to = m.p; if (ok) record(m, r0 ? 0 : 1, "agree"); }
  else if (m.gone) { ok = win === true && m.gone.live && m.gone.ms >= COUNT_AFTER_MS; if (ok) record(m, ws.side, "left"); }
  else return;
  for (const p of to) if (p.match === m || p === ws) send(p, { t: "rec", ok });
}
function record(m, winSide, how) {
  db.result(m.game, m.p[winSide].me.id, m.p[1 - winSide].me.id, how);
  log("result", m.game, how);
}

const handlers = {
  hello(ws, m) {
    if (ws.me || ws.legacy) return;
    const g = GAMES[m.game];
    if (!g) return err(ws, "game");
    if (m.v !== 1) return err(ws, "update");
    if (!ID.test(m.id) || !SECRET.test(m.secret)) return err(ws, "id");
    let p = db.player(g.id, m.id);
    if (p && !crypto.timingSafeEqual(Buffer.from(p.hash, "hex"), sha(m.secret))) return err(ws, "secret");
    if (!p) {
      if (tooMany("reg", ws.ip, 20, 3600e3)) return err(ws, "slow");
      db.addPlayer(g.id, m.id, sha(m.secret).toString("hex"));
      p = { name: null };
    }
    ws.g = g; ws.me = { id: m.id, name: p.name };
    const k = g.id + " " + m.id, old = online.get(k);
    if (old && old !== ws) { err(old, "elsewhere"); old.close(); }
    online.set(k, ws);
    send(ws, { t: "me", id: m.id, name: p.name, words: WORDS });
  },
  name(ws, m) {
    const w = Array.isArray(m.w) ? m.w : [];
    if (w.length !== 3 || !WORDS.every((l, i) => l.includes(w[i]))) return err(ws, "name");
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
    const code = String(m.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4), r = rooms.get(code);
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
    if (t) send(t, { t: "invited", id: me, name: ws.me.name });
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
    if (!m || m.gone || m.mode === "legacy") return;
    m.again[ws.side] = true;
    if (m.again[1 - ws.side]) round(m); else send(rivalOf(ws), { t: "again" });
  },
  leave(ws) { leave(ws, "left"); },
  /** "Add friend": only in a code match, and only when both press it. */
  friend(ws) {
    const m = ws.match, o = rivalOf(ws);
    if (!m || m.mode !== "code" || m.gone || db.isFriend(m.game, ws.me.id, o.me.id)) return;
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
    const name = String(m.name == null ? "" : m.name).replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, "").trim().slice(0, 24);
    if (name) send(rivalOf(ws), { t: "real", id: ws.me.id, name });
  },
  unfriend(ws, m) { if (ID.test(m.id)) db.unfriend(ws.g.id, ws.me.id, m.id); },
  block(ws, m) {
    if (!ID.test(m.id) || m.id === ws.me.id || !db.player(ws.g.id, m.id)) return;
    db.block(ws.g.id, ws.me.id, m.id); // silent: the other player is not told
  },
  unblock(ws, m) { if (ID.test(m.id)) db.unblock(ws.g.id, ws.me.id, m.id); },
  lists(ws) {
    const g = ws.g.id;
    send(ws, { t: "lists", friends: db.friends(g, ws.me.id).map((f) => ({ ...f, online: isOnline(g, f.id) })), blocks: db.blocks(g, ws.me.id) });
  },
  top(ws) { send(ws, { t: "top", list: db.top(ws.g.id, 20), me: db.rank(ws.g.id, ws.me.id) }); },
};
const NEEDS_NAME = new Set(["host", "join", "queue", "fwait"]);
const FREE = new Set(["hello", "ping"]); // before hello
const LEGACY = new Set(["host", "join", "m", "leave"]); // what an old client may do

const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/health") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ ok: true, rooms: rooms.size, online: online.size })); }
  if (u.pathname === "/top") {
    const g = GAMES[u.searchParams.get("game")], o = req.headers.origin;
    const h = { "content-type": "application/json", ...(o && originOK(o) ? { "access-control-allow-origin": o, vary: "origin" } : {}) };
    if (!g) { res.writeHead(404, h); return res.end('{"error":"game"}'); }
    res.writeHead(200, h);
    return res.end(JSON.stringify({ game: g.id, list: db.top(g.id, 50) }));
  }
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("versus-kit server. Enter this address in a game's matchmaking server setting.\n");
});
// Refused at the handshake, before a socket opens: pages from other sites, and too many sockets from one address.
const verifyClient = (info, done) => {
  if (!originOK(info.origin)) return done(false, 403, "Origin not allowed");
  if ((conns.get(ipOf(info.req)) || 0) >= PER_IP) return done(false, 429, "Too many connections");
  done(true);
};
const wss = new WebSocketServer({ server, maxPayload: MAX_MSG, verifyClient });

wss.on("connection", (ws, req) => {
  const ip = ipOf(req);
  conns.set(ip, (conns.get(ip) || 0) + 1);
  Object.assign(ws, { ip, alive: true, tokens: 60, last: Date.now(), me: null, g: null, wait: null, match: null });
  ws.on("pong", () => { ws.alive = true; });
  ws.on("message", (raw, bin) => {
    const now = Date.now(); // token bucket: 30 messages a second, bursts of 60
    ws.tokens = Math.min(60, ws.tokens + ((now - ws.last) / 1000) * 30); ws.last = now;
    if (bin || --ws.tokens < 0) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== "object" || typeof m.t !== "string") return;
    if (m.t === "ping") return send(ws, { t: "pong" });
    if (m.t === "r") m.t = "m"; // old clients' relay message
    // An old Call of Hangul (before versus-kit) starts with host or join: it gets a code match with old clients only.
    if (!ws.me && !ws.legacy && (m.t === "host" || m.t === "join")) { ws.legacy = true; ws.g = GAMES.coh; ws.me = null; }
    if (ws.legacy ? !LEGACY.has(m.t) : !ws.me && !FREE.has(m.t)) return ws.legacy ? undefined : err(ws, "hello");
    if (!Object.hasOwn(handlers, m.t)) return;
    if (NEEDS_NAME.has(m.t)) {
      if (ws.me && !ws.me.name) return err(ws, "noname");
      if (ws.match && ws.match.gone) ws.match = null; // the rival left: the old match is over for this purpose
      if (ws.match || ws.wait) return err(ws, "busy");
    }
    handlers[m.t](ws, m);
  });
  ws.on("close", () => {
    conns.set(ip, (conns.get(ip) || 1) - 1);
    if (conns.get(ip) <= 0) conns.delete(ip);
    leave(ws, "gone");
    if (ws.me && online.get(ws.g.id + " " + ws.me.id) === ws) online.delete(ws.g.id + " " + ws.me.id);
  });
  ws.on("error", () => {});
});

const sweep = setInterval(() => {
  for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); }
  const now = Date.now();
  for (const r of rooms.values()) if (now - r.made > WAIT_MS) { err(r.ws, "expired"); unwait(r.ws); }
  for (const [k, list] of tries) if (!list.some((t) => now - t < 3600e3)) tries.delete(k);
}, 30000);
wss.on("close", () => clearInterval(sweep));

if (require.main === module) {
  server.listen(PORT, () => log(`listening on ${PORT}; origins ${ORIGINS.join(" ")}; games ${Object.keys(GAMES).join(" ")}; db ${DB_FILE}`));
  const stop = () => { log("stopping"); wss.close(); server.close(() => { db.close(); process.exit(0); }); setTimeout(() => process.exit(0), 2000).unref(); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
}
module.exports = { server, wss, db, GAMES };
