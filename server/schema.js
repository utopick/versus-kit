// Message schemas. Each game declares, in games/<id>.js, what a player may send: a card shown to the rival at
// the start, a key for random matching, and the match messages. Nothing else gets through the relay.
//
// A field is one of:
//   "bool"                      true or false
//   { num: [lo, hi] }           a number in range, rounded to 2 decimals
//   { int: [lo, hi] }           a whole number in range
//   { enum: [a, b, ...] }       one of these strings or numbers
//   { re: "^...$", max: n }     a string of at most n (<= 16) characters matching the pattern; the pattern must
//                               only admit codes (such as "en>ko"), never words a player could choose
//   { list: n, of: field }      an array of at most n (<= 64) fields
"use strict";

/** The cleaned value, or undefined when it doesn't fit. */
function val(spec, v) {
  if (spec === "bool") return typeof v === "boolean" ? v : undefined;
  if (spec.num) return typeof v === "number" && v >= spec.num[0] && v <= spec.num[1] ? Math.round(v * 100) / 100 : undefined;
  if (spec.int) return Number.isInteger(v) && v >= spec.int[0] && v <= spec.int[1] ? v : undefined;
  if (spec.enum) return spec.enum.includes(v) ? v : undefined;
  if (spec.re) return typeof v === "string" && v.length <= spec.max && spec.rx.test(v) ? v : undefined;
  if (spec.list) {
    if (!Array.isArray(v) || v.length > spec.list) return undefined;
    const out = v.map((x) => val(spec.of, x));
    return out.includes(undefined) ? undefined : out;
  }
}
/** Only the declared fields of obj; null when obj isn't an object or a declared field holds something else. */
function fields(specs, obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const out = {};
  for (const k of Object.keys(specs)) {
    if (obj[k] === undefined) continue;
    const x = val(specs[k], obj[k]);
    if (x === undefined) return null;
    out[k] = x;
  }
  return out;
}
/** A match message { k, ...fields } cleaned against the game's schema, or null (dropped). */
function cleanMsg(game, d) {
  if (!d || typeof d !== "object" || typeof d.k !== "string" || !Object.hasOwn(game.msgs, d.k)) return null;
  const f = fields(game.msgs[d.k], d);
  return f && { k: d.k, ...f };
}

/** Checks a game file when the server starts, so a bad schema stops the server instead of letting text through. */
function checkSpec(s, where) {
  const bad = (why) => { throw new Error(`${where}: ${why}`); };
  if (s === "bool") return;
  if (!s || typeof s !== "object") bad("unknown field type");
  if (s.num || s.int) { const r = s.num || s.int; if (!Array.isArray(r) || r.length !== 2 || !r.every(Number.isFinite)) bad("range"); return; }
  if (s.enum) { if (!Array.isArray(s.enum) || !s.enum.every((x) => Number.isFinite(x) || (typeof x === "string" && x.length <= 16))) bad("enum"); return; }
  if (s.re) {
    if (typeof s.re !== "string" || !s.re.startsWith("^") || !s.re.endsWith("$") || !(s.max >= 1 && s.max <= 16)) bad("pattern must be anchored, max 16");
    s.rx = new RegExp(s.re);
    return;
  }
  if (s.list) { if (!(s.list >= 1 && s.list <= 64)) bad("list length"); return checkSpec(s.of, where + "[]"); }
  bad("unknown field type");
}
function checkGame(g) {
  if (!g || !/^[a-z0-9-]{1,24}$/.test(g.id)) throw new Error("game id");
  for (const [k, s] of Object.entries(g.card || {})) checkSpec(s, `${g.id}.card.${k}`);
  if (g.key) checkSpec(g.key, `${g.id}.key`);
  for (const [t, f] of Object.entries(g.msgs || {})) {
    if (!/^[a-z0-9]{1,8}$/.test(t)) throw new Error(`${g.id}: message name ${t}`);
    for (const [k, s] of Object.entries(f)) { if (k === "k") throw new Error(`${g.id}.${t}: k is reserved`); checkSpec(s, `${g.id}.${t}.${k}`); }
  }
  g.card = g.card || {}; g.msgs = g.msgs || {};
  return g;
}

module.exports = { val, fields, cleanMsg, checkGame };
