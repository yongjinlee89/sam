"use strict";

const { tileAt } = require("./map");

// Supply: each army carries N days of rations. A working supply line from any friendly
// "supply node" (home city, allied city, supply depot) refills slowly while connected.
// Connection check: BFS from each friendly node along non-enemy-controlled tiles.
//
// 2026-06 perf rewrite (the "simulation stutters" fix):
//  - The old isInterdicted() scanned every enemy army (and for each hit, every
//    friendly army) PER BFS TILE — 48k tiles × 60 armies ≈ millions of ops per
//    trace, and all armies traced in the same daily tick. Now interdiction is
//    precomputed as a sparse per-faction stamp map (9 tiles around each army),
//    making the per-tile check two Map lookups. Cached per faction per sim-day.
//  - BFS scratch arrays (visited/prev, ~2.5MB each on the ×5 map) are reused
//    across calls with generation stamps instead of reallocated.

let _scr = null, _scrN = 0, _gen = 0;
function getScratch(N) {
  if (!_scr || _scrN !== N) {
    _scr = { stamp: new Int32Array(N), prev: new Int32Array(N) };
    _scrN = N;
    _gen = 0;
  }
  _gen++;
  return _scr;
}

// Sparse interdiction map for one faction: tileKey → true when an enemy army
// projects control there (3×3) and no sufficiently strong friendly army (3×3,
// strength ≥ 50% of the strongest enemy claim) covers the same tile.
// Cached on game._interdictCache = { day, byFaction: Map<ownerId, Map> }.
function interdictionMapFor(game, ownerId) {
  const cache = game._interdictCache;
  if (cache && cache.day === game.day) {
    const hit = cache.byFaction.get(ownerId);
    if (hit) return hit;
  }
  if (!cache || cache.day !== game.day) {
    game._interdictCache = { day: game.day, byFaction: new Map() };
  }
  const w = game.map.width;
  const enemyClaim = new Map();    // tileKey → max enemy strength projecting here
  const friendCover = new Map();   // tileKey → max friendly strength covering here
  for (const a of game.armies) {
    if (!a.alive) continue;
    // 우방(휴전/동맹) 부대는 보급선을 끊지 않는다 — 오히려 회랑을 함께 덮는다.
    const friendly = a.ownerId === ownerId
      || (typeof game.isHostile === "function" && !game.isHostile(ownerId, a.ownerId));
    const target = friendly ? friendCover : enemyClaim;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const k = (a.y + dy) * w + (a.x + dx);
        const cur = target.get(k);
        if (cur === undefined || a.strength > cur) target.set(k, a.strength);
      }
    }
  }
  const blocked = new Map();
  for (const [k, eStr] of enemyClaim) {
    const f = friendCover.get(k) || 0;
    if (f < eStr * 0.5) blocked.set(k, true);
  }
  game._interdictCache.byFaction.set(ownerId, blocked);
  return blocked;
}

// BFS to find a path from army position to nearest friendly supply node.
// Returns { connected, path, length, interdicted: boolean }.
function traceSupply(game, army) {
  const map = game.map;
  const w = map.width, h = map.height;
  const supplyNodes = game.supplyNodes.filter((n) => n.ownerId === army.ownerId);
  if (supplyNodes.length === 0) return { connected: false, path: [], length: 0, interdicted: false };

  const blocked = interdictionMapFor(game, army.ownerId);
  const N = w * h;
  const scr = getScratch(N);
  const gen = _gen;
  const stamp = scr.stamp, prev = scr.prev;

  const queue = [];
  for (const n of supplyNodes) {
    const k = n.y * w + n.x;
    if (stamp[k] === gen) continue;
    stamp[k] = gen;
    prev[k] = -1;
    queue.push(k);
  }

  const targetKey = army.y * w + army.x;
  const neigh = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const maxVisited = Math.min(N, 48000);
  let visitedCount = queue.length;

  let found = false;
  let head = 0;
  while (head < queue.length) {
    if (visitedCount >= maxVisited) break;
    const k = queue[head++];
    if (k === targetKey) { found = true; break; }
    const cx = k % w, cy = (k - cx) / w;
    for (const [dx, dy] of neigh) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const nk = ny * w + nx;
      if (stamp[nk] === gen) continue;
      const t = tileAt(map, nx, ny);
      if (!t) continue;
      // Mountains don't carry supply.
      if (t.id === "mountain") continue;
      // Interdicted by enemy? (two Map lookups, precomputed above)
      if (blocked.has(nk)) continue;
      stamp[nk] = gen;
      prev[nk] = k;
      queue.push(nk);
      visitedCount++;
    }
  }

  if (!found) {
    // Blocked specifically by interdiction? Retry ignoring it (cheap now).
    const interdicted = traceIgnoringInterdiction(game, army, supplyNodes);
    return { connected: false, path: [], length: 0, interdicted };
  }

  // Reconstruct path.
  const path = [];
  let cur = targetKey;
  while (cur !== -1) {
    const cx = cur % w, cy = (cur - cx) / w;
    path.unshift({ x: cx, y: cy });
    cur = prev[cur];
  }
  return { connected: true, path, length: path.length, interdicted: false };
}

function traceIgnoringInterdiction(game, army, supplyNodes) {
  const map = game.map;
  const w = map.width, h = map.height;
  const N = w * h;
  const scr = getScratch(N);
  const gen = _gen;
  const stamp = scr.stamp;
  const queue = [];
  for (const n of supplyNodes) {
    const k = n.y * w + n.x;
    if (stamp[k] === gen) continue;
    stamp[k] = gen;
    queue.push(k);
  }
  const targetKey = army.y * w + army.x;
  const neigh = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const maxVisited = Math.min(N, 48000);
  let visitedCount = queue.length;
  let head = 0;
  while (head < queue.length) {
    if (visitedCount >= maxVisited) break;
    const k = queue[head++];
    if (k === targetKey) return true;
    const cx = k % w, cy = (k - cx) / w;
    for (const [dx, dy] of neigh) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const nk = ny * w + nx;
      if (stamp[nk] === gen) continue;
      const t = tileAt(map, nx, ny);
      if (!t || t.id === "mountain") continue;
      stamp[nk] = gen;
      queue.push(nk);
      visitedCount++;
    }
  }
  return false;
}

module.exports = { traceSupply };
