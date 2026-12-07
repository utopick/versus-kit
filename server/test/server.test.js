// Run with: npm test (inside server/)
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "vk-test-"));
process.env.ALLOWED_ORIGINS = "https://utopick.github.io";
process.env.TRUST_PROXY = "1"; // each test client gets its own address, so the per-address limits stay out of the way
process.env.DB_FILE = path.join(TMP, "test.db");
process.env.WINS_PER_DAY = "7";
const test = require("node:test");
const assert = require("node:assert");
const WebSocket = require("ws");
const { server, wss, db } = require("../server.js");
const { openDb, MIGRATIONS } = require("../db.js");
const WORDS = require("../words.js");

let url;
test.before(() => new Promise((ok) => server.listen(0, () => { url = `ws://127.0.0.1:${server.address().port}`; ok(); })));
test.after(() => { for (const c of wss.clients) c.terminate(); wss.close(); server.close(); db.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

/** A client that queues what it receives, so a test can wait for the next message of a kind. */
function client(origin = "https://utopick.github.io", ip = "10.0." + Math.floor(Math.random() * 250) + "." + Math.floor(Math.random() * 250)) {
  const ws = new WebSocket(url, { origin, headers: { "x-forwarded-for": ip } }), box = [], waiters = [];
  ws.on("message", (d) => { const m = JSON.parse(d); const i = waiters.findIndex((w) => w.t === m.t); if (i >= 0) waiters.splice(i, 1)[0].ok(m); else box.push(m); });
  ws.next = (t, ms = 1500) => new Promise((ok, no) => {
    const i = box.findIndex((m) => m.t === t);
    if (i >= 0) return ok(box.splice(i, 1)[0]);
    const w = { t, ok }; waiters.push(w);
    setTimeout(() => { const j = waiters.indexOf(w); if (j >= 0) { waiters.splice(j, 1); no(new Error("no " + t)); } }, ms);
  });
  /** true when nothing of kind t arrives within ms */
  ws.none = (t, ms = 300) => ws.next(t, ms).then(() => false, () => true);
  ws.say = (m) => ws.send(JSON.stringify(m));
  ws.ready = new Promise((ok, no) => { ws.on("open", ok); ws.on("close", (c) => no(new Error("closed " + c))); ws.on("error", (e) => no(e)); });
  return ws;
}
let nameN = 0;
/** A registered player with a fresh id and a unique three-word name. */
async function player(game = "coh", id = crypto.randomUUID(), secret = crypto.randomBytes(32).toString("hex"), ip) {
  const ws = client(undefined, ip);
  await ws.ready;
  ws.say({ t: "hello", v: 1, game, id, secret });
  const me = await ws.next("me");
  if (!me.name) {
    const n = nameN++;
    ws.say({ t: "name", w: [WORDS[0][n % 48], WORDS[1][Math.floor(n / 48) % 48], WORDS[2][7]] });
    me.name = (await ws.next("me")).name;
  }
  Object.assign(ws, { id, secret, name: me.name });
  return ws;
}
const card = { pair: "en>ko", th: "ko", diff: "normal" };
async function codeMatch(a, b) {
  a.say({ t: "host", card });
  const { code } = await a.next("code");
  b.say({ t: "join", code, card: { pair: "es>ja", th: "es", diff: "hard" } });
  return Promise.all([a.next("start"), b.next("start")]);
}

test("names: three words from the lists, unique per server, kept with the secret", async () => {
  const id = crypto.randomBytes(16).toString("hex"), secret = crypto.randomBytes(32).toString("hex");
  const p = client(); await p.ready;
  p.say({ t: "queue", key: "en>ko" });
  assert.equal((await p.next("err")).e, "hello");
  p.say({ t: "hello", v: 1, game: "coh", id, secret });
  const me = await p.next("me");
  assert.equal(me.name, null); assert.equal(me.words.length, 3);
  p.say({ t: "queue", key: "en>ko" });
  assert.equal((await p.next("err")).e, "noname");
  for (const w of [["Otter", "Fork"], ["Otter", "Fork", "Hello"], ["otter", "Fork", "Daisy"], ["Otter", "Fork", "Daisy", "X"], "Otter_Fork_Daisy"]) {
    p.say({ t: "name", w });
    assert.equal((await p.next("err")).e, "name", JSON.stringify(w));
  }
  p.say({ t: "name", w: ["Otter", "Fork", "Daisy"] });
  assert.equal((await p.next("me")).name, "Otter_Fork_Daisy");
  const q = await player();
  q.say({ t: "name", w: ["Otter", "Fork", "Daisy"] });
  assert.equal((await q.next("err")).e, "taken");
  const other = await player("coh");
  other.say({ t: "name", w: ["Otter", "Fork", "Daisy"] });
  assert.equal((await other.next("err")).e, "taken", "unique across the server");
  // the same id with another secret is refused; with the right secret the name comes back
  const x = client(); await x.ready;
  x.say({ t: "hello", v: 1, game: "coh", id, secret: "0".repeat(64) });
  assert.equal((await x.next("err")).e, "secret");
  p.close();
  const y = client(); await y.ready;
  y.say({ t: "hello", v: 1, game: "coh", id, secret });
  assert.equal((await y.next("me")).name, "Otter_Fork_Daisy");
  // a second device with the same identity replaces the first
  const z = client(); await z.ready;
  z.say({ t: "hello", v: 1, game: "coh", id, secret });
  await z.next("me");
  assert.equal((await y.next("err")).e, "elsewhere");
  // unknown game, old hello
  const u = client(); await u.ready;
  u.say({ t: "hello", v: 1, game: "nope", id, secret });
  assert.equal((await u.next("err")).e, "game");
  u.say({ t: "hello", v: 2, game: "coh", id, secret });
  assert.equal((await u.next("err")).e, "update");
  [q, other, x, y, z, u].forEach((w) => w.close());
});

test("code match: cards are cleaned, schema drops free text and unknown fields", async () => {
  const a = await player(), b = await player();
  a.say({ t: "host", card: { pair: "en>ko", th: "ko", diff: "normal", name: "Ana", av: "🐯" } });
  const { code } = await a.next("code");
  assert.match(code, /^[A-Z2-9]{4}$/);
  b.say({ t: "join", code: code.toLowerCase(), card: { pair: "hello there", th: "es", diff: "hard" } });
  const [sa, sb] = await Promise.all([a.next("start"), b.next("start")]);
  assert.equal(sa.you, 0); assert.equal(sb.you, 1); assert.equal(sa.seed, sb.seed); assert.equal(sa.mode, "code");
  assert.deepEqual(sb.rival, { id: a.id, name: a.name, card: { pair: "en>ko", th: "ko", diff: "normal" } }, "no name, no picture");
  assert.deepEqual(sa.rival.card, {}, "a card with a bad field is dropped whole");
  assert.equal(sa.rival.name, b.name);
  b.say({ t: "m", d: { k: "s", w: 50.123456, p: 10, n: 3, c: 2, m: 120, msg: "hi, where do you live?", f: [[1, 2, 3, 0]] } });
  assert.deepEqual((await a.next("m")).d, { k: "s", w: 50.12, p: 10, n: 3, c: 2, m: 120 }, "unknown fields are stripped, numbers rounded");
  for (const d of [{ k: "chat", text: "hi" }, { k: "s", w: "hello" }, { k: "s", w: 500 }, { k: "hit", a: [1, 2] }, { k: "s", n: 1.5 }, "hi", { k: "toString" }, { k: "__proto__" }]) b.say({ t: "m", d });
  b.say({ t: "m", d: { k: "hit", a: 7 } });
  assert.deepEqual((await a.next("m")).d, { k: "hit", a: 7 }, "only the valid message arrives");
  assert.ok(await a.none("m"), "nothing else came through");
  b.say({ t: "sig", d: { sdp: "x" } });
  b.say({ t: "r", d: { k: "over" } });
  assert.deepEqual((await a.next("m")).d, { k: "over" });
  assert.ok(await a.none("sig"), "no WebRTC handshake is passed");
  a.close(); b.close();
});

test("a wrong code, a used code and a foreign origin are refused; guessing is slowed", async () => {
  const a = await player(), b = await player(), c = await player();
  c.say({ t: "join", code: "ZZZZ" });
  assert.equal((await c.next("err")).e, "nocode");
  const [, ] = await codeMatch(a, b);
  a.say({ t: "host" });
  assert.equal((await a.next("err")).e, "busy");
  const x = client("https://evil.example");
  await assert.rejects(x.ready, /403/);
  const lh = client("http://localhost:8765");
  await lh.ready; lh.close();
  let slow = false;
  for (let i = 0; i < 14; i++) { c.say({ t: "join", code: "QQQ" + i }); if ((await c.next("err")).e === "slow") slow = true; }
  assert.ok(slow);
  [a, b, c].forEach((w) => w.close());
});

test("random match pairs players with the same key and shows only public names", async () => {
  const a = await player(), b = await player(), c = await player();
  a.say({ t: "queue", key: "en>ko", card });
  assert.equal((await a.next("wait")).mode, "random");
  c.say({ t: "queue", key: "es>ja", card });
  await c.next("wait");
  c.say({ t: "queue", key: "es>ja" });
  assert.equal((await c.next("err")).e, "busy");
  b.say({ t: "queue", key: "free text", card });
  assert.equal((await b.next("err")).e, "key");
  b.say({ t: "queue", key: "en>ko", card });
  const [sa, sb] = await Promise.all([a.next("start"), b.next("start")]);
  assert.equal(sa.mode, "random");
  assert.equal(sa.rival.name, b.name); assert.equal(sb.rival.name, a.name);
  assert.ok(await c.none("start"), "a different key doesn't match");
  c.say({ t: "cancel" });
  c.say({ t: "queue", key: "en>ko", card });
  await c.next("wait");
  [a, b, c].forEach((w) => w.close());
});

test("friends: only when both press Add friend in a code match; real names pass once; remove works both ways", async () => {
  const a = await player(), b = await player(), c = await player(), d = await player();
  // not in a random match
  c.say({ t: "queue", key: "ja>ko" }); d.say({ t: "queue", key: "ja>ko" });
  await Promise.all([c.next("start"), d.next("start")]);
  c.say({ t: "friend" }); d.say({ t: "friend" });
  assert.ok(await c.none("friended"));
  await codeMatch(a, b);
  a.say({ t: "friend" });
  await b.next("fask");
  a.say({ t: "lists" });
  assert.deepEqual((await a.next("lists")).friends, [], "one side alone is not a friendship");
  a.say({ t: "real", name: "Ana" });
  assert.ok(await b.none("real"), "no real name before the friendship");
  b.say({ t: "friend" });
  const [fa, fb] = await Promise.all([a.next("friended"), b.next("friended")]);
  assert.equal(fa.id, b.id); assert.equal(fb.name, a.name);
  a.say({ t: "real", name: "Ana‮\u0007 García the long name of many letters" });
  const ra = await b.next("real");
  assert.equal(ra.id, a.id); assert.equal(ra.name, "Ana García the long name");
  a.say({ t: "real", name: "Again" });
  assert.ok(await b.none("real"), "only once");
  b.say({ t: "real", name: "Bo" });
  assert.equal((await a.next("real")).name, "Bo");
  a.say({ t: "lists" });
  const la = await a.next("lists");
  assert.deepEqual(la.friends, [{ id: b.id, name: b.name, online: true }]);
  // waiting for friends: c (not a friend) never matches a
  a.say({ t: "leave" }); b.say({ t: "leave" });
  a.say({ t: "fwait", card });
  await a.next("wait");
  c.say({ t: "leave" });
  c.say({ t: "fwait", id: a.id });
  assert.equal((await c.next("err")).e, "nofriend");
  b.say({ t: "fwait", id: a.id, card });
  await Promise.all([a.next("start"), b.next("start")]);
  // remove friend from one side: gone for both
  b.say({ t: "unfriend", id: a.id });
  a.say({ t: "lists" });
  assert.deepEqual((await a.next("lists")).friends, []);
  [a, b, c, d].forEach((w) => w.close());
});

test("an invite reaches an online friend, who answers by waiting for them", async () => {
  const a = await player(), b = await player();
  await codeMatch(a, b);
  a.say({ t: "friend" }); b.say({ t: "friend" });
  await Promise.all([a.next("friended"), b.next("friended")]);
  a.say({ t: "leave" }); b.say({ t: "leave" });
  a.say({ t: "fwait", id: b.id, card });
  const inv = await b.next("invited");
  assert.deepEqual(inv, { t: "invited", id: a.id, name: a.name });
  b.say({ t: "fwait", id: a.id, card });
  const sb = await b.next("start");
  assert.equal(sb.mode, "friend");
  a.close(); b.close();
});

test("blocks: silent, end a friendship, and stop pairing in code, random and friend matches", async () => {
  const a = await player(), b = await player();
  await codeMatch(a, b);
  a.say({ t: "friend" }); b.say({ t: "friend" });
  await Promise.all([a.next("friended"), b.next("friended")]);
  b.say({ t: "block", id: a.id });
  b.say({ t: "leave" });
  assert.equal((await a.next("left")).why, "left", "a only sees that b left");
  b.say({ t: "lists" });
  const lb = await b.next("lists");
  assert.deepEqual(lb.friends, []); assert.deepEqual(lb.blocks, [{ id: a.id, name: a.name }]);
  a.say({ t: "lists" });
  assert.deepEqual((await a.next("lists")).friends, [], "the friendship ended for both");
  // code: the blocked player's join looks like a wrong code, in both directions
  a.say({ t: "host", card });
  const { code } = await a.next("code");
  b.say({ t: "join", code });
  assert.equal((await b.next("err")).e, "nocode");
  a.say({ t: "cancel" });
  b.say({ t: "host", card });
  const c2 = (await b.next("code")).code;
  a.say({ t: "join", code: c2 });
  assert.equal((await a.next("err")).e, "nocode");
  b.say({ t: "cancel" });
  // random: they wait side by side, a third player takes one of them
  a.say({ t: "queue", key: "ko>en", card }); await a.next("wait");
  b.say({ t: "queue", key: "ko>en", card }); await b.next("wait");
  assert.ok(await a.none("start"));
  const c = await player();
  c.say({ t: "queue", key: "ko>en", card });
  const sc = await c.next("start");
  assert.equal(sc.rival.id, a.id);
  // friend: no longer friends, so fwait for them is refused
  b.say({ t: "cancel" });
  b.say({ t: "fwait", id: a.id });
  assert.equal((await b.next("err")).e, "nofriend");
  // unblock, and they can meet again by code
  b.say({ t: "unblock", id: a.id });
  c.close(); a.say({ t: "leave" });
  b.say({ t: "host", card });
  const c3 = (await b.next("code")).code;
  a.say({ t: "join", code: c3 });
  await a.next("start");
  a.close(); b.close();
});

test("scores: a result counts when both agree, per game; the scoreboard ranks by wins", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const a = await player(), b = await player();
  await codeMatch(a, b);
  t.mock.timers.tick(21000);
  a.say({ t: "result", win: true }); b.say({ t: "result", win: false });
  assert.deepEqual([(await a.next("rec")).ok, (await b.next("rec")).ok], [true, true]);
  // rematch, both claim the win: nothing counts
  a.say({ t: "again" });
  await b.next("again");
  b.say({ t: "again" });
  await Promise.all([a.next("start"), b.next("start")]);
  t.mock.timers.tick(21000);
  a.say({ t: "result", win: true }); b.say({ t: "result", win: true });
  assert.equal((await a.next("rec")).ok, false);
  a.say({ t: "result", win: false });
  assert.ok(await a.none("rec"), "one result per round");
  a.say({ t: "top" });
  const top = await a.next("top");
  const ra = top.list.find((r) => r.name === a.name), rb = top.list.find((r) => r.name === b.name);
  assert.deepEqual(ra, { name: a.name, wins: 1, losses: 0, played: 1 });
  assert.deepEqual(rb, { name: b.name, wins: 0, losses: 1, played: 1 });
  assert.equal(top.me.wins, 1); assert.ok(top.me.rank >= 1);
  b.say({ t: "top" });
  assert.ok((await b.next("top")).me.rank > top.me.rank);
  // the scoreboard of another game knows nothing of it
  const http = await fetch(`http://127.0.0.1:${server.address().port}/top?game=coh`).then((r) => r.json());
  assert.ok(http.list.some((r) => r.name === a.name));
  db.result("othergame", "x".repeat(32), "y".repeat(32), "agree");
  assert.deepEqual(db.top("othergame", 10).filter((r) => r.name), []);
  assert.equal(db.rank("othergame", a.id), null);
  assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/top?game=nope`)).status, 404);
  a.close(); b.close();
});

test("disconnect: the other side is told; a win counts only past 20 s", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const a = await player(), b = await player();
  await codeMatch(a, b);
  a.say({ t: "m", d: { k: "s", w: 80, p: 0, n: 4, c: 1, m: 90 } });
  await b.next("m");
  t.mock.timers.tick(5000);
  a.close();
  const left = await b.next("left");
  assert.equal(left.live, true); assert.equal(left.ms, 5000);
  b.say({ t: "result", win: true });
  assert.equal((await b.next("rec")).ok, false, "left at 5 s: doesn't count");
  b.close();
  const c = await player(), d = await player();
  await codeMatch(c, d);
  t.mock.timers.tick(21000);
  c.say({ t: "leave" });
  assert.equal((await d.next("left")).ms, 21000);
  d.say({ t: "result", win: false });
  assert.equal((await d.next("rec")).ok, false, "losing to the stand-in doesn't count");
  const e = await player(), f = await player();
  await codeMatch(e, f);
  t.mock.timers.tick(25000);
  e.close();
  await f.next("left");
  f.say({ t: "result", win: true });
  assert.equal((await f.next("rec")).ok, true, "left at 25 s: the win counts");
  f.say({ t: "top" });
  assert.equal((await f.next("top")).me.wins, 1);
  assert.deepEqual(db.rank("coh", e.id), { rank: db.rank("coh", e.id).rank, wins: 0, losses: 1, played: 1 }, "the one who left gets the loss");
  [c, d, f].forEach((w) => w.close());
});

test("an old Call of Hangul still plays a code match with another old one, without names or WebRTC", async () => {
  const a = client(), b = client(), n = await player();
  await Promise.all([a.ready, b.ready]);
  a.say({ t: "host", name: "Ana", av: "🐯", pair: "en>ko", th: "en", diff: "calm" });
  const { code } = await a.next("code");
  n.say({ t: "join", code });
  assert.equal((await n.next("err")).e, "nocode", "new clients don't meet old ones");
  b.say({ t: "join", code, name: "Bo", pair: "es>ja", th: "es" });
  const [sa, sb] = await Promise.all([a.next("start"), b.next("start")]);
  assert.deepEqual(sb.rival, { name: "", av: "", pair: "en>ko", th: "en", diff: "calm" });
  assert.deepEqual(sa.ice, []);
  b.say({ t: "r", d: { k: "s", w: 90, f: [[1, 2, 3, 0]], name: "x" } });
  assert.deepEqual((await a.next("r")).d, { k: "s", w: 90 });
  b.say({ t: "r", d: { k: "chat", text: "hello" } });
  b.say({ t: "sig", d: { sdp: "x" } });
  b.say({ t: "lists" });
  assert.ok(await a.none("r")); assert.ok(await a.none("sig")); assert.ok(await b.none("lists"));
  b.close();
  assert.equal((await a.next("left")).why, "gone");
  a.close(); n.close();
});

test("an old database file loads, keeps its data and is not migrated twice", () => {
  const file = path.join(TMP, "old.db");
  const { DatabaseSync } = require("node:sqlite");
  const v1 = new DatabaseSync(file); // a file from the first server, schema 1
  v1.exec(MIGRATIONS[0] + "; PRAGMA user_version = 1;");
  v1.close();
  const d1 = openDb(file);
  d1.addPlayer("coh", "a".repeat(32), "00");
  d1.setName("coh", "a".repeat(32), "Owl_Kite_Fern");
  d1.result("coh", "a".repeat(32), "b".repeat(32), "agree");
  d1.close();
  const d2 = openDb(file);
  assert.equal(d2.player("coh", "a".repeat(32)).name, "Owl_Kite_Fern");
  assert.equal(d2.rank("coh", "a".repeat(32)).wins, 1);
  d2.close();
  const raw = new DatabaseSync(file);
  assert.equal(raw.prepare("PRAGMA user_version").get().user_version, MIGRATIONS.length);
  raw.exec("PRAGMA user_version = 99"); raw.close();
  assert.throws(() => openDb(file), /newer server/);
});

/* ---- security review fixes ---- */
const port = () => server.address().port;
/** true when the server still answers on a fresh socket */
async function alive() { const p = client(); await p.ready; p.say({ t: "ping" }); await p.next("pong"); p.close(); return true; }
/** a code match played for `ms`, then a agrees it won */
async function playRound(t, a, b, ms = 21000) {
  t.mock.timers.tick(ms);
  a.say({ t: "result", win: true }); b.say({ t: "result", win: false });
  const ok = (await a.next("rec")).ok; await b.next("rec");
  return ok;
}
async function rematch(a, b) {
  a.say({ t: "again" }); await b.next("again"); b.say({ t: "again" });
  await Promise.all([a.next("start"), b.next("start")]);
}

test("hostile values don't crash the server: prototype keys, objects with a broken toString, odd URLs", async () => {
  const id = crypto.randomBytes(16).toString("hex"), secret = crypto.randomBytes(32).toString("hex");
  for (const game of ["__proto__", "constructor", "toString", "hasOwnProperty", { a: 1 }, 7]) {
    const p = client(); await p.ready;
    p.say({ t: "hello", v: 1, game, id, secret });
    assert.equal((await p.next("err")).e, "game", JSON.stringify(game));
    p.close();
  }
  const a = await player(), b = await player();
  const bad = { toString: 1, valueOf: 1 }; // String() of this throws
  a.say({ t: "join", code: bad });
  assert.equal((await a.next("err")).e, "nocode");
  await codeMatch(a, b);
  a.say({ t: "friend" }); b.say({ t: "friend" });
  await Promise.all([a.next("friended"), b.next("friended")]);
  a.say({ t: "real", name: bad });
  for (const m of [{ t: "__proto__" }, { t: "constructor" }, { t: "m", d: { k: "constructor" } }, { t: "m", d: { k: "hasOwnProperty" } },
    { t: "m", d: JSON.parse('{"k":"s","__proto__":{"w":5}}') }, { t: "block", id: bad }, { t: "fwait", id: bad, card: bad }, { t: "queue", key: bad }]) a.say(m);
  assert.ok(await alive());
  for (const q of ["/top?game=__proto__", "/top?game=constructor", "/top", "//x/top?game=coh", "/%zz"]) {
    const r = await fetch(`http://127.0.0.1:${port()}${q}`);
    assert.ok(r.status === 404 || r.status === 200, q + " " + r.status);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  }
  assert.equal((await fetch(`http://127.0.0.1:${port()}/health`, { method: "POST" })).status, 405);
  assert.ok(await alive());
  a.close(); b.close();
});

