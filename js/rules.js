'use strict';

// Territory Trail — pure deterministic rules engine.
// No DOM, no rendering, no timers. Works in browser (ESM) and Node (tests).

export const RULES_VERSION = 1;

export const CELL_EMPTY = 0; // cells[i] holds owner player index+1, or 0
export const PHASE = { ACTIVE: 'active', ENDED: 'ended' };

export const DIR_NONE = 0;
export const DIRS = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
};
export const DIR_NAMES = Object.keys(DIRS);

// ---------------------------------------------------------------- RNG
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// FNV-1a 32-bit hash of a string, hex.
export function fnv1a(str) {
  let h = 0x811c9dc5 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return ('00000000' + h.toString(16)).slice(-8);
}

export function dailySeed(date) {
  // One shared seed per UTC day.
  const d = date || new Date();
  const key = d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
  return { key: key, seed: parseInt(fnv1a('territory-trail-daily-' + key), 16) >>> 0, day: d.toISOString().slice(0, 10) };
}

// ---------------------------------------------------------------- setup
// Spawn layout: deterministic, seeded, evenly spread around the grid.
export function createGame(options) {
  const width = options.width || 30;
  const height = options.height || 30;
  const seed = (options.seed >>> 0) || 1;
  const rng = mulberry32(seed);
  const playerDefs = options.players || [{ id: 'p1', name: 'You', isBot: false }];
  const maxTicks = options.maxTicks || 1200;
  const areaGoal = options.areaGoal || 0; // 0 = no early area goal

  const cells = new Array(width * height).fill(CELL_EMPTY);
  const rockCount = options.rocks | 0; // clusters of rock cells nobody can claim or cross
  const trailOf = new Array(width * height).fill(0); // player index+1 whose trail occupies cell

  const n = playerDefs.length;
  const players = [];
  const margin = 3;
  for (let i = 0; i < n; i++) {
    // Golden-angle spread with seeded jitter keeps spawns deterministic & separated.
    const angle = i * 2.39996 + rng() * 0.6;
    const radius = 0.30 + rng() * 0.08;
    let sx = Math.round(width / 2 + Math.cos(angle) * radius * width);
    let sy = Math.round(height / 2 + Math.sin(angle) * radius * height);
    sx = Math.max(margin, Math.min(width - margin - 1, sx));
    sy = Math.max(margin, Math.min(height - margin - 1, sy));
    // Starting patch: 3x3 owned territory.
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const x = sx + dx, y = sy + dy;
        if (x >= 0 && y >= 0 && x < width && y < height) cells[y * width + x] = i + 1;
      }
    }
    players.push({
      id: playerDefs[i].id,
      name: playerDefs[i].name || ('Player ' + (i + 1)),
      isBot: !!playerDefs[i].isBot,
      x: sx, y: sy, homeX: sx, homeY: sy,
      dir: null, // stationary until the player's first steering input
      pendingDir: null,
      alive: true,
      trail: [],
      area: 9,
      eliminations: 0,
      invalidActions: 0,
      outside: false,
    });
    if (options.teams) players[i].team = playerDefs[i].team === 1 ? 1 : 0;
  }

  let rocks = null;
  if (rockCount > 0) {
    // Drawn after the spawns so a seed without rocks keeps its layout; clear of every 5x5 around a start.
    rocks = new Array(width * height).fill(0);
    for (let k = 0, tries = 0; k < rockCount && tries < 400; tries++) {
      const rx = 1 + Math.floor(rng() * (width - 2)), ry = 1 + Math.floor(rng() * (height - 2));
      if (players.some((p) => Math.abs(p.x - rx) <= 3 && Math.abs(p.y - ry) <= 3)) continue;
      const horizontal = rng() < 0.5, len = 1 + Math.floor(rng() * 3);
      for (let j = 0; j < len; j++) {
        const x = rx + (horizontal ? j : 0), y = ry + (horizontal ? 0 : j);
        if (x >= width - 1 || y >= height - 1) continue;
        if (players.some((p) => Math.abs(p.x - x) <= 2 && Math.abs(p.y - y) <= 2)) continue;
        rocks[y * width + x] = 1;
      }
      k++;
    }
  }

  return {
    version: RULES_VERSION,
    seed: seed,
    width: width,
    height: height,
    maxTicks: maxTicks,
    areaGoal: areaGoal,
    tick: 0,
    phase: PHASE.ACTIVE,
    reason: null,
    winner: null,
    cells: cells,
    trailOf: trailOf,
    players: players,
    commands: [], // authoritative command log (for replay)
    hashes: [],   // periodic state hashes (every 60 ticks)
    rngState: seed, // deterministic bot decisions re-derived per sim from (seed,tick)
    initialHash: null,
    eliminatedOrder: [],
    ...(options.teams ? { teams: true, ...(options.respawn ? { respawn: true } : {}), trailMask: new Array(width * height).fill(0) } : {}),
    ...(rocks ? { rocks: rocks } : {}),
    ...(options.pickStart ? { picking: true } : {}),
    calls: [],
  };
}

