// The browser module against a real server, in Node (its WebSocket sends no Origin, hence "*").
// Run from the repository: node --test --test-force-exit tests/   (after npm ci in server/)
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "vk-kit-"));
process.env.ALLOWED_ORIGINS = "*";
process.env.DB_FILE = path.join(TMP, "kit.db");
const test = require("node:test");
const assert = require("node:assert");
const { server, wss, db } = require("../server/server.js");
require("../client/versus-kit.js");
const { VersusKit } = globalThis;

let addr;
test.before(() => new Promise((ok) => server.listen(0, () => { addr = `127.0.0.1:${server.address().port}`; ok(); })));
test.after(() => { for (const c of wss.clients) c.terminate(); wss.close(); server.close(); db.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

/** A kit with an in-memory store; next(type) waits for an event. */
function kit(profile, realName, store = new Map()) {
  const box = [], waiters = [];
  const st = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v) };
  const k = VersusKit.create({ game: "coh", server: addr, profile, realName: () => realName, store: st,
    on: (t, d) => { const i = waiters.findIndex((w) => w.t === t); if (i >= 0) waiters.splice(i, 1)[0].ok(d); else box.push({ t, d }); } });
  k.next = (t) => new Promise((ok, no) => {
    const i = box.findIndex((e) => e.t === t);
    if (i >= 0) return ok(box.splice(i, 1)[0].d);
    waiters.push({ t, ok }); setTimeout(() => no(new Error("no " + t)), 1500);
  });
  k.store = store;
  return k;
}

test("name, code match, friends with real names, and the identity kept on the device", async () => {
  const a = kit("p1", "Ana"), b = kit("p1", "Bo");
  a.open(); b.open();
  assert.equal((await a.next("me")).name, null);
  await b.next("me");
  assert.equal(a.words.length, 3);
  const w = a.randomName();
  assert.equal(w.length, 3);
  a.setName(w);
  assert.equal((await a.next("me")).name, w.join("_"));
  b.setName(w);
  assert.equal((await b.next("err")).e, "taken");
  b.setName(["Owl", "Kite", "Fern"]); await b.next("me");
  a.host({ pair: "en>ko", th: "ko", diff: "normal" });
  const { code } = await a.next("code");
  b.join(code, { pair: "es>ja", th: "es", diff: "hard" });
  const [sa, sb] = await Promise.all([a.next("start"), b.next("start")]);
  assert.equal(sa.rival.name, "Owl_Kite_Fern"); assert.equal(sb.rival.name, w.join("_")); assert.equal(sa.mode, "code");
  b.send({ k: "s", w: 70, n: 5, m: 140, note: "hello" });
  assert.deepEqual(await a.next("msg"), { k: "s", w: 70, n: 5, m: 140 });
  a.addFriend(); await b.next("fask"); b.addFriend();
  await Promise.all([a.next("friend"), b.next("friend")]);
  assert.equal((await a.next("real")).name, "Bo");
  assert.equal((await b.next("real")).name, "Ana");
  assert.equal(a.label(b.id, "Owl_Kite_Fern"), "Bo");
  b.leave();
  const left = await a.next("left");
  assert.equal(left.live, true); assert.equal(left.stats.s.n, 5, "the rival's last stats come with the event");
  a.lists();
  const l = await a.next("lists");
  assert.deepEqual(l.friends, [{ id: b.id, name: "Owl_Kite_Fern", real: "Bo", online: true }]);
  assert.equal(a.recent()[0].real, "Bo");
  // the same device and profile keeps its identity; another profile gets a new one
  const a2 = kit("p1", "Ana", a.store), a3 = kit("p2", "Ana", a.store);
  assert.equal(a2.id, a.id); assert.notEqual(a3.id, a.id);
  // b removes the friendship: a's next list forgets b's real name
  b.unfriend(a.id);
  await new Promise((r) => setTimeout(r, 100));
  a.lists();
  assert.deepEqual((await a.next("lists")).friends, []);
  assert.equal(a.label(b.id, "Owl_Kite_Fern"), "Owl_Kite_Fern");
  a.close(); b.close();
});

test("no server set, or a plain ws address from an https page, is reported", () => {
  const k = kit("p1", "x"); const evs = [];
  const k2 = VersusKit.create({ game: "coh", server: "", profile: "p", store: { getItem: () => null, setItem() {} }, on: (t, d) => evs.push([t, d.e]) });
  k2.open();
  assert.deepEqual(evs, [["err", "noserver"]]);
  assert.equal(VersusKit.url("versus.example.com"), "ws://versus.example.com/");
  assert.equal(VersusKit.url("https://versus.example.com"), "wss://versus.example.com/");
  assert.equal(VersusKit.url("ftp://x"), "");
  k.close();
});

