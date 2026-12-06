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
const test = require("node:test");
const assert = require("node:assert");
const WebSocket = require("ws");
const { server, wss, db } = require("../server.js");
const { openDb } = require("../db.js");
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
async function player(game = "coh", id = crypto.randomBytes(16).toString("hex"), secret = crypto.randomBytes(32).toString("hex")) {
  const ws = client();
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

test("scores: a result counts when both agree, per game; the scoreboard ranks by wins", async () => {
  const a = await player(), b = await player();
  await codeMatch(a, b);
  a.say({ t: "result", win: true }); b.say({ t: "result", win: false });
  assert.deepEqual([(await a.next("rec")).ok, (await b.next("rec")).ok], [true, true]);
  // rematch, both claim the win: nothing counts
  a.say({ t: "again" });
  await b.next("again");
  b.say({ t: "again" });
  await Promise.all([a.next("start"), b.next("start")]);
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
  const d1 = openDb(file);
  d1.addPlayer("coh", "a".repeat(32), "00");
  d1.setName("coh", "a".repeat(32), "Owl_Kite_Fern");
  d1.result("coh", "a".repeat(32), "b".repeat(32), "agree");
  d1.close();
  const d2 = openDb(file);
  assert.equal(d2.player("coh", "a".repeat(32)).name, "Owl_Kite_Fern");
  assert.equal(d2.rank("coh", "a".repeat(32)).wins, 1);
  d2.close();
  const { DatabaseSync } = require("node:sqlite");
  const raw = new DatabaseSync(file);
  assert.equal(raw.prepare("PRAGMA user_version").get().user_version, 1);
  raw.exec("PRAGMA user_version = 99"); raw.close();
  assert.throws(() => openDb(file), /newer server/);
});