test("real names: only letters, marks, digits and spaces pass, never markup or invisible characters", async () => {
  const a = await player(), b = await player();
  await codeMatch(a, b);
  a.say({ t: "friend" }); b.say({ t: "friend" });
  await Promise.all([a.next("friended"), b.next("friended")]);
  a.say({ t: "real", name: "<b>Zoe</b>\u200b\u202e\u2028 Le\u0301\u0301\u0301\u0301" });
  assert.equal((await b.next("real")).name, "bZoeb L\u00e9\u0301\u0301", "no <>/, no invisible or direction characters, 2 marks at most");
  b.say({ t: "real", name: "김민준 O'Neil-Ruiz 😀" });
  assert.equal((await a.next("real")).name, "김민준 O'Neil-Ruiz");
  a.close(); b.close();
});

test("TRUST_PROXY takes the address the proxy added (right-most), not the one the client wrote", async () => {
  const open = [];
  for (let i = 0; i < 8; i++) { const c = client(undefined, `203.0.113.${i}, 10.66.0.1`); await c.ready; open.push(c); }
  const ninth = client(undefined, "198.51.100.7, 10.66.0.1");
  await assert.rejects(ninth.ready, /429/, "a spoofed first hop doesn't get around the limit");
  // IPv6: one /64 is one address
  for (let i = 0; i < 8; i++) { const c = client(undefined, `2001:db8:1:2::${i + 1}`); await c.ready; open.push(c); }
  await assert.rejects(client(undefined, "2001:db8:1:2:ffff::9").ready, /429/);
  open.forEach((c) => c.close());
});

