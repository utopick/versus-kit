# The versus-kit protocol

A game talks to the server over one WebSocket, with small JSON text messages. Every message has a `t` that says what it is. The browser module `client/versus-kit.js` speaks this protocol for the game, so a game only needs this page to understand the events it receives, or to port the server somewhere else.

The protocol is kept small on purpose so it can move to Cloudflare Workers later: one Durable Object per game could hold the queues, the codes and the matches, and D1 could hold the same tables, since the database uses plain SQL only.

## Who is who

Each player has a hidden id and a secret (64 hex characters), made in the browser the first time and kept in `localStorage` under `versuskit:<game>:<profile>:<server>`. The id is a UUID from `crypto.randomUUID()`. It never changes, a rename doesn't touch it, and the game never shows it; the public name is just a label on it. Identities made before UUIDs have an id of 32 hex characters, and those keep working as they are. Each local player of a game gets their own identity, so two children sharing a tablet have separate names, friends and blocks. The server stores the id, the SHA-256 hash of the secret and the public name, and nothing else about the player, and it compares secrets in constant time. Players belong to one game: the same person in two games has two ids.

Registering does two checks and no more: the id must not belong to someone already, and later the three-word name must be free. A brand-new identity says so with `new: true` in its `hello`, and if its UUID is already on the server the answer is `idtaken`, so the browser module makes another UUID and says hello again by itself. This would almost never happen, since a UUID has 122 random bits.

A public name is three words, one from each list in `server/words.js` (an animal, a thing and something from nature), joined with `_`. Names are unique on a server across all its games.

## Connecting

The first message is always `hello`. The server answers `me`, or an error.

| From the game | Answer |
|---|---|
| `{t:"hello", v:1, game, id, secret, new?}` | `{t:"me", id, name, words}`. `name` is `null` until the player picks one; `words` are the three lists. An unknown id is registered on the spot. With `new: true`, an id that already exists gets `idtaken` instead of a secret check. |
| `{t:"xtake", v:1, game, code}` | instead of `hello`, on a new device: see Moving to another device below. |
| `{t:"name", w:[animal, thing, nature]}` | `{t:"me", id, name}`, or the error `taken` (someone has it), `name` (not three words from the lists) or `slow` (more than 10 tries in an hour). |
| `{t:"ping"}` | `{t:"pong"}` |

A rename (`name` again later) changes only the label; the id, friends, blocks and scores stay. If the same identity connects again elsewhere, the older socket gets the error `elsewhere` and is closed, and nothing more it sends is read. Until a player has a public name, `name` and `cancel` are all they can send; anything else gets the error `noname`. A socket that hasn't said `hello` within 10 seconds is closed. An identity that never picks a name is forgotten after a day, and registered again on the spot if it comes back.

## Finding a match