export const CALL_SHARE = 70; // percent of the board one color must hold before the round can be called
export const RESPAWN_TICKS = 16;
export const BOT_GRACE_TICKS = 16;

export function initHash(state) {
  state.initialHash = hashState(state);
  return state.initialHash;
}

export function cellAt(state, x, y) {
  if (x < 0 || y < 0 || x >= state.width || y >= state.height) return -1;
  return state.cells[y * state.width + x];
}
export function trailAt(state, x, y) {
  if (x < 0 || y < 0 || x >= state.width || y >= state.height) return -1;
  return state.trailOf[y * state.width + x];
}

// ---------------------------------------------------------------- legality
export function legalDirections(state, playerIndex) {
  const p = state.players[playerIndex];
  if (!p || !p.alive || state.phase !== PHASE.ACTIVE) return [];
  const out = [];
  for (const name of DIR_NAMES) {
    const d = DIRS[name];
    if (p.dir && DIRS[p.dir].x === -d.x && DIRS[p.dir].y === -d.y && p.trail.length > 0 && name !== p.dir) {
      continue;
    }
    const nx = p.x + d.x, ny = p.y + d.y;
    if (nx < 0 || ny < 0 || nx >= state.width || ny >= state.height) continue;
    if (state.rocks && state.rocks[ny * state.width + nx]) continue;
    out.push(name);
  }
  return out;
}

export function validateCommand(state, cmd) {
  if (!cmd || typeof cmd !== 'object') return { ok: false, reason: 'malformed-command' };
  if (typeof cmd.cmdId !== 'string' || cmd.cmdId.length === 0 || cmd.cmdId.length > 64) return { ok: false, reason: 'bad-command-id' };
  if (state.commands.some((c) => c.cmdId === cmd.cmdId)) return { ok: false, reason: 'duplicate-command' };
  if (cmd.type !== 'dir' && cmd.type !== 'start' && cmd.type !== 'call') return { ok: false, reason: 'unknown-command-type' };
  const idx = state.players.findIndex((p) => p.id === cmd.playerId);
  if (idx < 0) return { ok: false, reason: 'unknown-player' };
  const p = state.players[idx];
  if (!p.alive) return { ok: false, reason: 'player-eliminated' };
  if (state.phase !== PHASE.ACTIVE) return { ok: false, reason: 'game-ended' };
  if (typeof cmd.tick !== 'number' || cmd.tick < state.tick || cmd.tick > state.tick + 20) {
    return { ok: false, reason: 'tick-out-of-window' };
  }
  if (cmd.type === 'start') return pickCheck(state, idx, cmd);
  if (cmd.type === 'call') return callCheck(state, idx);
  if (state.picking) return { ok: false, reason: 'picking' };
  if (!DIRS[cmd.dir]) return { ok: false, reason: 'bad-direction' };
  if (legalDirections(state, idx).indexOf(cmd.dir) < 0) return { ok: false, reason: 'illegal-direction' };
  return { ok: true, playerIndex: idx };
}

