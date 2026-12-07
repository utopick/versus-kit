/* versus-kit.js: the browser side of versus-kit. MIT licence, utopick. One plain file, no build, no dependencies.
   A game gets a copy from versus-kit/tools/sync.sh: change it in versus-kit, never in the game.

   const vk = VersusKit.create({
     game: "coh",                        // the game's id on the server (server/games/<id>.js)
     server: "wss://versus.example.com", // the "Matchmaking server" setting; "" means none
     profile: "p1",                      // the local player: each one gets their own online identity
     realName: () => "Ana",              // sent once to a new friend, never to anyone else
     on: (type, data) => {},             // every event, listed in docs/PROTOCOL.md
   });
   vk.open();                            // connects; "me" arrives with the public name (null: pick one first)

   The identity (a UUID that never changes and is never shown, and a secret) lives in localStorage on this device
   only, with the real names of friends and the recent opponents. The server knows the id, a hash of the secret and
   the public name. moveCode() and take(code) move the identity to another device. */
(function (root) {
  "use strict";
  // identities made before UUIDs have 32 hex characters, and keep working
  const ID = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/, SECRET = /^[0-9a-f]{64}$/, NAME = /^[A-Z][a-z]{1,11}(_[A-Z][a-z]{1,11}){2}$/;

  /** "versus.example.com", "https://x" or "ws://x:8787" become a WebSocket address; anything else becomes "". */
  function url(s) {
    s = String(s || "").trim();
    if (!s) return "";
    if (/^https?:\/\//i.test(s)) s = s.replace(/^http/i, "ws");
    else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && !/^wss?:\/\//i.test(s)) return "";
    else if (!/^wss?:\/\//i.test(s)) s = (root.location && root.location.protocol === "https:" ? "wss://" : "ws://") + s;
    try { const u = new URL(s); return u.protocol === "ws:" || u.protocol === "wss:" ? u.href : ""; } catch (e) { return ""; }
  }
  const hex = (n) => Array.from(root.crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
  // randomUUID needs a secure context (https or localhost); a page on a plain http LAN address gets the same v4 shape
  const uuid = () => (root.crypto.randomUUID ? root.crypto.randomUUID()
    : hex(16).replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/, (_, a, b, c, d, e) => `${a}-${b}-4${c}-${"89ab"[root.crypto.getRandomValues(new Uint8Array(1))[0] & 3]}${d}-${e}`));
  const fresh = () => ({ id: uuid(), secret: hex(32), real: {}, recent: [], fresh: true });
  /** A real name from a friend: letters, marks, digits, spaces and . ' - only (no markup, control, direction or invisible
     characters), 2 marks in a row at most, 24 characters at most. The server applies the same rule. */
  const clean = (s) => Array.from(typeof s === "string" ? s.normalize("NFC").replace(/[^\p{L}\p{M}\p{N}\p{Zs}.'\u2019-]/gu, "")
    .replace(/(\p{M}{2})\p{M}+/gu, "$1").replace(/\s+/g, " ").trim() : "").slice(0, 24).join("").trim();
  /** A public name as the server sent it, only if it has the three-word shape. */
  const pub = (n) => (typeof n === "string" && NAME.test(n) ? n : "");

  function create(o) {
    const store = o.store || root.localStorage, addr = url(o.server);
    const key = `versuskit:${o.game}:${o.profile}:${addr}`;
    let me = null;
    try { me = JSON.parse(store.getItem(key)); } catch (e) { /* a fresh identity below */ }
    if (!me || !ID.test(me.id) || !SECRET.test(me.secret)) me = fresh();
    me.real = me.real && typeof me.real === "object" ? me.real : {};
    me.recent = (Array.isArray(me.recent) ? me.recent : []).filter((r) => r && ID.test(r.id) && pub(r.name)).slice(0, 20);
    // fresh: not registered yet, so hello says "new" and a clash with someone's id gets another UUID ("idtaken")
    const save = () => { try { store.setItem(key, JSON.stringify({ ...me, fresh: undefined })); } catch (e) { /* private mode: works until the page closes */ } };

    const k = { server: addr, id: me.id, name: null, words: null, rival: null, mode: "", last: {}, ready: false, ws: null };
    const emit = (t, d) => { try { o.on(t, d || {}); } catch (e) { console.error(e); } };
    const say = (m) => { if (k.ws && k.ws.readyState === 1) k.ws.send(JSON.stringify(m)); };
    const real = (id) => (Object.hasOwn(me.real, id) ? clean(me.real[id]) : "");

    let taking = "", retries = 0;
    const hello = () => say({ t: "hello", v: 1, game: o.game, id: me.id, secret: me.secret, new: me.fresh === true });
    /** This identity is gone from here (moved to another device): the next open() starts a new one. */
    const forget = () => { me = fresh(); k.id = me.id; k.name = null; save(); };
    k.open = (code) => {
      k.close();
      taking = typeof code === "string" ? code : ""; retries = 0;
      if (!addr) return emit("err", { e: "noserver" });
      if (root.location && root.location.protocol === "https:" && addr.startsWith("ws:")) return emit("err", { e: "insecure" });
      let ws;
      try { ws = new WebSocket(addr); } catch (e) { return emit("err", { e: "address" }); }
      k.ws = ws;
      ws.onopen = () => (taking ? say({ t: "xtake", v: 1, game: o.game, code: taking }) : hello());
      ws.onmessage = (ev) => { if (k.ws !== ws) return; let m; try { m = JSON.parse(ev.data); } catch (e) { return; } if (m && typeof m === "object") got(m); };
      ws.onclose = () => { if (k.ws !== ws) return; const was = k.ready; k.ws = null; k.ready = false; emit("close", { was }); };
    };
    k.close = () => { const ws = k.ws; k.ws = null; k.ready = false; k.rival = null; if (ws) try { ws.close(); } catch (e) { /* already closed */ } };

    function got(m) {
      switch (m.t) {
        case "xid": { // the identity from the old device, with a new secret
          if (!taking || !ID.test(m.id) || !SECRET.test(m.secret)) return;
          const real = {}, r = m.real && typeof m.real === "object" ? m.real : {};
          for (const id of Object.keys(r).slice(0, 200)) if (ID.test(id) && clean(r[id])) real[id] = clean(r[id]);
          me = { id: m.id, secret: m.secret, real, recent: [] }; k.id = me.id; taking = "";
          save();
          return emit("moved", { here: true });
        }
        case "moved": forget(); return emit("moved", { here: false }); // the server closes this socket next
        case "me":
          k.ready = true; me.fresh = false; k.name = pub(m.name) || null;
          if (Array.isArray(m.words) && m.words.length === 3) k.words = m.words.map((l) => (Array.isArray(l) ? l.filter((w) => /^[A-Z][a-z]{1,11}$/.test(w)) : []));
          save();
          return emit("me", { name: k.name });
        case "start": {
          const r = m.rival && typeof m.rival === "object" ? m.rival : {}, id = ID.test(r.id) ? r.id : "";
          k.mode = ["code", "random", "friend"].includes(m.mode) ? m.mode : "code"; k.last = {};
          // random matches show the public name only, even between friends
          k.rival = { id, name: pub(r.name) || "?", real: k.mode === "random" ? "" : real(id), card: r.card && typeof r.card === "object" ? r.card : {} };
          if (id) { me.recent = [{ id, name: k.rival.name, t: Date.now() }, ...me.recent.filter((x) => x.id !== id)].slice(0, 20); save(); }
          return emit("start", { you: m.you === 1 ? 1 : 0, seed: m.seed | 0, mode: k.mode, rival: k.rival });
        }
        case "m":
          if (!m.d || typeof m.d !== "object" || !/^[a-z0-9]{1,8}$/.test(m.d.k)) return; // the server's rule for message names
          k.last[m.d.k] = m.d;
          return emit("msg", m.d);
        case "left": return emit("left", { live: !!m.live, ms: Number.isFinite(m.ms) && m.ms > 0 ? m.ms : 0, stats: k.last });
        case "friended":
          if (!ID.test(m.id)) return;
          say({ t: "real", name: clean(o.realName ? o.realName() : "") });
          return emit("friend", { id: m.id, name: pub(m.name) });
        case "real": {
          const n = clean(m.name);
          if (!ID.test(m.id) || !n) return;
          me.real[m.id] = n; save();
          if (k.rival && k.rival.id === m.id) k.rival.real = n;
          return emit("real", { id: m.id, name: n });
        }
        case "lists": {
          const list = (a) => (Array.isArray(a) ? a : []).filter((f) => f && ID.test(f.id)).map((f) => ({ id: f.id, name: pub(f.name) || "?", real: real(f.id), online: !!f.online }));
          const friends = list(m.friends), blocks = list(m.blocks);
          for (const id of Object.keys(me.real)) if (!friends.some((f) => f.id === id)) delete me.real[id]; // a friendship that ended takes the real name with it
          save();
          return emit("lists", { friends, blocks });
        }
        case "invited": return ID.test(m.id) && emit("invited", { id: m.id, name: pub(m.name) || "?", real: real(m.id) });
        case "top": {
          const n = (x) => (Number.isInteger(x) && x >= 0 ? x : 0);
          const row = (r) => ({ name: pub(r && r.name) || "?", wins: n(r && r.wins), losses: n(r && r.losses), played: n(r && r.played) });
          return emit("top", { list: (Array.isArray(m.list) ? m.list : []).slice(0, 50).map(row), me: m.me && typeof m.me === "object" ? { ...row({ ...m.me, name: k.name }), rank: n(m.me.rank) } : null });
        }
        case "err": {
          const e = typeof m.e === "string" && /^[a-z]{1,12}$/.test(m.e) ? m.e : "";
          if (e === "idtaken" && me.fresh && retries++ < 3) { me = fresh(); k.id = me.id; return hello(); }
          if (e === "secret") forget(); // the identity was moved away while this device was closed
          emit("err", { e });
          if (taking && !k.ready) { taking = ""; hello(); } // a wrong transfer code: carry on as this device's own player
          return;
        }
        case "code": return emit("code", { code: typeof m.code === "string" ? m.code.replace(/[^A-Z0-9]/g, "").slice(0, 4) : "" });
        case "xcode": return emit("xcode", { code: typeof m.code === "string" ? m.code.replace(/[^A-Z0-9]/g, "").slice(0, 8) : "" });
        case "rec": return emit("rec", { ok: m.ok === true });
        case "wait": case "again": case "fask": return emit(m.t, {});
      }
    }

    /** Three random words, one from each list (for a first suggestion and the reroll button). */
    k.randomName = () => (k.words || []).map((l) => l[Math.floor(Math.random() * l.length)]);
    k.setName = (w) => say({ t: "name", w });
    k.host = (card) => say({ t: "host", card });
    k.join = (code, card) => say({ t: "join", code, card });
    k.random = (key, card) => say({ t: "queue", key, card });
    /** Wait for any friend, or only for the friend with this id (who gets an "invited" event if online). */
    k.friends = (card, id) => say({ t: "fwait", card, id });
    k.cancel = () => say({ t: "cancel" });
    /** "Move to another device": asks for a one-time transfer code (event "xcode"), valid while this connection waits. */
    k.moveCode = () => say({ t: "xfer", real: me.real });
    /** "I have a transfer code": reconnects as the player who showed it. Event "moved" {here: true}, then "me". */
    k.take = (code) => k.open(String(code || ""));
    k.send = (d) => say({ t: "m", d });
    k.result = (win) => say({ t: "result", win: win === true });
    k.again = () => say({ t: "again" });
    k.leave = () => { say({ t: "leave" }); k.rival = null; };
    k.addFriend = () => say({ t: "friend" });
    k.unfriend = (id) => { say({ t: "unfriend", id }); delete me.real[id]; save(); };
    k.block = (id) => { say({ t: "block", id }); delete me.real[id]; save(); };
    k.unblock = (id) => say({ t: "unblock", id });
    k.lists = () => say({ t: "lists" });
    k.scores = () => say({ t: "top" });
    /** The last opponents met on this device, newest first: [{ id, name, real, t }]. */
    k.recent = () => me.recent.map((r) => ({ ...r, real: real(r.id) }));
    /** What to show for a player: the real name of a friend when known, otherwise the public name. */
    k.label = (id, name) => real(id) || pub(name) || "?";
    return k;
  }
  root.VersusKit = { create, url };
})(typeof window !== "undefined" ? window : globalThis);
