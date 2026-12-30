"use strict";

const { tileAt } = require("./map");
const { stepEffort } = require("./physics");

// A* pathfinding on grid with 8-direction movement.
// Returns array of {x,y} from start (excluded) to goal (included), or null if no path.
//
// Implementation notes:
// - Uses a binary min-heap on f-score so node selection is O(log n) instead of O(n).
//   The previous version did a linear scan of the entire open set every iteration,
//   which blew up to billions of ops when the goal was unreachable on a 100k-tile map
//   and froze the entire Node event loop.
// - Iteration budget is bounded by the heuristic distance, never by full map area.
//   Unreachable targets bail in milliseconds instead of stalling the tick loop.
// - Uses typed arrays for came/gScore/closed: tight memory + fast index access.

const NEIGH8 = [
  [1, 0], [-1, 0], [0, 1], [0, -1],
  [1, 1], [1, -1], [-1, 1], [-1, -1],
];

// Scratch buffers shared across calls (server is single-threaded). On the ×5
// map (504k tiles) allocating fresh came/gScore/closed per call meant ~4.5MB
// of garbage per findPath — with dozens of calls per tick that caused periodic
// GC freezes ("simulation stutters"). Generation stamps avoid even clearing:
// a slot is only valid when its stamp matches the current generation.
let _scr = null, _scrN = 0, _scrGen = 0;
function getScratch(N) {
  if (!_scr || _scrN !== N) {
    _scr = {
      came: new Int32Array(N),
      g: new Float32Array(N),
      stamp: new Int32Array(N),       // generation when g/came were written
      closedStamp: new Int32Array(N), // generation when closed
    };
    _scrN = N;
    _scrGen = 0;
  }
  _scrGen++;
  return _scr;
}

function findPath(map, start, goal, opts = {}) {
  if (!start || !goal) return null;
  if (start.x === goal.x && start.y === goal.y) return [];
  const w = map.width, h = map.height;
  if (start.x < 0 || start.x >= w || start.y < 0 || start.y >= h) return null;
  if (goal.x < 0 || goal.x >= w || goal.y < 0 || goal.y >= h) return null;

  const N = w * h;
  const scr = getScratch(N);
  const gen = _scrGen;
  const came = scr.came, gScore = scr.g, gStamp = scr.stamp, closedStamp = scr.closedStamp;
  const gAt = (k) => gStamp[k] === gen ? gScore[k] : Infinity;
  const isClosed = (k) => closedStamp[k] === gen;

  // Binary min-heap of {key, f}. Stale entries (f-value out of date) are skipped on pop
  // by checking closed[key] — cheaper than supporting decrease-key.
  const heap = [];
  function heapPush(key, f) {
    heap.push({ key, f });
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].f <= heap[i].f) break;
      const tmp = heap[p]; heap[p] = heap[i]; heap[i] = tmp;
      i = p;
    }
  }
  function heapPop() {
    if (heap.length === 0) return null;
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      const n = heap.length;
      while (true) {
        const l = i * 2 + 1, r = i * 2 + 2;
        let best = i;
        if (l < n && heap[l].f < heap[best].f) best = l;
        if (r < n && heap[r].f < heap[best].f) best = r;
        if (best === i) break;
        const tmp = heap[i]; heap[i] = heap[best]; heap[best] = tmp;
        i = best;
      }
    }
    return top;
  }

  const startKey = start.y * w + start.x;
  const goalKey = goal.y * w + goal.x;
  gScore[startKey] = 0;
  gStamp[startKey] = gen;
  came[startKey] = -1;
  heapPush(startKey, heuristic(start.x, start.y, goal.x, goal.y));

  // Budget: scaled by heuristic distance, hard-capped by map area. A path that needs
  // more than ~80x its straight-line length is almost certainly unreachable; bailing
  // here costs ms instead of seconds.
  const h0 = heuristic(start.x, start.y, goal.x, goal.y);
  // 전장(높이 있는 작은 지도)은 끝까지 찾는다 — 비탈 때문에 어림값이 크게 빗나가서,
  // 한도를 두면 닿을 수 있는 곳인데도 이동 명령이 조용히 무시된다.
  const maxIter = map.elev ? N : Math.min(N, Math.max(2000, Math.floor(h0 * 80)));
  let iter = 0;

  while (heap.length > 0) {
    if (!map.elev && iter++ >= maxIter) return null;
    const cur = heapPop();
    if (isClosed(cur.key)) continue; // stale heap entry
    if (map.elev && iter++ >= maxIter) return null;
    closedStamp[cur.key] = gen;

    if (cur.key === goalKey) {
      const path = [];
      let k = cur.key;
      while (came[k] !== -1) {
        const cx = k % w;
        const cy = (k - cx) / w;
        path.unshift({ x: cx, y: cy });
        k = came[k];
      }
      return path;
    }

    const cx = cur.key % w;
    const cy = (cur.key - cx) / w;
    const cg = gAt(cur.key);

    for (let i = 0; i < 8; i++) {
      const dx = NEIGH8[i][0], dy = NEIGH8[i][1];
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const nKey = ny * w + nx;
      if (isClosed(nKey)) continue;
      const t = tileAt(map, nx, ny);
      if (!t) continue;
      let stepCost = t.moveCost * ((dx !== 0 && dy !== 0) ? 1.41421 : 1.0);
      if (map.elev) {              // 비탈길은 평면보다 길다 — 오르내린 높이까지 거리로 친다
        stepCost = stepEffort(map, cx, cy, nx, ny, t.moveCost);
      }
      if (!isFinite(stepCost)) continue;
      // Danger-aware routing (2026-05): opts.avoid = [{x, y, r, cost}] zones.
      // Tiles inside a zone get an additive penalty so the route bends around
      // superior enemy forces instead of marching straight into them. The
      // penalty is finite — if there's no other way through, we still go.
      if (opts.avoid) {
        for (let k = 0; k < opts.avoid.length; k++) {
          const av = opts.avoid[k];
          const adx = nx - av.x, ady = ny - av.y;
          const acheby = (adx < 0 ? -adx : adx) > (ady < 0 ? -ady : ady)
            ? (adx < 0 ? -adx : adx) : (ady < 0 ? -ady : ady);
          if (acheby <= av.r) stepCost += av.cost;
        }
      }
      const tentative = cg + stepCost;
      if (tentative < gAt(nKey)) {
        came[nKey] = cur.key;
        gScore[nKey] = tentative;
        gStamp[nKey] = gen;
        heapPush(nKey, tentative + heuristic(nx, ny, goal.x, goal.y));
      }
    }
  }
  return null;
}

function heuristic(ax, ay, bx, by) {
  const dx = Math.abs(ax - bx), dy = Math.abs(ay - by);
  return Math.max(dx, dy) + 0.41 * Math.min(dx, dy);
}

module.exports = { findPath };
