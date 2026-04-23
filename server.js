"use strict";

const express = require("express");
const http = require("http");
const path = require("path");
const { WebSocketServer } = require("ws");

const app = express();
app.use(express.static(path.join(__dirname, "public")));
app.get("/health", (_, res) => res.json({ ok: true, rooms: rooms.size }));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });
const PORT = process.env.PORT || 3000;

// ---------- Config ----------
const MAX_ROOMS = 500;
const MAX_PLAYERS = 6;
const MIN_PLAYERS = 2;
const NAME_MAX = 16;
const ROOM_IDLE_MS = 30 * 60 * 1000;

const COLOR_COUNT = 6; // client palette has this many entries

const ITEMS = {
  teleport: { name: "Teleport", desc: "Move to any empty tile" },
  sniper:   { name: "Sniper",   desc: "Attack any tile in your row or column" },
  shield:   { name: "Shield",   desc: "Block all incoming attacks this round" },
  bomb:     { name: "Bomb",     desc: "Hit all 4 adjacent tiles at once" },
  dash:     { name: "Dash",     desc: "Move 1-3 tiles in a straight line" },
  swap:     { name: "Swap",     desc: "Swap positions with any alive player" },
  mine:     { name: "Mine",     desc: "Drop a mine on your tile; kills anyone who walks onto it" },
  charge:   { name: "Charge",   desc: "Dash 1-3 tiles and kill the enemy at the destination" },
};
const ALL_ITEM_KEYS = Object.keys(ITEMS);
const DEFAULT_INVENTORY = { teleport: 1, sniper: 1, shield: 1, bomb: 1, dash: 1, swap: 1, mine: 1, charge: 1 };

function itemBudget(playerCount) {
  if (playerCount <= 2) return 8;
  if (playerCount <= 4) return 5;
  return 3;
}

// ---------- Utility ----------
const rooms = new Map();

function makeCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  for (let tries = 0; tries < 20; tries++) {
    let s = "";
    for (let i = 0; i < 4; i++) s += chars[Math.floor(Math.random() * chars.length)];
    if (!rooms.has(s)) return s;
  }
  return null;
}

function boardSizeFor(n) {
  if (n <= 2) return 6;
  if (n <= 4) return 7;
  return 8;
}

function startingPositions(n, size) {
  const ring = [];
  for (let x = 0; x < size; x++) ring.push({ x, y: 0 });
  for (let y = 1; y < size; y++) ring.push({ x: size - 1, y });
  for (let x = size - 2; x >= 0; x--) ring.push({ x, y: size - 1 });
  for (let y = size - 2; y > 0; y--) ring.push({ x: 0, y });
  const out = [];
  for (let i = 0; i < n; i++) out.push(ring[Math.floor((i * ring.length) / n)]);
  return out;
}

function sanitizeName(raw) {
  if (typeof raw !== "string") return "";
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, NAME_MAX);
  return cleaned;
}

function inBounds(x, y, size) { return x >= 0 && y >= 0 && x < size && y < size; }

function adjacent(a, b) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y) === 1;
}

// ---------- Room ----------
class Room {
  constructor(code) {
    this.code = code;
    this.players = [];  // { id, ws, name, colorIdx, pos, alive, connected, items, lockedAction, shieldActive }
    this.hostId = null;
    this.phase = "lobby";      // lobby | choosing | gameover
    this.round = 0;
    this.boardSize = 7;
    this.winner = null;
    this.lastReveal = null;
    this.nextId = 1;
    this.lastActivity = Date.now();
    this.maxPlayers = MAX_PLAYERS;
    this.mines = []; // persistent board hazards: { x, y, ownerId }
    this.itemDrops = []; // { x, y, kind } — collectible items on the board
  }

  addPlayer(ws, name) {
    if (this.players.length >= this.maxPlayers) return { error: "Room is full" };
    if (this.phase !== "lobby") return { error: "Game already in progress" };
    const id = String(this.nextId++);
    const usedColors = new Set(this.players.map(p => p.colorIdx));
    let colorIdx = 0;
    for (let i = 0; i < COLOR_COUNT; i++) if (!usedColors.has(i)) { colorIdx = i; break; }
    const player = {
      id, ws,
      name: name || `Player ${id}`,
      colorIdx,
      pos: { x: 0, y: 0 },
      alive: true,
      connected: true,
      items: { ...DEFAULT_INVENTORY },
      selectedItems: null,  // item keys chosen in lobby draft
      ready: false,
      lockedAction: null,
      shieldActive: false,
    };
    this.players.push(player);
    if (!this.hostId) this.hostId = id;
    this.lastActivity = Date.now();
    // Invalidate selections when budget changes
    this._refreshBudget();
    return { player };
  }