// Apply a validated (or to-be-validated) command. Invalid commands count
// against the player (tiebreaker) but never corrupt state.
export function applyCommand(state, cmd) {
  const v = validateCommand(state, cmd);
  const idx = state.players.findIndex((p) => p.id === (cmd && cmd.playerId));
  if (!v.ok) {
    if (idx >= 0) state.players[idx].invalidActions++;
    return v;
  }
  const p = state.players[v.playerIndex];
  if (cmd.type === 'start') {
    movePad(state, v.playerIndex, cmd.x, cmd.y);
    state.commands.push({ cmdId: cmd.cmdId, playerId: cmd.playerId, type: 'start', x: cmd.x, y: cmd.y, tick: cmd.tick });
    return { ok: true };
  }
  if (cmd.type === 'call') {
    if (state.calls.indexOf(p.id) < 0) state.calls.push(p.id);
    state.commands.push({ cmdId: cmd.cmdId, playerId: cmd.playerId, type: 'call', tick: cmd.tick });
    checkCalled(state);
    return { ok: true };
  }
  p.pendingDir = cmd.dir;
  state.commands.push({ cmdId: cmd.cmdId, playerId: cmd.playerId, type: 'dir', dir: cmd.dir, tick: cmd.tick });
  return { ok: true };
}

// ---------------------------------------------------------------- pick a start
function padFree(state, idx, cx, cy) {
  const w = state.width;
  if (cx < 1 || cy < 1 || cx > w - 2 || cy > state.height - 2) return false;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const c = (cy + dy) * w + cx + dx;
    if (state.rocks && state.rocks[c]) return false;
    const o = state.cells[c];
    if (o !== CELL_EMPTY && o !== idx + 1) return false;
    if (state.trailOf[c]) return false;
  }
  for (let j = 0; j < state.players.length; j++) {
    const q = state.players[j];
    if (j !== idx && q.alive && Math.abs(q.x - cx) <= 3 && Math.abs(q.y - cy) <= 3) return false;
  }
  return true;
}

function pickCheck(state, idx, cmd) {
  if (!state.picking) return { ok: false, reason: 'not-picking' };
  if (!Number.isInteger(cmd.x) || !Number.isInteger(cmd.y)) return { ok: false, reason: 'bad-cell' };
  if (!padFree(state, idx, cmd.x, cmd.y)) return { ok: false, reason: 'cell-taken' };
  return { ok: true, playerIndex: idx };
}

// Moves a player's 3x3 start to a new centre (the old patch is released).
function movePad(state, idx, cx, cy) {
  const p = state.players[idx], w = state.width, me = idx + 1;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const c = (p.homeY + dy) * w + p.homeX + dx;
    if (state.cells[c] === me) state.cells[c] = CELL_EMPTY;
  }
  p.area = 0;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { state.cells[(cy + dy) * w + cx + dx] = me; p.area++; }
  p.x = p.homeX = cx; p.y = p.homeY = cy;
}

/** Ends the picking phase: the clock starts on the next step. */
export function beginRound(state) { state.picking = false; }

// ---------------------------------------------------------------- call the round
export function callAllowed(state) {
  return state.phase === PHASE.ACTIVE && shareOwners(state).some((s) => s.percent >= CALL_SHARE);
}
function callCheck(state, idx) {
  if (!callAllowed(state)) return { ok: false, reason: 'not-callable' };
  return { ok: true, playerIndex: idx };
}
/** The land of the players who called, against the land every player holds. */
export function callWeight(state) {
  let yes = 0, all = 0;
  for (const p of state.players) { all += p.area; if (state.calls.indexOf(p.id) >= 0) yes += p.area; }
  return { yes, all };
}
function checkCalled(state) {
  if (!callAllowed(state)) return;
  const w = callWeight(state);
  if (w.yes * 2 > w.all) endGame(state, 'called');
}

// ---------------------------------------------------------------- simulation
function allies(state, a, b) {
  return state.teams && state.players[a].team === state.players[b].team;
}

function safeLand(state, idx, owner) {
  return owner > 0 && (owner === idx + 1 || allies(state, idx, owner - 1));
}

