# Safety: what players can and cannot send each other

These games are played by children and by other people who could be hurt by a stranger reaching them, so versus-kit lets players compete without being able to communicate. This page says how, and where the limits are.

## What reaches the other player

In a match, the other player receives only these things:

- **A public name** of three words, one from each list in `server/words.js`, such as `Otter_Kettle_Daisy`. The server accepts a name only if each word is in its list, and the browser module shows a name only if it has that three-word shape.
- **The card** the game declares, such as Call of Hangul's language pair, castle and difficulty. Each field is a number, a true or false, a value from a fixed set, or a short code that matches a pattern written by the game's developer.
- **The match messages** the game declares, built from the same kinds of fields. The server checks every message against the game's schema (`server/games/<id>.js`), removes fields that aren't declared, rounds numbers to two decimals, and drops a message whose type is unknown or whose declared field holds anything else. A modified client can't add a `text` field, can't send a string where a number belongs, and can't invent a message type.
- **Events** with no content at all: the rival wants a rematch, wants to add you as a friend, has left, or invites you to play (that one carries only their id and public name).

Nothing else passes: no chat, no emotes, no pictures or avatars, no player-chosen names, and no free text in any field. A player's local profile name and picture stay on their device.

## The one exception: friends' real names

When two players have met through a code match (so they already know each other well enough to share a code outside the game) and both press **Add friend**, each device sends its player's local name to the other once. The server forwards it right then, only between those two and only while they are still friends, and never writes it down. It keeps letters, accent marks, digits, spaces and `. ' -` only (so no markup, no control, text-direction or invisible characters, and at most two accent marks in a row), cut to 24 characters, and the browser module applies the same rule to what it receives. Each device keeps the friend's real name locally and forgets it when the friendship ends. Random matches never show it, even between friends.

## Things the server enforces

- **No direct connection.** Every match goes through the server, so neither player learns the other's IP address. There is no WebRTC, STUN or TURN.
- **Blocks.** Blocking is silent and immediate. Two players where either has blocked the other are never paired by code, at random or as friends, and a block ends their friendship. A blocked player's attempt to join a code looks exactly like a wrong code, so the block is not revealed.
- **Friendships** need both players to press Add friend during a code match. Removing a friend works from either side.
- **Identities** are a hidden UUID and a secret made on the device. The server keeps only a hash of the secret, so its database can't be used to take over a name, and compares it in constant time. Moving a player to another device needs a one-time code that only a device already connected as that player can make; it gives the new device a new secret and the old one stops working. It stores no IP address and no real name, its rate limits live in memory only, and its log holds events and counts, never a secret, an address or a real name.
- **No repeated signals.** A rematch request, an Add friend request and an invitation are content-free, but pressed over and over they could still tap out a code, so the rival gets each request once per round and at most three invitations a minute from the same friend.
- **Origins.** Only the game pages listed in `ALLOWED_ORIGINS` (and pages on localhost) can open a socket. This keeps other web pages out, but a script outside a browser can send any `Origin` it likes, so the server treats every socket the same way: everything it says is checked against the same rules whatever its origin. There are no cookies, so a foreign page could not borrow a player's identity anyway.
- **The scoreboard** is protected against farming as far as a server can without knowing who people are. A result counts only when both sides agree (or under the disconnect rule), only for a round of at least 20 seconds, never against the same identity, at most 5 times a day between the same two players and for at most 50 wins a day per player. The limits are settings in [SERVER.md](SERVER.md).

## The word lists

The lists hold only plain, kid-safe nouns: animals, everyday things, and plants, weather and places in nature. They have no adjectives and no colours (so no colour can be paired with a word to make a slur), no numbers, no body parts and no food, and they leave out every word that is used as an insult or as slang (such as pig, rat, snake, cow, monkey, beaver, nuts, balls, rod, pole, bush, weed, pansy or peach). Since every name is just three such nouns in a fixed order, no pick can make a sentence or say anything. When you add a word, ask whether it could be an insult, slang, a slur, or rude next to any other word in the lists. Never remove a word, because names already taken use it; if one has to go, leave it in the list and change the server to refuse it in new names.

## Limits that remain

No system like this can make communication impossible, only very hard and very slow. These channels remain:

- **Timing.** A player decides when to defeat a monster, so the moments when pressure rises on the other side could carry a slow code, like Morse. The server limits each socket to 30 messages a second, and the games don't show raw timing to the other player, but a patient pair of people who agreed on a code beforehand could still use it. They would already be in contact outside the game.
- **Numbers.** Every numeric field carries a few bits. Two modified clients could use them to talk to each other, but an ordinary player's game never turns numbers into letters, so a stranger can't use them to reach an ordinary player. Games should still keep fields few and ranges tight, and should not draw positions the other side chooses freely (Call of Hangul stopped sending the positions of its monsters for that reason: someone could arrange them into letters).
- **The name and the card.** Picking a public name, a castle or a language pair is a choice the other player sees. With three fixed lists and a few enums there is very little to say, and nothing that a word list could make offensive.
- **Codes and invitations.** A code match or a friend invitation means the two players already know each other outside the game; versus-kit doesn't try to judge that relationship. The real-name exchange is limited to this case.
- **A different server.** The guarantees hold for a server that runs this code. A game pointed at someone else's server could receive anything that fits the browser module's checks, for example a public name in the right shape built from other words. Games should only ever default to a server their developer runs.
- **Who is behind a name.** The kit doesn't know anyone's age or identity, and it can't stop someone from creating many names (it only limits new identities per address per hour). Blocking is per identity.
- **What a block reveals.** A block is never announced, and a blocked player's join looks like a wrong code. A friendship does end with a block, though, so the blocked friend sees the friendship gone from their list, which looks the same as being removed as a friend.
- **Guessing a code.** Codes have four characters from 31, so with many codes open a stranger who tries codes could, rarely, land in someone's code match. Tries are limited to 12 a minute per address, a stranger can't become a friend unless both press Add friend, and the real-name exchange needs that friendship.
- **Transfer codes.** A transfer code hands over a whole identity, so it is longer than a match code (8 characters from 31), works once, lives at most 10 minutes and only while the old device shows it, and each address may try 10 an hour. [PROTOCOL.md](PROTOCOL.md) works out why guessing one is impractical. Someone who sees the code on the owner's screen could still take the identity first, just as with a password, so the game should say to show it to nobody else. Friends' real names travel with a transfer in the server's memory only and are never written down.
- **Scores from one person with two identities.** Two players on the same address count normally, because siblings, classmates and families share one. That means one person with two identities can win against their own second identity, but only 5 counted results a day between the same two, and 50 counted wins a day in all. Someone with many identities can still win a little each way, and a loser who leaves after the winner has reported avoids the loss. The daily limits keep this small; a server can't tell who is really playing.