  removePlayer(id) {
    const p = this.players.find(x => x.id === id);
    if (!p) return;
    if (this.phase === "lobby") {
      this.players = this.players.filter(x => x.id !== id);
    } else {
      p.connected = false;
      p.alive = false;
      p.lockedAction = null;
    }
    if (this.hostId === id) {
      const next = this.players.find(x => x.connected);
      this.hostId = next ? next.id : null;
    }
    this.lastActivity = Date.now();
    if (this.phase === "lobby") this._refreshBudget();
  }

  _refreshBudget() {
    const budget = itemBudget(this.players.length);
    for (const p of this.players) {
      if (p.selectedItems && p.selectedItems.length !== budget) {
        p.selectedItems = null;
        p.ready = false;
      }
    }
  }

  activePlayers() { return this.players.filter(p => p.connected || this.phase !== "lobby"); }

  startMatch() {
    const eligible = this.players.filter(p => p.connected);
    if (eligible.length < MIN_PLAYERS) return { error: "Need at least 2 players" };
    this.players = eligible; // drop any stragglers
    const budget = itemBudget(this.players.length);
    this.boardSize = boardSizeFor(this.players.length);
    const starts = startingPositions(this.players.length, this.boardSize);
    this.players.forEach((p, i) => {
      p.pos = starts[i];
      p.alive = true;
      // Build inventory from selected items (or default if not picked)
      const inv = {};
      for (const k of ALL_ITEM_KEYS) inv[k] = 0;
      const sel = p.selectedItems && p.selectedItems.length === budget
        ? p.selectedItems
        : ALL_ITEM_KEYS.slice(0, budget); // fallback
      for (const k of sel) if (ITEMS[k]) inv[k] = (inv[k] || 0) + 1;
      p.items = inv;
      p.lockedAction = null;
      p.shieldActive = false;
    });
    this.phase = "choosing";
    this.round = 1;
    this.winner = null;
    this.lastReveal = null;
    this.mines = [];
    this.itemDrops = [];
    this.lastActivity = Date.now();
    return { ok: true };
  }

  selectItems(playerId, items) {
    if (this.phase !== "lobby") return { error: "Not in lobby" };
    const p = this.players.find(x => x.id === playerId);
    if (!p) return { error: "Not in room" };
    if (!Array.isArray(items)) return { error: "Items must be an array" };
    const budget = itemBudget(this.players.length);
    if (items.length !== budget) return { error: `Select exactly ${budget} items` };
    for (const k of items) if (!ITEMS[k]) return { error: `Unknown item: ${k}` };
    p.selectedItems = items;
    // Unready if they change items after readying
    p.ready = false;
    this.lastActivity = Date.now();
    return { ok: true };
  }

  toggleReady(playerId) {
    if (this.phase !== "lobby") return { error: "Not in lobby" };
    const p = this.players.find(x => x.id === playerId);
    if (!p) return { error: "Not in room" };
    if (!p.ready) {
      const budget = itemBudget(this.players.length);
      if (!p.selectedItems || p.selectedItems.length !== budget) {
        return { error: "Select your items first" };
      }
      p.ready = true;
    } else {
      p.ready = false;
    }
    this.lastActivity = Date.now();
    return { ok: true };
  }

  checkAutoStart() {
    if (this.phase !== "lobby") return false;
    const connected = this.players.filter(p => p.connected);
    if (connected.length < MIN_PLAYERS) return false;
    if (connected.some(p => !p.ready)) return false;
    // Everyone is ready — start!
    const r = this.startMatch();
    return !r.error;
  }

  rematch() {
    if (this.phase !== "gameover") return { error: "Match not over" };
    // Drop disconnected players
    this.players = this.players.filter(p => p.connected);
    if (this.players.length < MIN_PLAYERS) {
      this.phase = "lobby";
      return { error: "Need 2+ players to rematch" };
    }
    // Return to lobby for re-drafting and ready-up
    this.phase = "lobby";
    for (const p of this.players) {
      p.selectedItems = null;
      p.ready = false;
    }
    this.lastActivity = Date.now();
    return { ok: true };
  }

