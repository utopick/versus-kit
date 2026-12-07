// The database: SQLite through Node's own node:sqlite, one file. Every table carries the game id, so one server
// holds many games. Plain SQL only, so it can move to Cloudflare D1 later. No IP address is ever written here,
// and no real name: players are a random id, the hash of their secret and their three-word public name.
"use strict";
const { DatabaseSync } = require("node:sqlite");

// One entry per schema version. Never edit an entry that has shipped: add a new one.
const MIGRATIONS = [
  `CREATE TABLE players (game TEXT NOT NULL, id TEXT NOT NULL, hash TEXT NOT NULL, name TEXT UNIQUE, made INTEGER NOT NULL, PRIMARY KEY (game, id));
   CREATE TABLE friends (game TEXT NOT NULL, a TEXT NOT NULL, b TEXT NOT NULL, made INTEGER NOT NULL, PRIMARY KEY (game, a, b));
   CREATE TABLE blocks (game TEXT NOT NULL, who TEXT NOT NULL, whom TEXT NOT NULL, made INTEGER NOT NULL, PRIMARY KEY (game, who, whom));
   CREATE TABLE results (game TEXT NOT NULL, winner TEXT NOT NULL, loser TEXT NOT NULL, how TEXT NOT NULL, at INTEGER NOT NULL);
   CREATE TABLE scores (game TEXT NOT NULL, id TEXT NOT NULL, wins INTEGER NOT NULL DEFAULT 0, losses INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (game, id));
   CREATE INDEX scores_rank ON scores (game, wins DESC, losses);`,
  // 2: the daily limits on counted results look up a player's recent wins
  `CREATE INDEX results_winner ON results (game, winner, at);`,
];