function clearTrailCell(state, idx, c) {
  if (!state.teams) { state.trailOf[c] = 0; return; }
  const mask = state.trailMask[c] & ~(1 << idx);
  state.trailMask[c] = mask;
  state.trailOf[c] = mask ? 32 - Math.clz32(mask & -mask) : 0;
}

function ownsTrailCell(state, idx, c) {
  return state.teams ? (state.trailMask[c] & (1 << idx)) !== 0 : state.trailOf[c] === idx + 1;
}

function cutTrails(state, idx, c, reason) {
  if (!state.teams) {
    const owner = state.trailOf[c];
    if (owner > 0 && owner !== idx + 1) eliminate(state, owner - 1, idx, reason);
    return;
  }
  const mask = state.trailMask[c];
  for (let i = 0; i < state.players.length; i++) {
    if (i !== idx && (mask & (1 << i)) && !allies(state, idx, i)) eliminate(state, i, idx, reason);
  }
}

export function eliminate(state, idx, killerIdx, reason) {
  const p = state.players[idx];
  if (!p.alive) return;
  p.alive = false;
  // Clear trail cells.
  for (const c of p.trail) clearTrailCell(state, idx, c);
  p.trail = [];
  state.eliminatedOrder.push({ playerId: p.id, by: killerIdx >= 0 ? state.players[killerIdx].id : null, reason: reason, tick: state.tick });
  if (killerIdx >= 0 && killerIdx !== idx) state.players[killerIdx].eliminations++;
  // Team rounds keep going: a cut sends the player back to a pad on their color after a short wait.
  if (state.respawn && state.phase === PHASE.ACTIVE && RESPAWN_REASONS.indexOf(reason) >= 0) p.respawnAt = state.tick + RESPAWN_TICKS;
}

const RESPAWN_REASONS = ['trail-cut', 'enclosed-trail', 'head-on'];

function respawnPlayers(state) {
  for (let i = 0; i < state.players.length; i++) {
    const p = state.players[i];
    if (p.alive || p.respawnAt == null || state.tick < p.respawnAt) continue;
    // The free 3x3 pad nearest the player's start; failing that, a tile of the team's land.
    let best = null, bestD = Infinity;
    for (let y = 1; y < state.height - 1; y++) for (let x = 1; x < state.width - 1; x++) {
      const d = Math.abs(x - p.homeX) + Math.abs(y - p.homeY);
      if (d < bestD && padFree(state, i, x, y)) { best = [x, y]; bestD = d; }
    }
    p.respawnAt = null;
    if (best) {
      const w = state.width;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const c = (best[1] + dy) * w + best[0] + dx;
        if (state.cells[c] !== i + 1) { state.cells[c] = i + 1; p.area++; }
      }
      p.x = p.homeX = best[0]; p.y = p.homeY = best[1];
    } else {
      let land = -1, ld = Infinity;
      for (let c = 0; c < state.cells.length; c++) {
        if (!safeLand(state, i, state.cells[c]) || (state.rocks && state.rocks[c])) continue;
        const d = Math.abs((c % state.width) - p.homeX) + Math.abs(((c / state.width) | 0) - p.homeY);
        if (d < ld && !state.players.some((q, j) => j !== i && q.alive && q.x === c % state.width && q.y === ((c / state.width) | 0))) { land = c; ld = d; }
      }
      if (land < 0) continue; // nowhere to stand: out for good
      p.x = land % state.width; p.y = (land / state.width) | 0;
    }
    p.alive = true; p.dir = null; p.pendingDir = null; p.trail = []; p.outside = false;
  }
}