These need a name. While a player waits or plays they get `busy` for another try. Each carries the player's `card`, which the game's schema cleans (a card with a field that doesn't fit is dropped whole).

| From the game | Answer |
|---|---|
| `{t:"host", card}` | `{t:"code", code}`: four characters from `ABCDEFGHJKMNPQRSTUVWXYZ23456789`, valid once, for 10 minutes, then `expired`. |
| `{t:"join", code, card}` | both players get `start`, or `nocode`. A wrong code, a used code, another game's code and a player who blocked you (or whom you blocked) all look the same. 12 tries a minute per address, then `slow`. |
| `{t:"queue", key, card}` | `{t:"wait", mode:"random"}`, then `start` when someone with the same game and key comes along. The key must fit the game's `key` field, otherwise `key`. |
| `{t:"fwait", card, id?}` | `{t:"wait", mode:"friend"}`, then `start` with the first friend who is also waiting. With an `id`, only that friend, who gets `{t:"invited", id, name}` if they are online (at most 3 a minute from the same friend); `nofriend` if you are not friends. |
| `{t:"cancel"}` | stops waiting (no answer) |

`start` is `{t:"start", you: 0 or 1, seed, mode: "code" | "random" | "friend", rival: {id, name, card}}`. The rival's `name` is their public name; in code and friend matches the browser module adds `real` when it knows the friend's real name, and in random matches it never does.

## During a match

| From the game | What happens |
|---|---|
| `{t:"m", d:{k, ...}}` | `d` is checked against the game's schema and passed on as `{t:"m", d}`. Anything that doesn't fit is dropped without a word. |
| `{t:"result", win}` | When both have reported, the result counts if exactly one says `win: true` and the round ran at least 20 seconds (`MIN_ROUND_MS`), and both get `{t:"rec", ok}`. See the disconnect rule and the limits below. One result per round. |
| `{t:"again"}` | The rival gets `{t:"again"}` (once a round); when both have sent it, a new round starts with a new `start`. |
| `{t:"leave"}` | The rival gets `{t:"left", why, live, ms}`, also when a socket just closes (`why: "gone"`). `live` is true when neither had reported a result yet, and `ms` is how long the round had been running. |
| `{t:"friend"}` | Add friend, only in a code match. The rival gets `{t:"fask"}` (once); when both have sent it, the friendship is saved and both get `{t:"friended", id, name}`. |
| `{t:"real", name}` | Right after `friended`, each side may send its real name once: letters, accent marks, digits, spaces and `. ' -`, at most 24 characters (anything else is removed). The rival gets `{t:"real", id, name}` if they are still friends. The server does not store it. |

**The disconnect rule.** When a rival leaves a live round, the game keeps playing against its own AI. If the remaining player then reports a win, it counts (a win for them, a loss for the one who left) only if the round had been running at least 20 seconds when the rival left (`COUNT_AFTER_MS`). A loss against the AI doesn't count for anyone.

**What never counts.** Whatever the players report, a result is not saved when both sides are the same identity, when the same two players already have 5 counted results in the last 24 hours (`PAIR_PER_DAY`), or when the winner already has 50 counted wins in that time (`WINS_PER_DAY`). Both players then get `rec` with `ok: false`. Two players on the same address (siblings, classmates, a café) count like anyone else.

## Moving to another device

A player can take their identity to another device with a one-time transfer code, in the same way two players meet with a match code. Name, friends, blocks and scores live on the server under the id, so they move with it.

| From the game | Answer |
|---|---|
| `{t:"xfer", real}` on the old device | `{t:"xcode", code}`: eight characters from the same 31 as match codes. It works once, only while this socket keeps waiting, and for 10 minutes at most (then `expired`); `cancel`, another action or closing the page drops it. `real` is the device's map of friends' real names (id to name); the server keeps only entries for current friends, cleaned with the real-name rule, at most 200, in memory and only until the code is used or dropped. 5 codes an hour per identity and 10 per address, then `slow`. |
| `{t:"xtake", v:1, game, code}` on the new device, as its first message | `{t:"xid", id, secret, real}` and then `me`, as after a hello. The secret is new: the server replaces the stored hash, so the old secret stops working at once. The old socket gets `{t:"moved"}` and is closed. A wrong, used or expired code gets `nocode`, and an address gets 10 tries an hour (right or wrong), then `slow`. |

The browser module keeps the new identity and the friends' real names on the new device, and the old device forgets its copy, both when it is open and gets `moved` and when it comes back later and gets `secret`. Recent rivals are a per-device list and don't move.

**Why a code can't be guessed.** A transfer code is 8 characters from 31, so there are 31^8, about 8.5 × 10^11, codes. At most 500 codes of both kinds are open at once (`MAX_ROOMS`), and each address may try 10 an hour. Someone with 1,000 addresses trying nonstop, while 500 transfer codes were always open, would make 10,000 tries an hour, each with a chance of 500 in 8.5 × 10^11, so about one success in 20 years, and they could not choose whose identity they got. In practice only a few codes are ever open, each for minutes, and it works only once. Nobody can make a code for an identity without being connected as it, which needs its secret.

## Friends, blocks and scores

| From the game | Answer |
|---|---|
| `{t:"lists"}` | `{t:"lists", friends:[{id, name, online}], blocks:[{id, name}]}` |
| `{t:"unfriend", id}` | the friendship is removed for both |
| `{t:"block", id}` | saved (up to 500 per player), and a friendship between the two ends. The blocked player is not told. From then on the two are never paired by code, at random or as friends. |
| `{t:"unblock", id}` | the block is removed |
| `{t:"top"}` | `{t:"top", list:[{name, wins, losses, played}], me:{rank, wins, losses, played} or null}`, the top 20 of this game |

`GET /top?game=<id>` gives the top 50 as JSON for pages that only want to show the board, and `GET /health` gives `{ok, rooms, online}`.

## Errors

Errors are `{t:"err", e}`: `hello` (say hello first), `game` (unknown game), `update` (unknown protocol version), `id`, `idtaken` (a new id that someone already has), `secret` (that id belongs to someone else, or its player moved to another device), `slow`, `full`, `busy`, `noname`, `name`, `taken`, `nocode`, `expired`, `key`, `nofriend`, `elsewhere`. A message the server can't use is dropped without an answer. The browser module adds three of its own before connecting: `noserver`, `insecure` (a `ws://` address from an `https://` page) and `address`.

## Old clients

Call of Hangul from before versus-kit opens with `host` or `join` instead of `hello`. The server still pairs such clients with each other (never with new ones), sends the old `start` with an empty name and picture and no WebRTC servers, drops their WebRTC handshake, and checks their relayed `r` messages with the same Call of Hangul schema. Their matches don't count on the scoreboard. This costs a few lines and can go once those copies have updated, which the game's network-first service worker does on its next load.

## The browser module

`VersusKit.create({game, server, profile, realName, on, store?})` returns an object with:

- `open()`, `close()`, and the fields `id` (the hidden UUID, for lists and blocks, never to show), `name`, `words`, `ready`, `rival`, `mode` and `last` (the rival's latest match message of each kind).
- `setName(words)`, `randomName()`.
- `host(card)`, `join(code, card)`, `random(key, card)`, `friends(card, id?)`, `cancel()`.
- `moveCode()` (a transfer code for this player, event `xcode`) and `take(code)` (become the player who showed it; after a wrong code the device carries on as its own player).
- `send(d)`, `result(win)`, `again()`, `leave()`.
- `addFriend()`, `unfriend(id)`, `block(id)`, `unblock(id)`, `lists()`, `scores()`, `recent()` (the last 20 rivals met on this device) and `label(id, name)` (a friend's real name when known, otherwise the public name).

Events, passed to `on(type, data)`: `me {name}`, `err {e}`, `close {was}`, `code {code}`, `wait`, `start {you, seed, mode, rival:{id, name, real, card}}`, `msg {k, ...}`, `left {live, ms, stats}` (`stats` is `last`, for the game's AI), `again`, `rec {ok}`, `fask`, `friend {id, name}`, `real {id, name}`, `lists {friends:[{id, name, real, online}], blocks}`, `invited {id, name, real}`, `top {list, me}`, `xcode {code}`, `moved {here}` (`here: true` on the device that took a transfer code, `false` on the one it left, which now has a new, empty identity). The module sends the player's real name by itself after `friended`, stores friends' real names, and forgets one when that friendship is gone from `lists`. It doesn't trust the server either: a public name is shown only if it has the three-word shape, real names go through the same character rule as on the server, numbers and codes are checked, and a match message is passed on only if its `k` looks like a message name. A game should still escape every name it puts in its page, and check the numbers of match messages and cards against its own ranges.

## The database

SQLite, one file (`DB_FILE`, `/data/versus.db` in Docker). Every table carries the game id.

| Table | Columns |
|---|---|
| `players` | `game`, `id` (a UUID, or 32 hex characters for identities made before UUIDs; both fit the same column, so no migration was needed), `hash` (of the secret, replaced when the player moves to another device), `name` (unique on the server), `made` |
| `friends` | `game`, `a`, `b` (the two ids, smaller first), `made` |
| `blocks` | `game`, `who`, `whom`, `made` |
| `results` | `game`, `winner`, `loser`, `how` (`agree` or `left`), `at` (indexed by game, winner and time for the daily limits) |
| `scores` | `game`, `id`, `wins`, `losses` |

No IP address and no real name is ever written. The schema version is SQLite's `user_version`; `server/db.js` has one migration per version and applies the missing ones when the server starts, so an older file keeps loading. A file from a newer server is refused rather than damaged.

## Adding a game

Put a file in `server/games/<id>.js` and restart the server:

```js
module.exports = {
  id: "panic",
  card: { mode: { enum: ["classic", "story"] } },   // shown to the rival at the start
  key: { enum: ["en", "es"] },                       // random matches pair equal keys
  msgs: {                                            // the only match messages that pass
    st: { hp: { int: [0, 100] }, x: { num: [0, 1] } },
    hit: { a: { int: [1, 50] } },
    over: {},
  },
};
```

A field is `"bool"`, `{num: [lo, hi]}` (rounded to two decimals), `{int: [lo, hi]}`, `{enum: [...]}` (strings of 16 characters at most, or numbers), `{re: "^...$", max}` (an anchored pattern, 16 characters at most, for codes such as a language pair; never one that admits words) or `{list: n, of: field}` (64 items at most). The server checks the file when it starts and refuses to run with a field it doesn't understand. Read [SAFETY.md](SAFETY.md) before adding a field that the other player will see.