  validateAction(player, raw) {
    if (!raw || typeof raw !== "object") return { error: "Bad action" };
    const kind = String(raw.kind || "");
    const size = this.boardSize;
    const p = player.pos;

    const allowedKinds = ["move", "attack", "teleport", "sniper", "shield", "bomb", "dash", "swap", "mine", "charge"];
    if (!allowedKinds.includes(kind)) return { error: "Invalid action type" };

    if (ITEMS[kind]) {
      if (!player.items[kind] || player.items[kind] < 1) return { error: `No ${kind} available` };
    }

    // Actions needing no tile
    if (kind === "shield" || kind === "bomb" || kind === "mine") {
      return { ok: true, action: { kind } };
    }

    // Swap uses a targetId rather than a tile
    if (kind === "swap") {
      const targetId = String(raw.targetId || "");
      const target = this.players.find(q => q.id === targetId);
      if (!target || !target.alive || target.id === player.id) return { error: "Invalid swap target" };
      return { ok: true, action: { kind, targetId } };
    }

    const x = Number(raw.x), y = Number(raw.y);
    if (!Number.isInteger(x) || !Number.isInteger(y) || !inBounds(x, y, size)) {
      return { error: "Target out of bounds" };
    }

    if (kind === "move" || kind === "attack") {
      if (!adjacent(p, { x, y })) return { error: "Target not adjacent" };
      if (kind === "move") {
        const occupied = this.players.some(q => q.alive && q.id !== player.id && q.pos.x === x && q.pos.y === y);
        if (occupied) return { error: "Tile occupied" };
      }
    }

    if (kind === "teleport") {
      const occupied = this.players.some(q => q.alive && q.id !== player.id && q.pos.x === x && q.pos.y === y);
      if (occupied) return { error: "Tile occupied" };
      if (x === p.x && y === p.y) return { error: "Pick a different tile" };
    }

    if (kind === "sniper") {
      if (x !== p.x && y !== p.y) return { error: "Must be in your row or column" };
      if (x === p.x && y === p.y) return { error: "Pick a different tile" };
    }

    if (kind === "dash") {
      const dx = x - p.x, dy = y - p.y;
      if (dx !== 0 && dy !== 0) return { error: "Dash must be a straight line" };
      const dist = Math.abs(dx) + Math.abs(dy);
      if (dist < 1 || dist > 3) return { error: "Dash is 1 to 3 tiles" };
      const stepX = Math.sign(dx), stepY = Math.sign(dy);
      for (let i = 1; i <= dist; i++) {
        const tx = p.x + stepX * i, ty = p.y + stepY * i;
        const blocker = this.players.some(q => q.alive && q.id !== player.id && q.pos.x === tx && q.pos.y === ty);
        if (blocker) return { error: "Path is blocked" };
      }
    }

    if (kind === "charge") {
      const dx = x - p.x, dy = y - p.y;
      if (dx !== 0 && dy !== 0) return { error: "Charge must be a straight line" };
      const dist = Math.abs(dx) + Math.abs(dy);
      if (dist < 1 || dist > 3) return { error: "Charge is 1 to 3 tiles" };
      const stepX = Math.sign(dx), stepY = Math.sign(dy);
      // Intermediate tiles must be clear (destination can be an enemy)
      for (let i = 1; i < dist; i++) {
        const tx = p.x + stepX * i, ty = p.y + stepY * i;
        const blocker = this.players.some(q => q.alive && q.id !== player.id && q.pos.x === tx && q.pos.y === ty);
        if (blocker) return { error: "Path is blocked" };
      }
    }

    return { ok: true, action: { kind, x, y } };
  }

  submitAction(playerId, raw) {
    if (this.phase !== "choosing") return { error: "Not accepting actions" };
    const p = this.players.find(x => x.id === playerId);
    if (!p || !p.alive) return { error: "Not alive" };
    const v = this.validateAction(p, raw);
    if (v.error) return v;
    p.lockedAction = v.action;
    this.lastActivity = Date.now();
    const unresolved = this.players.filter(q => q.alive && !q.lockedAction);
    if (unresolved.length === 0) this.resolveRound();
    return { ok: true };
  }