// Claim enclosed land when a player reconnects to their own territory.
// Flood fill from the grid border over cells NOT occupied by the player's
// territory+trail; unvisited cells are enclosed and captured.
function resolveClaim(state, idx) {
  const p = state.players[idx];
  const w = state.width, h = state.height, me = idx + 1;
  if (p.trail.length === 0) return 0;
  const blocked = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    if (safeLand(state, idx, state.cells[i]) || ownsTrailCell(state, idx, i)) blocked[i] = 1;
  }
  const seen = new Uint8Array(w * h);
  const stack = [];
  for (let x = 0; x < w; x++) { stack.push(x, (h - 1) * w + x); }
  for (let y = 0; y < h; y++) { stack.push(y * w, y * w + w - 1); }
  while (stack.length) {
    const i = stack.pop();
    if (i < 0 || i >= w * h || seen[i] || blocked[i]) continue;
    seen[i] = 1;
    const x = i % w, y = (i / w) | 0;
    if (x > 0) stack.push(i - 1);
    if (x < w - 1) stack.push(i + 1);
    if (y > 0) stack.push(i - w);
    if (y < h - 1) stack.push(i + w);
  }
  let gained = 0;
  for (let i = 0; i < w * h; i++) {
    // Trail itself becomes territory; enclosed unvisited cells are captured.
    if (ownsTrailCell(state, idx, i)) {
      clearTrailCell(state, idx, i);
      if (!safeLand(state, idx, state.cells[i])) {
        if (state.cells[i] !== CELL_EMPTY) {
          state.players[state.cells[i] - 1].area--;
        }
        state.cells[i] = me; gained++;
      }
    } else if (!seen[i] && !safeLand(state, idx, state.cells[i]) && !(state.rocks && state.rocks[i])) {
      const prev = state.cells[i];
      if (prev !== CELL_EMPTY) state.players[prev - 1].area--;
      // Enclosed rival trails are cut: that rival is eliminated.
      cutTrails(state, idx, i, 'enclosed-trail');
      state.cells[i] = me; gained++;
    }
  }
  p.area += gained;
  p.trail = [];
  p.outside = false;
  return gained;
}