test("a hostile server can't push markup, invisible characters or prototype keys through the module", async () => {
  const { WebSocketServer } = require("../server/node_modules/ws");
  const fake = new WebSocketServer({ port: 0 });
  await new Promise((ok) => fake.on("listening", ok));
  const id = "c".repeat(32), bad = "<img src=x onerror=alert(1)>";
  fake.on("connection", (ws) => {
    const say = (m) => ws.send(JSON.stringify(m));
    say({ t: "me", name: bad, words: [["Otter", bad], ["Fork"], ["Daisy"]] });
    say({ t: "start", you: 1, seed: "x", mode: bad, rival: { id, name: bad + "_A_B", card: {} } });
    say({ t: "m", d: { k: "__proto__", w: 1 } });
    say({ t: "m", d: { k: "s", w: 2 } });
    say({ t: "real", id, name: "<b>Eve</b>‮​" });
    say({ t: "err", e: "__proto__" });
    say({ t: "code", code: { toString: 1 } });
    say({ t: "left", live: true, ms: -5 });
    say({ t: "top", list: [{ name: bad, wins: "9", losses: -1 }], me: null });
  });
  const store = new Map(), ev = [];
  const st = { getItem: (x) => (store.has(x) ? store.get(x) : null), setItem: (x, v) => store.set(x, v) };
  const h = VersusKit.create({ game: "coh", server: "127.0.0.1:" + fake.address().port, profile: "p", store: st, on: (t, d) => ev.push([t, d]) });
  h.open();
  await new Promise((ok) => setTimeout(ok, 300));
  const get = (t) => ev.filter((e) => e[0] === t).map((e) => e[1]);
  assert.equal(get("me")[0].name, null, "a name without the three-word shape is not shown");
  assert.deepEqual(h.words, [["Otter"], ["Fork"], ["Daisy"]]);
  assert.equal(get("start")[0].rival.name, "?"); assert.equal(get("start")[0].mode, "code");
  assert.deepEqual(get("msg"), [{ k: "s", w: 2 }], "a message named __proto__ is dropped");
  assert.equal(Object.getPrototypeOf(h.last), Object.prototype);
  assert.equal(get("real")[0].name, "bEveb");
  assert.equal(get("err")[0].e, ""); assert.equal(get("code")[0].code, "");
  assert.equal(get("left")[0].ms, 0);
  assert.deepEqual(get("top")[0].list, [{ name: "?", wins: 0, losses: 0, played: 0 }]);
  h.close(); fake.close();
});

test("a new identity is a UUID; a clash gets another one by itself; an old 32-hex identity keeps working", async () => {
  const a = kit("p1", "Ana");
  assert.match(a.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  a.open(); await a.next("me");
  // a second device happens to make the same UUID: the server says idtaken and the module retries with a new one
  const realUUID = globalThis.crypto.randomUUID;
  let n = 0;
  globalThis.crypto.randomUUID = () => (n++ === 0 ? a.id : realUUID.call(globalThis.crypto));
  const b = kit("p1", "Bo");
  globalThis.crypto.randomUUID = realUUID;
  assert.equal(b.id, a.id);
  b.open();
  await b.next("me");
  assert.notEqual(b.id, a.id); assert.equal(JSON.parse([...b.store.values()][0]).id, b.id, "the new UUID is the one kept");
  // an identity saved before UUIDs
  const store = new Map([["versuskit:coh:old:ws://" + addr + "/", JSON.stringify({ id: "d".repeat(32), secret: "e".repeat(64) })]]);
  const o = kit("old", "Old", store);
  assert.equal(o.id, "d".repeat(32));
  o.open(); await o.next("me");
  assert.equal(o.id, "d".repeat(32));
  [a, b, o].forEach((k) => k.close());
});

test("moving a player: the code on the old device, the identity and friends' real names on the new one", async () => {
  const a = kit("p1", "Ana"), b = kit("p1", "Bo");
  a.open(); b.open(); await a.next("me"); await b.next("me");
  a.setName(["Panda", "Lantern", "Maple"]); b.setName(["Koala", "Lantern", "Maple"]);
  await a.next("me"); await b.next("me");
  a.host({}); b.join((await a.next("code")).code, {});
  await Promise.all([a.next("start"), b.next("start")]);
  a.addFriend(); await b.next("fask"); b.addFriend();
  await a.next("real");
  a.leave();
  a.moveCode();
  const { code } = await a.next("xcode");
  assert.equal(code.length, 8);
  // the new device has its own (unnamed) player first; a wrong code leaves it as it was
  const n = kit("p9", "Ana on the tablet");
  n.open(); await n.next("me");
  const mine = n.id;
  n.take("ZZZZZZZZ");
  assert.equal((await n.next("err")).e, "nocode");
  await n.next("me");
  assert.equal(n.id, mine);
  const aid = a.id;
  n.take(code);
  assert.deepEqual(await n.next("moved"), { here: true });
  assert.equal((await n.next("me")).name, "Panda_Lantern_Maple");
  assert.equal(n.id, aid);
  assert.equal(n.label(b.id, "Koala_Lantern_Maple"), "Bo", "the friend's real name came along");
  assert.deepEqual(await a.next("moved"), { here: false });
  assert.notEqual(a.id, n.id, "the old device forgot the identity");
  n.lists();
  assert.deepEqual((await n.next("lists")).friends.map((f) => f.real), ["Bo"]);
  // the new device keeps it after a restart
  const n2 = kit("p9", "x", n.store);
  n.close(); n2.open();
  assert.equal((await n2.next("me")).name, "Panda_Lantern_Maple");
  [a, b, n2].forEach((k) => k.close());
});