test("a socket that never says hello is dropped", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const p = client(); await p.ready;
  const closed = new Promise((ok) => p.on("close", ok));
  t.mock.timers.tick(10001);
  await closed;
});

test("a player without a public name can only pick one", async () => {
  const p = client(); await p.ready;
  p.say({ t: "hello", v: 1, game: "coh", id: crypto.randomBytes(16).toString("hex"), secret: crypto.randomBytes(32).toString("hex") });
  await p.next("me");
  for (const t of ["lists", "top", "block", "friend"]) { p.say({ t, id: "a".repeat(32) }); assert.equal((await p.next("err")).e, "noname", t); }
  p.close();
});

test("renames are limited", async () => {
  const p = await player();
  for (let i = 0; i < 11; i++) p.say({ t: "name", w: [WORDS[0][i], WORDS[1][i], WORDS[2][40]] });
  assert.equal((await p.next("err")).e, "slow", "the 11th rename within an hour");
  p.close();
});

test("rematch and Add friend reach the rival once, not on every press; invitations are limited", async () => {
  const a = await player(), b = await player();
  await codeMatch(a, b);
  a.say({ t: "again" }); a.say({ t: "again" }); a.say({ t: "friend" }); a.say({ t: "friend" });
  await b.next("again"); await b.next("fask");
  assert.ok(await b.none("again")); assert.ok(await b.none("fask"));
  b.say({ t: "friend" });
  await Promise.all([a.next("friended"), b.next("friended")]);
  a.say({ t: "leave" }); b.say({ t: "leave" });
  let n = 0;
  for (let i = 0; i < 5; i++) { a.say({ t: "fwait", id: b.id, card }); await a.next("wait"); a.say({ t: "cancel" }); }
  while (await b.next("invited", 300).then(() => true, () => false)) n++;
  assert.equal(n, 3);
  a.close(); b.close();
});