export function step(state) {
  if (state.phase !== PHASE.ACTIVE) return state;
  if (state.picking) return state; // the clock starts once the starts are picked (beginRound)
  state.tick++;

  // Bots decide deterministically from (seed, tick).
  for (let i = 0; i < state.players.length; i++) {
    const p = state.players[i];
    if (p.isBot && p.alive) botDecide(state, i);
  }

  // Apply pending directions.
  for (const p of state.players) {
    if (p.pendingDir && p.alive) {
      // last-chance legality: no reversing mid-trail
      if (!p.dir || !(p.trail.length > 0 && DIRS[p.pendingDir].x === -DIRS[p.dir].x && DIRS[p.pendingDir].y === -DIRS[p.dir].y)) {
        p.dir = p.pendingDir;
      }
      p.pendingDir = null;
    }
  }

  // Move everyone, then resolve interactions in stable index order.
  const destinations = [];
  for (let i = 0; i < state.players.length; i++) {
    const p = state.players[i];
    if (!p.alive || !p.dir) { destinations.push(null); continue; } // stationary until first input
    const d = DIRS[p.dir];
    const nx = p.x + d.x, ny = p.y + d.y;
    if (nx < 0 || ny < 0 || nx >= state.width || ny >= state.height || (state.rocks && state.rocks[ny * state.width + nx])) {
      // The board's edge and rocks stop a player instead of eliminating them: they hold still until they steer away.
      p.dir = null;
      destinations.push(null);
      continue;
    }
    destinations.push({ x: nx, y: ny });
  }

  // Head-on collisions: two players entering the same cell both die.
  const claimMap = {};
  const teamHits = state.teams ? [] : null;
  for (let i = 0; i < destinations.length; i++) {
    const dst = destinations[i];
    if (!dst) continue;
    const key = dst.y * state.width + dst.x;
    if (teamHits) {
      const group = claimMap[key] || (claimMap[key] = []);
      for (const rival of group) {
        if (!allies(state, rival, i)) teamHits.push([i, rival]);
      }
      group.push(i);
      continue;
    }
    if (claimMap[key] !== undefined) {
      eliminate(state, i, claimMap[key], 'head-on');
      eliminate(state, claimMap[key], i, 'head-on');
      destinations[i] = null;
      destinations[claimMap[key]] = null;
    } else {
      claimMap[key] = i;
    }
  }
  if (teamHits) for (const [a, b] of teamHits) {
    eliminate(state, a, b, 'head-on');
    eliminate(state, b, a, 'head-on');
  }

  for (let i = 0; i < state.players.length; i++) {
    const p = state.players[i];
    const dst = destinations[i];
    if (!p.alive || !dst) continue;
    const c = dst.y * state.width + dst.x;
    cutTrails(state, i, c, 'trail-cut');
    p.x = dst.x; p.y = dst.y;
    if (safeLand(state, i, state.cells[c])) {
      if (p.trail.length > 0) resolveClaim(state, i);
      p.outside = false;
    } else {
      p.outside = true;
      if (state.teams) {
        if (!ownsTrailCell(state, i, c)) p.trail.push(c);
        state.trailMask[c] |= 1 << i;
        if (state.trailOf[c] === 0) state.trailOf[c] = i + 1;
      } else {
        state.trailOf[c] = i + 1;
        p.trail.push(c);
      }
    }
  }

  if (state.respawn) respawnPlayers(state);

  // Terminal checks.
  const alive = state.players.filter((p) => p.alive);
  const sweepShare = shareOwners(state).find((s) => s.cells >= openCells(state));
  if (sweepShare) {
    // One color owns every cell: the round is over at once.
    endGame(state, 'sweep', state.teams ? sweepShare.team : undefined, sweepShare.id);
  } else if (state.teams) {
    const aliveColors = new Set(state.players.filter((p) => p.alive || p.respawnAt != null).map((p) => p.team));
    if (aliveColors.size <= 1) endGame(state, 'elimination');
    else if (state.areaGoal > 0) {
      const areas = [0, 0];
      for (const p of state.players) areas[p.team] += p.area;
      if (Math.max(...areas) >= state.areaGoal) {
        const winnerTeam = areas[0] === areas[1] ? undefined : areas[0] > areas[1] ? 0 : 1;
        endGame(state, 'area-goal', winnerTeam);
      }
    }
    if (state.tick >= state.maxTicks) endGame(state, 'time');
  } else if (state.players.length > 1 && alive.length <= 1) {
    endGame(state, 'elimination');
  } else if (state.players.length === 1 && alive.length === 0) {
    endGame(state, 'elimination');
  } else if (state.areaGoal > 0) {
    const champ = state.players.find((p) => p.alive && p.area >= state.areaGoal);
    if (champ) endGame(state, 'area-goal');
    else if (state.tick >= state.maxTicks) endGame(state, 'time');
  } else if (state.tick >= state.maxTicks) {
    endGame(state, 'time');
  }

  if (state.tick % 60 === 0 || state.phase === PHASE.ENDED) {
    state.hashes.push({ tick: state.tick, hash: hashState(state) });
  }
  return state;
}

// Each color's hold on the board: one entry per player (free-for-all) or per
// team color (team rounds), derived from the cells so it needs no saved field.
/** Cells that can be owned (the board less its rocks). */
export function openCells(state) {
  return state.width * state.height - (state.rocks ? state.rocks.reduce((a, v) => a + v, 0) : 0);
}

export function shareOwners(state) {
  const total = openCells(state);
  const out = [];
  if (state.teams) {
    for (const team of [0, 1]) {
      const members = state.players.filter((p) => p.team === team);
      if (!members.length) continue;
      const cells = members.reduce((a, p) => a + p.area, 0);
      out.push({ id: members[0].id, team, cells, percent: Math.floor(cells * 100 / total) });
    }
  } else {
    for (const p of state.players) {
      out.push({ id: p.id, team: undefined, cells: p.area, percent: Math.floor(p.area * 100 / total) });
    }
  }
  return out;
}

export function scoreOf(state, idx) {
  const p = state.players[idx];
  return { area: p.area, eliminations: p.eliminations, total: p.area + p.eliminations * 50 };
}

