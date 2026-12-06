// Call of Hangul. Card: the language pair (meaning > typed), the castle and the difficulty. Random matches pair
// players with the same language pair. Match messages are described in call-of-hangul/docs/MAINTAINING.md.
"use strict";
const pair = { re: "^(ko|ja|es|en)>(ko|ja|es|en)$", max: 5 };
module.exports = {
  id: "coh",
  card: { pair, th: { enum: ["ko", "ja", "es", "en"] }, diff: { enum: ["calm", "normal", "hard"] } },
  key: pair,
  msgs: {
    s: { w: { num: [0, 100] }, p: { num: [0, 100] }, n: { int: [0, 100000] }, c: { int: [0, 100000] }, m: { int: [0, 2000] } }, // state, 3 a second
    hit: { a: { num: [0, 60] } }, // a monster defeated: pressure for the rival
    over: {}, // our wall fell
    // only versions before versus-kit send these two (see "Old clients" in docs/PROTOCOL.md)
    bye: {},
    again: {},
  },
};