test("scores can't be farmed: short rounds, the same pair or one winner too often; the same address counts", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const a = await player(), b = await player(), c = await player();
  await codeMatch(a, b);
  assert.equal(await playRound(t, a, b, 3000), false, "a 3-second round doesn't count");
  for (let i = 0; i < 5; i++) { await rematch(a, b); assert.equal(await playRound(t, a, b), true, "round " + i); }
  await rematch(a, b);
  assert.equal(await playRound(t, a, b), false, "a sixth result between the same two in a day doesn't count");
  a.say({ t: "leave" }); b.say({ t: "leave" });
  await codeMatch(a, c);
  assert.equal(await playRound(t, a, c), true);
  await rematch(a, c);
  assert.equal(await playRound(t, a, c), true);
  await rematch(a, c);
  assert.equal(await playRound(t, a, c), false, "past WINS_PER_DAY (7 in this test) a win doesn't count");
  a.say({ t: "top" });
  assert.equal((await a.next("top")).me.wins, 7);
  t.mock.timers.tick(864e5); // a day later the pair counts again
  await rematch(a, c);
  assert.equal(await playRound(t, a, c), true);
  // two identities on one address (siblings, classmates) count like anyone else, also through the disconnect rule
  const x = await player(undefined, undefined, undefined, "10.200.0.9"), y = await player(undefined, undefined, undefined, "10.200.0.9");
  await codeMatch(x, y);
  assert.equal(await playRound(t, x, y), true);
  await rematch(x, y);
  t.mock.timers.tick(25000);
  y.close(); await x.next("left");
  x.say({ t: "result", win: true });
  assert.equal((await x.next("rec")).ok, true);
  [a, b, c, x].forEach((w) => w.close());
});