// Tie-break order: primary objective, fewer invalid actions, lower elapsed
// ticks, then stable player id.
export function rankPlayers(state) {
  const order = state.players.map((p, i) => i);
  order.sort((a, b) => {
    const sa = scoreOf(state, a), sb = scoreOf(state, b);
    if (sb.total !== sa.total) return sb.total - sa.total;
    const pa = state.players[a], pb = state.players[b];
    if (pa.invalidActions !== pb.invalidActions) return pa.invalidActions - pb.invalidActions;
    const ea = state.eliminatedOrder.findIndex((e) => e.playerId === pa.id);
    const eb = state.eliminatedOrder.findIndex((e) => e.playerId === pb.id);
    if (ea !== eb) return (ea === -1 ? -1 : ea) - (eb === -1 ? -1 : eb);
    return pa.id < pb.id ? -1 : 1;
  });
  return order;
}

function endGame(state, reason, winnerTeam, sweeper) {
  if (state.phase === PHASE.ENDED) return;
  state.phase = PHASE.ENDED;
  state.reason = reason;
  if (reason === 'sweep') {
    // The owner of every cell; for a team, its best-ranked member.
    const best = state.teams ? rankPlayers(state).map((i) => state.players[i]).find((p) => p.team === winnerTeam) : null;
    state.winner = best ? best.id : sweeper;
    return;
  }
  if (state.teams) {
    const active = state.players.find((p) => p.alive);
    if (reason === 'elimination') winnerTeam = active ? active.team : -1;
    if (winnerTeam == null) {
      const scores = [0, 0];
      state.players.forEach((p, i) => { scores[p.team] += scoreOf(state, i).total; });
      winnerTeam = scores[0] === scores[1] ? -1 : scores[0] > scores[1] ? 0 : 1;
    }
    const winner = rankPlayers(state).map((i) => state.players[i])
      .find((p) => p.team === winnerTeam && (reason !== 'elimination' || p.alive));
    state.winner = winner ? winner.id : null;
    return;
  }
  if (reason === 'elimination') {
    const alive = state.players.filter((p) => p.alive);
    state.winner = alive.length === 1 ? alive[0].id : null;
  } else {
    const rank = rankPlayers(state);
    state.winner = rank.length ? state.players[rank[0]].id : null;
  }
}

// ---------------------------------------------------------------- bots
function botDecide(state, idx) {
  if (state.tick < BOT_GRACE_TICKS) return; // rivals stay home for the first two seconds
  const p = state.players[idx];
  const rng = mulberry32((state.seed ^ (state.tick * 0x9e3779b9) ^ (idx * 0x85ebca6b)) >>> 0);
  const me = idx + 1;
  const legal = legalDirections(state, idx);
  if (!legal.length) return;

  let best = null;
  if (p.outside && p.trail.length > 4 + Math.floor(rng() * 8)) {
    // Head home: pick the direction reducing distance to own territory.
    let bestDist = Infinity;
    for (const name of legal) {
      const d = DIRS[name];
      const nx = p.x + d.x, ny = p.y + d.y;
      let dist = Infinity;
      for (let r = 0; r < 9; r++) {
        const tx = nx + d.x * r, ty = ny + d.y * r;
        if (safeLand(state, idx, cellAt(state, tx, ty))) { dist = r; break; }
        if (cellAt(state, tx, ty) === -1) break;
      }
      if (dist < bestDist) { bestDist = dist; best = name; }
    }
  }
  if (!best) {
    // Wander: avoid walls and own trail; sometimes strike at a rival trail.
    const safe = legal.filter((name) => {
      const d = DIRS[name];
      const t = trailAt(state, p.x + d.x, p.y + d.y);
      return t !== me;
    });
    const pool = safe.length ? safe : legal;
    best = pool[Math.floor(rng() * pool.length)];
    if (rng() < 0.3) {
      for (const name of pool) {
        const d = DIRS[name];
        const t = trailAt(state, p.x + d.x, p.y + d.y);
        if (t > 0 && t !== me && !allies(state, idx, t - 1)) { best = name; break; }
      }
    }
  }
  if (best && best !== p.dir) {
    applyCommand(state, { cmdId: 'bot-' + idx + '-' + state.tick, playerId: p.id, type: 'dir', dir: best, tick: state.tick });
  }
}