  unlockAction(playerId) {
    if (this.phase !== "choosing") return { error: "Not choosing" };
    const p = this.players.find(x => x.id === playerId);
    if (!p || !p.alive) return { error: "Not alive" };
    p.lockedAction = null;
    this.lastActivity = Date.now();
    return { ok: true };
  }

  resolveRound() {
    const size = this.boardSize;
    const prePositions = {};
    this.players.forEach(p => { prePositions[p.id] = { ...p.pos }; });

    // Shields
    this.players.forEach(p => {
      p.shieldActive = p.alive && p.lockedAction && p.lockedAction.kind === "shield";
    });

    // Phase A: Swaps (atomic, before other movement)
    const swapped = new Set();
    const swapEvents = [];
    for (const p of this.players) {
      if (!p.alive || swapped.has(p.id)) continue;
      const a = p.lockedAction;
      if (!a || a.kind !== "swap") continue;
      const t = this.players.find(q => q.id === a.targetId);
      if (!t || !t.alive || swapped.has(t.id)) continue;
      const pPos = { ...p.pos };
      const tPos = { ...t.pos };
      p.pos = tPos;
      t.pos = pPos;
      swapped.add(p.id);
      swapped.add(t.id);
      swapEvents.push({ by: p.id, target: t.id, fromA: pPos, fromB: tPos });
    }

    // Phase B: Desired destinations for non-swapped movers
    const desired = {};
    for (const p of this.players) {
      if (!p.alive || swapped.has(p.id)) { desired[p.id] = { ...p.pos }; continue; }
      const a = p.lockedAction;
      if (a && (a.kind === "move" || a.kind === "teleport" || a.kind === "dash" || a.kind === "charge")) {
        desired[p.id] = { x: a.x, y: a.y };
      } else {
        desired[p.id] = { ...p.pos };
      }
    }

    // Phase C: Collision resolution (chargers can kill a lone stayer)
    const contenders = {};
    for (const p of this.players) {
      if (!p.alive || swapped.has(p.id)) continue;
      const d = desired[p.id];
      if (d.x === p.pos.x && d.y === p.pos.y) continue;
      const k = `${d.x},${d.y}`;
      (contenders[k] = contenders[k] || []).push(p.id);
    }
    const cancelled = new Set();
    const chargeKills = []; // { by, victim, x, y, blocked }
    for (const p of this.players) {
      if (!p.alive || swapped.has(p.id)) continue;
      const d = desired[p.id];
      if (d.x === p.pos.x && d.y === p.pos.y) continue;
      const k = `${d.x},${d.y}`;
      const count = (contenders[k] || []).length;
      const stayer = this.players.find(q => q.alive && !swapped.has(q.id) && q.id !== p.id &&
        q.pos.x === d.x && q.pos.y === d.y &&
        desired[q.id].x === q.pos.x && desired[q.id].y === q.pos.y);
      const isCharger = p.lockedAction && p.lockedAction.kind === "charge";
      if (stayer) {
        if (isCharger && count === 1) {
          // Lone charger vs a stayer: charge attempts kill
          if (stayer.shieldActive) {
            chargeKills.push({ by: p.id, victim: stayer.id, x: d.x, y: d.y, blocked: true });
            cancelled.add(p.id); // charger bounces off the shield
          } else {
            chargeKills.push({ by: p.id, victim: stayer.id, x: d.x, y: d.y, blocked: false });
          }
        } else {
          cancelled.add(p.id);
        }
      } else if (count > 1) {
        cancelled.add(p.id);
      }
    }

    // Apply charge kills (victim dies, frees tile for charger)
    for (const k of chargeKills) {
      if (k.blocked) continue;
      const v = this.players.find(x => x.id === k.victim);
      if (v) v.alive = false;
    }

    // Apply movements
    const moves = [];
    for (const p of this.players) {
      const from = prePositions[p.id];
      if (swapped.has(p.id)) {
        moves.push({ id: p.id, from, to: { ...p.pos }, cancelled: false, swap: true });
        continue;
      }
      if (!p.alive) {
        moves.push({ id: p.id, from, to: { ...p.pos }, cancelled: false });
        continue;
      }
      const wasCancelled = cancelled.has(p.id);
      if (!wasCancelled) p.pos = { ...desired[p.id] };
      moves.push({ id: p.id, from, to: { ...p.pos }, cancelled: wasCancelled });
    }

    // Phase D: Drop new mines at pre-movement positions (the tile the player was standing on)
    const mineDrops = [];
    for (const p of this.players) {
      if (!p.alive) continue;
      const a = p.lockedAction;
      if (a && a.kind === "mine") {
        const orig = prePositions[p.id];
        const m = { x: orig.x, y: orig.y, ownerId: p.id };
        this.mines.push(m);
        mineDrops.push(m);
      }
    }

    // Phase E: Mine triggers (anyone who moved onto a mine tile dies unless shielded)
    const mineTriggers = [];
    for (const p of this.players) {
      if (!p.alive) continue;
      const from = prePositions[p.id];
      const moved = from.x !== p.pos.x || from.y !== p.pos.y;
      if (!moved) continue;
      const mineIdx = this.mines.findIndex(m => m.x === p.pos.x && m.y === p.pos.y);
      if (mineIdx < 0) continue;
      const mine = this.mines[mineIdx];
      this.mines.splice(mineIdx, 1);
      if (p.shieldActive) {
        mineTriggers.push({ mine, victim: p.id, x: p.pos.x, y: p.pos.y, blocked: true });
      } else {
        p.alive = false;
        mineTriggers.push({ mine, victim: p.id, x: p.pos.x, y: p.pos.y, blocked: false });
      }
    }

    // Phase F: Attacks
    const attackInfo = [];
    for (const p of this.players) {
      if (!p.alive) continue;
      const a = p.lockedAction;
      if (!a) continue;
      if (a.kind === "attack" || a.kind === "sniper") {
        attackInfo.push({ by: p.id, kind: a.kind, tiles: [{ x: a.x, y: a.y }], origin: { ...p.pos } });
      } else if (a.kind === "bomb") {
        const tiles = [
          { x: p.pos.x + 1, y: p.pos.y }, { x: p.pos.x - 1, y: p.pos.y },
          { x: p.pos.x, y: p.pos.y + 1 }, { x: p.pos.x, y: p.pos.y - 1 },
        ].filter(t => inBounds(t.x, t.y, size));
        attackInfo.push({ by: p.id, kind: "bomb", tiles, origin: { ...p.pos } });
      }
    }

    const hits = [];
    for (const atk of attackInfo) {
      for (const t of atk.tiles) {
        for (const q of this.players) {
          if (!q.alive) continue;
          if (q.id === atk.by) continue;
          if (q.pos.x === t.x && q.pos.y === t.y) {
            hits.push({ by: atk.by, victim: q.id, x: t.x, y: t.y, blocked: q.shieldActive, kind: atk.kind });
          }
        }
      }
    }

    const killedByAttack = new Set();
    for (const h of hits) if (!h.blocked) killedByAttack.add(h.victim);
    for (const id of killedByAttack) {
      const q = this.players.find(x => x.id === id);
      if (q && q.alive) q.alive = false;
    }

    // Compose deaths list (dedupe, preserve order)
    const deaths = [];
    const pushDeath = (id) => { if (!deaths.includes(id)) deaths.push(id); };
    for (const k of chargeKills) if (!k.blocked) pushDeath(k.victim);
    for (const m of mineTriggers) if (!m.blocked) pushDeath(m.victim);
    for (const id of killedByAttack) pushDeath(id);

    // Consume items (from lockedAction)
    for (const p of this.players) {
      const a = p.lockedAction;
      if (!a) continue;
      if (ITEMS[a.kind] && p.items[a.kind] > 0) p.items[a.kind] -= 1;
    }

    // Phase G: Item pickups — alive players who moved onto an item drop collect it
    const itemPickups = [];
    for (const p of this.players) {
      if (!p.alive) continue;
      const dropIdx = this.itemDrops.findIndex(d => d.x === p.pos.x && d.y === p.pos.y);
      if (dropIdx < 0) continue;
      const drop = this.itemDrops[dropIdx];
      this.itemDrops.splice(dropIdx, 1);
      p.items[drop.kind] = (p.items[drop.kind] || 0) + 1;
      itemPickups.push({ playerId: p.id, kind: drop.kind, x: drop.x, y: drop.y });
    }

    // Phase H: Random item spawn (30% chance per round)
    const newDrops = [];
    if (Math.random() < 0.30) {
      // Find empty tiles (no player, no mine, no existing drop)
      const occupied = new Set();
      for (const p of this.players) if (p.alive) occupied.add(`${p.pos.x},${p.pos.y}`);
      for (const m of this.mines) occupied.add(`${m.x},${m.y}`);
      for (const d of this.itemDrops) occupied.add(`${d.x},${d.y}`);
      const empty = [];
      for (let y = 0; y < size; y++)
        for (let x = 0; x < size; x++)
          if (!occupied.has(`${x},${y}`)) empty.push({ x, y });
      if (empty.length > 0) {
        const tile = empty[Math.floor(Math.random() * empty.length)];
        const kind = ALL_ITEM_KEYS[Math.floor(Math.random() * ALL_ITEM_KEYS.length)];
        const drop = { x: tile.x, y: tile.y, kind };
        this.itemDrops.push(drop);
        newDrops.push(drop);
      }
    }

    this.lastReveal = {
      round: this.round,
      prePositions,
      actions: Object.fromEntries(this.players.map(p => [p.id, p.lockedAction])),
      moves,
      swaps: swapEvents,
      attacks: attackInfo,
      hits,
      deaths,
      chargeKills,
      mineTriggers,
      mineDrops,
      mines: this.mines.map(m => ({ ...m })),
      itemPickups,
      newDrops,
      itemDrops: this.itemDrops.map(d => ({ ...d })),
    };

    this.players.forEach(p => { p.lockedAction = null; p.shieldActive = false; });

    const alive = this.players.filter(p => p.alive);
    if (alive.length <= 1) {
      this.phase = "gameover";
      this.winner = alive.length === 1 ? alive[0].id : null;
    } else {
      this.round += 1;
    }
    this.lastActivity = Date.now();
  }