test("blocks per player are capped; unnamed identities are purged after a day", async () => {
  const a = await player();
  for (let i = 0; i < 500; i++) { const id = crypto.randomBytes(16).toString("hex"); db.addPlayer("coh", id, "00"); db.block("coh", a.id, id); }
  const z = await player();
  a.say({ t: "block", id: z.id });
  a.say({ t: "lists" });
  const l = await a.next("lists");
  assert.equal(l.blocks.length, 500); assert.ok(!l.blocks.some((x) => x.id === z.id));
  const before = db.purge(Date.now() + 1);
  assert.ok(before >= 500, "the unnamed ones go");
  assert.ok(db.player("coh", a.id) && db.player("coh", z.id), "named players stay");
  a.close(); z.close();
});

/* ---- UUID identities and moving to another device ---- */
test("identities: a new UUID that clashes gets idtaken; old 32-hex ids still work; a rename keeps the id", async () => {
  const a = await player();
  assert.match(a.id, /^[0-9a-f-]{36}$/);
  const c = client(); await c.ready;
  c.say({ t: "hello", v: 1, game: "coh", id: a.id, secret: crypto.randomBytes(32).toString("hex"), new: true });
  assert.equal((await c.next("err")).e, "idtaken", "a brand-new id that exists is refused with its own code");
  const id2 = crypto.randomUUID();
  c.say({ t: "hello", v: 1, game: "coh", id: id2, secret: crypto.randomBytes(32).toString("hex"), new: true });
  assert.equal((await c.next("me")).id, id2, "the retry with another UUID registers");
  for (const id of ["A".repeat(32), "not-a-uuid", crypto.randomUUID().toUpperCase(), "0".repeat(36)]) {
    const z = client(); await z.ready;
    z.say({ t: "hello", v: 1, game: "coh", id, secret: "0".repeat(64) });
    assert.equal((await z.next("err")).e, "id", id); z.close();
  }
  const old = await player("coh", crypto.randomBytes(16).toString("hex"));
  assert.ok(old.name, "an identity from before UUIDs registers and names itself");
  const before = a.id;
  a.say({ t: "name", w: ["Owl", "Kite", "Moss"] });
  const me = await a.next("me");
  assert.equal(me.id, before); assert.equal(me.name, "Owl_Kite_Moss");
  assert.equal(db.player("coh", before).name, "Owl_Kite_Moss");
  [a, c, old].forEach((w) => w.close());
});

