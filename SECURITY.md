# Security

versus-kit is played by children and by people who could be hurt if a stranger reached them, so a way around its rules matters as much as a classic security bug. That includes any way for one player to send another player text, a picture or a message of their choosing, to learn another player's real name or address, to act as another player, or to crash or fill up the server.

## Reporting a problem

Please report it privately, through GitHub's private vulnerability reporting: open the repository's **Security** tab and press **Report a vulnerability**. Only the maintainer sees the report there, and we can talk it through and agree on a fix before anything is public. Please don't open a public issue or pull request for it, and don't test it against a server other people play on; run your own copy instead (`cd server && npm ci && npm start`).

It helps to say what you did, what happened and what you expected, with the messages you sent if you have them. You will get an answer as soon as the maintainer can, usually within a week, and credit in the fix if you want it.

## What is covered

The server in `server/`, the browser module in `client/versus-kit.js`, and the way games use them. [docs/SAFETY.md](docs/SAFETY.md) describes what players can and cannot send each other and the limits that are known and accepted, and [docs/SERVER.md](docs/SERVER.md) describes the server's limits and how to run it safely.