// ---------------------------------------------------------------- serialization
export function serialize(state) {
  return JSON.stringify({
    version: state.version, seed: state.seed, width: state.width, height: state.height,
    maxTicks: state.maxTicks, areaGoal: state.areaGoal, tick: state.tick,
    phase: state.phase, reason: state.reason, winner: state.winner,
    cells: state.cells, trailOf: state.trailOf,
    players: state.players.map((p) => ({ ...p, trail: p.trail.slice() })),
    commands: state.commands, hashes: state.hashes,
    initialHash: state.initialHash, eliminatedOrder: state.eliminatedOrder,
    ...(state.teams ? { teams: true, ...(state.respawn ? { respawn: true } : {}), trailMask: state.trailMask } : {}),
    ...(state.rocks ? { rocks: state.rocks } : {}),
    picking: !!state.picking, calls: state.calls || [],
  });
}

export function deserialize(json) {
  const s = JSON.parse(json);
  if (s.version !== RULES_VERSION) {
    // migration hook: only version 1 exists; unknown versions are rejected
    throw new Error('unsupported-save-version:' + s.version);
  }
  s.calls = s.calls || [];
  return s;
}

export function hashState(state) {
  let s = state.tick + '|' + state.width + 'x' + state.height + '|';
  for (const p of state.players) {
    s += p.id + ':' + p.x + ',' + p.y + ':' + p.dir + ':' + (p.alive ? 1 : 0) + ':' + p.area + ':' + p.eliminations + ':' + p.invalidActions + ';';
  }
  // Pack owner+trail grids compactly.
  let run = 0, prev = -1;
  const enc = [];
  for (let i = 0; i < state.cells.length; i++) {
    const v = state.cells[i] * 16 + state.trailOf[i];
    if (v === prev) { run++; } else { if (prev >= 0) enc.push(prev + 'x' + run); prev = v; run = 1; }
  }
  if (prev >= 0) enc.push(prev + 'x' + run);
  return fnv1a(s + enc.join(',') + (state.teams ? '|' + state.players.map((p) => p.team).join('') + '|' + state.trailMask.join(',') : '') +
    (state.respawn ? '|r' + state.players.map((p) => p.respawnAt == null ? '-' : p.respawnAt).join(',') : '') + (state.picking ? '|pick' : ''));
}

// Replay envelope: re-run seed + ordered commands, verify hashes.
export function replay(envelope) {
  if (envelope.schemaVersion !== 1) return { ok: false, reason: 'bad-schema' };
  const state = createGame(envelope.config);
  initHash(state);
  if (state.initialHash !== envelope.initialHash) return { ok: false, reason: 'initial-hash-mismatch' };
  const byTick = {};
  for (const c of envelope.commands) {
    // Bot commands are regenerated deterministically inside step(); only
    // replay commands issued by non-bot players.
    const p = state.players.find((pl) => pl.id === c.playerId);
    if ((p && p.isBot) || c.type === 'start') continue;
    (byTick[c.tick] = byTick[c.tick] || []).push(c);
  }
  if (state.picking) {
    for (const c of envelope.commands) if (c.type === 'start') applyCommand(state, c);
    beginRound(state);
  }
  while (state.phase === PHASE.ACTIVE && state.tick < state.maxTicks + 5) {
    const cmds = byTick[state.tick] || [];
    for (const c of cmds) applyCommand(state, c);
    step(state);
  }
  const okHashes = envelope.hashes.every((h, i) => state.hashes[i] && state.hashes[i].hash === h.hash && state.hashes[i].tick === h.tick);
  const terminal = state.phase === PHASE.ENDED && state.reason === envelope.terminal.reason && state.winner === envelope.terminal.winner;
  return { ok: okHashes && terminal, state: state, reason: okHashes ? (terminal ? null : 'terminal-mismatch') : 'hash-mismatch' };
}

export function makeEnvelope(state, config) {
  return {
    schemaVersion: 1,
    rulesVersion: RULES_VERSION,
    seed: state.seed,
    initialHash: state.initialHash,
    createdTick: state.tick,
    config: config,
    commands: state.commands.slice(),
    hashes: state.hashes.slice(),
    terminal: { reason: state.reason, winner: state.winner },
  };
}