  publicState() {
    return {
      code: this.code,
      phase: this.phase,
      hostId: this.hostId,
      boardSize: this.boardSize,
      round: this.round,
      maxPlayers: this.maxPlayers,
      winner: this.winner,
      mines: this.mines.map(m => ({ x: m.x, y: m.y, ownerId: m.ownerId })),
      itemDrops: this.itemDrops.map(d => ({ x: d.x, y: d.y, kind: d.kind })),
      itemBudget: itemBudget(this.players.length),
      players: this.players.map(p => ({
        id: p.id,
        name: p.name,
        colorIdx: p.colorIdx,
        pos: p.pos,
        alive: p.alive,
        connected: p.connected,
        items: p.items,
        selectedItems: p.selectedItems,
        ready: p.ready,
        locked: !!p.lockedAction,
      })),
    };
  }
}

// ---------- Messaging ----------
function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function broadcast(room, msg) {
  for (const p of room.players) send(p.ws, msg);
}

function broadcastState(room, extraByPlayer = null) {
  const base = room.publicState();
  for (const p of room.players) {
    const payload = { type: "state", state: { ...base, yourId: p.id } };
    if (extraByPlayer && extraByPlayer[p.id]) Object.assign(payload, extraByPlayer[p.id]);
    send(p.ws, payload);
  }
}