function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA temp_store = MEMORY"); // the container's disk is read-only outside /data
  const v = db.prepare("PRAGMA user_version").get().user_version;
  if (v > MIGRATIONS.length) throw new Error(`${file} is from a newer server (schema ${v})`);
  for (let i = v; i < MIGRATIONS.length; i++) {
    db.exec("BEGIN");
    // reposhield-ignore-next-line inj-cmd-js -- i is the loop counter: PRAGMA takes no bound parameters
    try { db.exec(MIGRATIONS[i]); db.exec(`PRAGMA user_version = ${i + 1}`); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
  }
  const q = (sql) => db.prepare(sql);
  const pair = (x, y) => (x < y ? [x, y] : [y, x]);
  const s = {
    player: q("SELECT hash, name FROM players WHERE game = ? AND id = ?"),
    add: q("INSERT INTO players (game, id, hash, made) VALUES (?, ?, ?, ?)"),
    name: q("UPDATE players SET name = ? WHERE game = ? AND id = ?"),
    hash: q("UPDATE players SET hash = ? WHERE game = ? AND id = ?"),
    friend: q("SELECT 1 FROM friends WHERE game = ? AND a = ? AND b = ?"),
    befriend: q("INSERT OR IGNORE INTO friends (game, a, b, made) VALUES (?, ?, ?, ?)"),
    unfriend: q("DELETE FROM friends WHERE game = ? AND a = ? AND b = ?"),
    friends: q(`SELECT p.id, p.name FROM friends f JOIN players p ON p.game = f.game AND p.id = CASE WHEN f.a = ?1 THEN f.b ELSE f.a END
                WHERE f.game = ?2 AND (f.a = ?1 OR f.b = ?1) ORDER BY p.name`),
    blocked: q("SELECT 1 FROM blocks WHERE game = ?1 AND ((who = ?2 AND whom = ?3) OR (who = ?3 AND whom = ?2))"),
    block: q("INSERT OR IGNORE INTO blocks (game, who, whom, made) VALUES (?, ?, ?, ?)"),
    unblock: q("DELETE FROM blocks WHERE game = ? AND who = ? AND whom = ?"),
    blocks: q("SELECT p.id, p.name FROM blocks b JOIN players p ON p.game = b.game AND p.id = b.whom WHERE b.game = ? AND b.who = ? ORDER BY p.name"),
    result: q("INSERT INTO results (game, winner, loser, how, at) VALUES (?, ?, ?, ?, ?)"),
    win: q("INSERT INTO scores (game, id, wins) VALUES (?, ?, 1) ON CONFLICT (game, id) DO UPDATE SET wins = wins + 1"),
    loss: q("INSERT INTO scores (game, id, losses) VALUES (?, ?, 1) ON CONFLICT (game, id) DO UPDATE SET losses = losses + 1"),
    top: q(`SELECT p.name, s.wins, s.losses FROM scores s JOIN players p ON p.game = s.game AND p.id = s.id
            WHERE s.game = ? ORDER BY s.wins DESC, s.losses, p.name LIMIT ?`),
    mine: q("SELECT wins, losses FROM scores WHERE game = ? AND id = ?"),
    pairCount: q("SELECT COUNT(*) AS n FROM results WHERE game = ?1 AND at > ?4 AND ((winner = ?2 AND loser = ?3) OR (winner = ?3 AND loser = ?2))"),
    winCount: q("SELECT COUNT(*) AS n FROM results WHERE game = ? AND winner = ? AND at > ?"),
    blockCount: q("SELECT COUNT(*) AS n FROM blocks WHERE game = ? AND who = ?"),
    purge: q("DELETE FROM players WHERE name IS NULL AND made < ?"),
    above: q("SELECT COUNT(*) AS n FROM scores WHERE game = ?1 AND (wins > ?2 OR (wins = ?2 AND losses < ?3))"),
  };
  const tx = (fn) => { db.exec("BEGIN"); try { fn(); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; } };
  return {
    player: (g, id) => s.player.get(g, id),
    addPlayer: (g, id, hash) => s.add.run(g, id, hash, Date.now()),
    /** a new secret for this identity (moving to another device); the old one stops working */
    setHash: (g, id, hash) => s.hash.run(hash, g, id),
    /** false when another player has that name */
    setName(g, id, name) {
      try { s.name.run(name, g, id); return true; } catch (e) { if (/UNIQUE/.test(e.message)) return false; throw e; }
    },
    isFriend: (g, x, y) => !!s.friend.get(g, ...pair(x, y)),
    befriend: (g, x, y) => s.befriend.run(g, ...pair(x, y), Date.now()),
    unfriend: (g, x, y) => s.unfriend.run(g, ...pair(x, y)),
    friends: (g, id) => s.friends.all(id, g),
    blocked: (g, x, y) => !!s.blocked.get(g, x, y),
    block: (g, who, whom) => tx(() => { s.block.run(g, who, whom, Date.now()); s.unfriend.run(g, ...pair(who, whom)); }),
    unblock: (g, who, whom) => s.unblock.run(g, who, whom),
    blocks: (g, id) => s.blocks.all(g, id),
    result: (g, winner, loser, how) => tx(() => { s.result.run(g, winner, loser, how, Date.now()); s.win.run(g, winner); s.loss.run(g, loser); }),
    top: (g, n) => s.top.all(g, n).map((r) => ({ name: r.name, wins: r.wins, losses: r.losses, played: r.wins + r.losses })),
    /** results between x and y (either way round) since `since` */
    pairCount: (g, x, y, since) => s.pairCount.get(g, x, y, since).n,
    winCount: (g, id, since) => s.winCount.get(g, id, since).n,
    blockCount: (g, id) => s.blockCount.get(g, id).n,
    /** Forgets identities that never picked a name (they can't have friends, blocks or scores); one that comes back
     * is registered again on the spot. */
    purge: (before) => s.purge.run(before).changes,
    rank(g, id) {
      const m = s.mine.get(g, id);
      return m ? { rank: s.above.get(g, m.wins, m.losses).n + 1, wins: m.wins, losses: m.losses, played: m.wins + m.losses } : null;
    },
    close: () => db.close(),
  };
}
module.exports = { openDb, MIGRATIONS };
