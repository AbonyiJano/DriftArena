# Drift Arena

Grid-based online multiplayer mind game. **2–6 players.** One action per round. Items change everything.

## Gameplay

Each round, every alive player simultaneously picks one action:

| Action   | Effect                                                        |
|----------|---------------------------------------------------------------|
| Move     | Step to an adjacent tile (free, unlimited)                    |
| Attack   | Hit an adjacent tile (free, unlimited; whiffs if target moves)|
| Teleport | Move to **any** empty tile (1 per match)                      |
| Sniper   | Attack any tile in your row or column (1 per match)           |
| Shield   | Block every attack on you this round (1 per match)            |
| Bomb     | Hit all 4 adjacent tiles from your position (1 per match)     |
| Dash     | Move 1–3 tiles in a straight line (1 per match)               |

**Resolution:** All moves apply first, then all attacks. Collisions cancel moves. Last player alive wins.

## Run locally

```bash
npm install
npm start
```

Opens at `http://localhost:3000`. Open in multiple tabs/browsers on the same machine to test, or share your LAN IP with people on the same network.

## Deploy online (free)

### Render.com (easiest)
1. Push this folder to a GitHub repo.
2. On [render.com](https://render.com) → **New → Web Service** → point to your repo.
3. Runtime: **Node**. Build command: `npm install`. Start command: `npm start`.
4. Free tier works. Done — share the Render URL with friends.

### Railway.app
1. Push to GitHub.
2. On [railway.app](https://railway.app) → **New Project → Deploy from GitHub**.
3. It auto-detects Node + `npm start`.

### Fly.io
```bash
fly launch          # accepts Node defaults
fly deploy
```

### Any VPS
```bash
git clone <your-repo>
cd drift-arena
npm install
PORT=3000 node server.js
```
Put it behind a reverse proxy (Caddy/nginx) with WebSocket upgrade enabled.

## How players join

- Host opens the site, picks a name, selects max players, clicks **Create room**.
- A 4-letter room code appears (also as a shareable link: `https://your-url/?room=ABCD`).
- Friends open the link or paste the code into **Join room**.
- When everyone's in, host clicks **Start match**.

## Project layout

```
server.js         — Node.js + Express + ws (authoritative game server)
public/index.html — Client (single-file, canvas-rendered)
package.json
```