function broadcastRound(room) {
  const base = room.publicState();
  const reveal = room.lastReveal;
  for (const p of room.players) {
    send(p.ws, { type: "round", state: { ...base, yourId: p.id }, reveal });
  }
}

// ---------- WS handling ----------
wss.on("connection", (ws) => {
  ws.roomCode = null;
  ws.playerId = null;

  ws.on("message", (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    handleMessage(ws, msg);
  });

  ws.on("close", () => {
    if (ws.roomCode && ws.playerId) {
      const room = rooms.get(ws.roomCode);
      if (room) {
        room.removePlayer(ws.playerId);
        if (room.players.length === 0) {
          rooms.delete(room.code);
        } else {
          broadcastState(room);
        }
      }
    }
  });
});

function handleMessage(ws, msg) {
  switch (msg.type) {
    case "create":       return onCreate(ws, msg);
    case "join":         return onJoin(ws, msg);
    case "leave":        return onLeave(ws);
    case "ready":        return onReady(ws);
    case "selectItems":  return onSelectItems(ws, msg);
    case "action":       return onAction(ws, msg);
    case "unlock":       return onUnlock(ws);
    case "rematch":      return onRematch(ws);
    case "ping":         return send(ws, { type: "pong" });
    default: send(ws, { type: "error", message: "Unknown message" });
  }
}

