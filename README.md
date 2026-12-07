# versus-kit

versus-kit is the online part of utopick's small browser games. It pairs two players, by a code, at random or among friends, and relays their match through a small server, so the two devices never talk to each other directly. It also keeps each player's public name, their friends, the players they blocked and a scoreboard per game, and a player can move all of it to another device with a one-time code. Call of Hangul uses it now, and Panic State is meant to be next.

It is built around one rule: players cannot communicate. There is no chat, no emotes, no pictures and no text of any kind from one player to another. A player is known by a name made of three words from fixed lists, such as `Otter_Kettle_Daisy`, and every game declares exactly which numbers and codes its match messages may hold, so the server drops anything else. [docs/SAFETY.md](docs/SAFETY.md) explains what can and cannot pass, and what still could.

## What is in here

- `client/versus-kit.js` is the browser module, one plain file with no build and no dependencies. A game keeps a copy in its own `vendor/` folder, made by `tools/sync.sh <game folder>`, so the games stay single-page and build-free. Change the module here, never in a game.
- `server/` is the server: Node with the `ws` package, and SQLite through Node's own `node:sqlite`. `server/games/` holds one schema file per game, and `server/words.js` the three word lists.
- `docs/PROTOCOL.md` describes the messages, the database and how to add a game; `docs/SERVER.md` describes how to run and update the server; `docs/SAFETY.md` covers what players can and cannot send each other.
- `tests/kit.test.js` runs the browser module against a real server in Node, and `server/test/` tests the server itself.
- `SECURITY.md` says how to report a security problem privately.

## Trying it

You need Node 22.13 or newer.

```sh
cd server && npm ci && npm start          # listens on port 8787, database in server/versus.db
npm test                                  # the server tests
cd .. && node --test --test-force-exit tests/   # the browser module against the server
```

Then serve a game that uses the kit from `localhost` (pages on localhost are always allowed), and enter `localhost:8787` as its matchmaking server. Call of Hangul's `tests/versus_e2e.py` does all of this by itself with two browsers.

## In a game

```js
const vk = VersusKit.create({ game: "coh", server: "wss://versus.example.com", profile: player.id,
  realName: () => player.name, on: (type, data) => { /* "me", "start", "msg", "left", ... */ } });
vk.open();
```

The game shows a name picker when `me` arrives without a name, offers `host`, `join`, `random` and `friends`, sends its match messages with `send`, reports `result(true or false)` at the end, and plays on against its own AI when `left` arrives in the middle of a match. [docs/PROTOCOL.md](docs/PROTOCOL.md) lists every call and event.

## Licence

MIT, see [LICENSE](LICENSE). By utopick.