test("moving to another device: a one-time code, a new secret, the old one dead, friends and scores follow", async (t) => {
  const a = await player(), b = await player(), stranger = await player();
  // a friend and a score to carry along
  await codeMatch(a, b);
  a.say({ t: "friend" }); await b.next("fask"); b.say({ t: "friend" });
  await Promise.all([a.next("friended"), b.next("friended")]);
  db.result("coh", a.id, b.id, "agree");
  a.say({ t: "leave" }); await b.next("left");
  a.say({ t: "xfer", real: { [b.id]: "Bo<b>", [stranger.id]: "Not a friend", nope: "x", ["__proto__"]: "y" } });
  const { code } = await a.next("xcode");
  assert.match(code, /^[A-HJKMNP-Z2-9]{8}$/);
  // wrong codes: refused, and limited per address
  const n = client(undefined, "10.77.0.1"); await n.ready;
  for (let i = 0; i < 9; i++) { n.say({ t: "xtake", v: 1, game: "coh", code: "AAAA" + i }); assert.equal((await n.next("err")).e, "nocode"); }
  n.say({ t: "xtake", v: 1, game: "coh", code: "BBBBBBBB" }); assert.equal((await n.next("err")).e, "nocode");
  n.say({ t: "xtake", v: 1, game: "coh", code });
  assert.equal((await n.next("err")).e, "slow", "the 11th try in an hour from one address is refused, even with the right code");
  n.close();
  // the right code from another device: the same id, a new secret, the public name; the old device is told
  const d = client(); await d.ready;
  d.say({ t: "xtake", v: 1, game: "coh", code: code.toLowerCase().replace(/(....)/, "$1-") });
  const x = await d.next("xid");
  assert.equal(x.id, a.id); assert.notEqual(x.secret, a.secret); assert.match(x.secret, /^[0-9a-f]{64}$/);
  assert.deepEqual(x.real, { [b.id]: "Bob" }, "real names: friends only, cleaned");
  assert.equal((await d.next("me")).name, a.name);
  await a.next("moved");
  // single use
  const e = client(); await e.ready;
  e.say({ t: "xtake", v: 1, game: "coh", code }); assert.equal((await e.next("err")).e, "nocode");
  // the old secret is dead, the new one works
  e.say({ t: "hello", v: 1, game: "coh", id: a.id, secret: a.secret });
  assert.equal((await e.next("err")).e, "secret");
  d.say({ t: "lists" });
  assert.deepEqual((await d.next("lists")).friends.map((f) => f.id), [b.id]);
  d.say({ t: "top" });
  assert.equal((await d.next("top")).me.wins, 1);
  d.close();
  const f = client(); await f.ready;
  f.say({ t: "hello", v: 1, game: "coh", id: a.id, secret: x.secret });
  assert.equal((await f.next("me")).name, a.name);
  // a code dies with the socket that showed it, and after 10 minutes
  f.say({ t: "xfer" });
  const c2 = (await f.next("xcode")).code;
  f.say({ t: "cancel" });
  await new Promise((ok) => setTimeout(ok, 50));
  e.say({ t: "xtake", v: 1, game: "coh", code: c2 }); assert.equal((await e.next("err")).e, "nocode", "cancelled");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  f.say({ t: "xfer" });
  const c3 = (await f.next("xcode")).code;
  t.mock.timers.tick(10 * 60 * 1000 + 1);
  e.say({ t: "xtake", v: 1, game: "coh", code: c3 }); assert.equal((await e.next("err")).e, "nocode", "expired");
  t.mock.timers.reset();
  // codes per identity are limited (5 an hour; 3 used above, counting the first)
  f.say({ t: "cancel" });
  for (let i = 0; i < 2; i++) { f.say({ t: "xfer" }); await f.next("xcode"); f.say({ t: "cancel" }); }
  f.say({ t: "xfer" }); assert.equal((await f.next("err")).e, "slow");
  [b, stranger, e, f].forEach((w) => w.close());
});