function onCreate(ws, msg) {
  if (ws.roomCode) return send(ws, { type: "error", message: "Already in a room" });
  if (rooms.size >= MAX_ROOMS) return send(ws, { type: "error", message: "Server is full, try later" });
  const code = makeCode();
  if (!code) return send(ws, { type: "error", message: "Could not generate room code" });
  const name = sanitizeName(msg.name) || "Host";
  const room = new Room(code);
  const maxP = Number(msg.maxPlayers);
  if (Number.isInteger(maxP) && maxP >= MIN_PLAYERS && maxP <= MAX_PLAYERS) room.maxPlayers = maxP;
  rooms.set(code, room);
  const { player, error } = room.addPlayer(ws, name);
  if (error) return send(ws, { type: "error", message: error });
  ws.roomCode = code;
  ws.playerId = player.id;
  send(ws, { type: "joined", yourId: player.id, state: { ...room.publicState(), yourId: player.id } });
  broadcastState(room);
}

function onJoin(ws, msg) {
  if (ws.roomCode) return send(ws, { type: "error", message: "Already in a room" });
  const code = String(msg.code || "").toUpperCase().trim();
  const room = rooms.get(code);
  if (!room) return send(ws, { type: "error", message: "Room not found" });
  const name = sanitizeName(msg.name) || `Player`;
  const { player, error } = room.addPlayer(ws, name);
  if (error) return send(ws, { type: "error", message: error });
  ws.roomCode = code;
  ws.playerId = player.id;
  send(ws, { type: "joined", yourId: player.id, state: { ...room.publicState(), yourId: player.id } });
  broadcastState(room);
}

function onLeave(ws) {
  if (!ws.roomCode) return;
  const room = rooms.get(ws.roomCode);
  if (room) {
    room.removePlayer(ws.playerId);
    if (room.players.length === 0) rooms.delete(room.code);
    else broadcastState(room);
  }
  ws.roomCode = null; ws.playerId = null;
  send(ws, { type: "left" });
}

function onReady(ws) {
  const room = rooms.get(ws.roomCode);
  if (!room) return send(ws, { type: "error", message: "No room" });
  const r = room.toggleReady(ws.playerId);
  if (r.error) return send(ws, { type: "error", message: r.error });
  if (room.checkAutoStart()) {
    broadcastState(room);
  } else {
    broadcastState(room);
  }
}

function onSelectItems(ws, msg) {
  const room = rooms.get(ws.roomCode);
  if (!room) return send(ws, { type: "error", message: "No room" });
  const r = room.selectItems(ws.playerId, msg.items);
  if (r.error) return send(ws, { type: "error", message: r.error });
  broadcastState(room);
}

function onAction(ws, msg) {
  const room = rooms.get(ws.roomCode);
  if (!room) return;
  const prevRound = room.round;
  const result = room.submitAction(ws.playerId, msg);
  if (result.error) return send(ws, { type: "error", message: result.error });
  // Only broadcast round reveal if resolveRound() actually ran
  if (room.round !== prevRound || room.phase === "gameover") {
    broadcastRound(room);
  } else {
    broadcastState(room);
  }
}

function onUnlock(ws) {
  const room = rooms.get(ws.roomCode);
  if (!room) return;
  const r = room.unlockAction(ws.playerId);
  if (r.error) return send(ws, { type: "error", message: r.error });
  broadcastState(room);
}

function onRematch(ws) {
  const room = rooms.get(ws.roomCode);
  if (!room) return;
  if (room.hostId !== ws.playerId) return send(ws, { type: "error", message: "Only the host can rematch" });
  const r = room.rematch();
  if (r.error) return send(ws, { type: "error", message: r.error });
  broadcastState(room);
}

// ---------- Cleanup ----------
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.lastActivity > ROOM_IDLE_MS && room.players.length === 0) {
      rooms.delete(code);
    }
  }
}, 60 * 1000);

server.listen(PORT, () => {
  console.log(`Drift Arena listening on :${PORT}`);
});
