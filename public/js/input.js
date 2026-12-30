"use strict";

(function () {
const state = window.SAM;
const canvas = document.getElementById("canvas");

// === RTS 조작 체계 (2026-12 전투 개편) ========================================
//  - 좌클릭: 선택 (부대/도시).  좌드래그: 선택 상자 — 내 부대를 묶어서 선택.
//  - 우클릭: 선택 부대(들) 즉시 명령 — 적이면 공격, 아니면 이동. 진형 오프셋 유지.
//  - 우드래그/중드래그: 화면 이동(팬).  휠: 줌.
//  - 터치: 한 손가락 팬 + 탭 선택, 두 손가락 핀치줌, 더블탭 이동 (기존 유지).

let leftDown = null;    // { x, y } 좌버튼 누른 지점
let panDrag = null;     // { x, y, camX, camY } 우/중버튼 팬
let panMoved = false;

canvas.addEventListener("contextmenu", (e) => e.preventDefault());

canvas.addEventListener("mousedown", (e) => {
  if (e.button === 0) {
    leftDown = { x: e.clientX, y: e.clientY };
    state.dragBox = null;
  } else {
    panDrag = { x: e.clientX, y: e.clientY, camX: state.camera.x, camY: state.camera.y };
    panMoved = false;
  }
});

// 화면에서 (dx, dy)px 끌면 지면으로 몇 타일인가. 3D 는 원근·기울기·시점 회전을 반영한다.
function panDelta(dx, dy) {
  if (state.use3D && state.panDelta3D) return state.panDelta3D(dx, dy);
  return { x: dx / state.camera.zoom, y: dy / state.camera.zoom };
}

// 키보드: Q/E 시점 회전, WASD·방향키 화면 이동. (산에 가린 협곡을 돌려 볼 수 있다)
const keys = new Set();
const CAM_KEYS = { KeyQ: 1, KeyE: 1, KeyW: 1, KeyA: 1, KeyS: 1, KeyD: 1, ArrowUp: 1, ArrowDown: 1, ArrowLeft: 1, ArrowRight: 1 };
window.addEventListener("keydown", (e) => {
  if (!CAM_KEYS[e.code] || e.ctrlKey || e.metaKey || e.altKey || !state.gameView) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || "")) return;
  e.preventDefault();
  if (!keys.size) { keyT = performance.now(); requestAnimationFrame(keyStep); }
  keys.add(e.code);
});
window.addEventListener("keyup", (e) => keys.delete(e.code));
window.addEventListener("blur", () => keys.clear());
let keyT = 0;
function keyStep(now) {
  if (!keys.size) return;
  const dt = Math.max(0, Math.min(0.1, (now - keyT) / 1000)); keyT = now;
  const on = (a, b) => (keys.has(a) || (b && keys.has(b)) ? 1 : 0);
  if (state.use3D) state.camera.yaw = (state.camera.yaw || 0) + (on("KeyE") - on("KeyQ")) * dt * 1.6;
  const dx = on("KeyD", "ArrowRight") - on("KeyA", "ArrowLeft"), dy = on("KeyS", "ArrowDown") - on("KeyW", "ArrowUp");
  if (dx || dy) { const d = panDelta(dx * 700 * dt, dy * 700 * dt); state.camera.x += d.x; state.camera.y += d.y; }
  requestAnimationFrame(keyStep);
}

// move/up 은 window 에서 받는다: 드래그 도중 포인터가 HUD 위를 지나거나 캔버스를
// 잠깐 벗어나도 클릭·선택 상자가 끊기지 않게.
window.addEventListener("mousemove", (e) => {
  if (e.target !== canvas && !leftDown && !panDrag) { state.cursorPx = null; return; }
  state.cursorPx = { x: e.clientX, y: e.clientY };
  // 버튼을 창 밖에서 뗀 경우 정리.
  if (e.buttons === 0 && (leftDown || panDrag)) { leftDown = null; panDrag = null; state.dragBox = null; }
  state.cursorTile = state.screenToTile(e.clientX, e.clientY);
  state.cursorTile.x = Math.round(state.cursorTile.x);
  state.cursorTile.y = Math.round(state.cursorTile.y);
  if (leftDown) {
    const dx = e.clientX - leftDown.x, dy = e.clientY - leftDown.y;
    if (state.dragBox || Math.abs(dx) + Math.abs(dy) > 6) {
      state.dragBox = {
        x0: Math.min(leftDown.x, e.clientX), y0: Math.min(leftDown.y, e.clientY),
        x1: Math.max(leftDown.x, e.clientX), y1: Math.max(leftDown.y, e.clientY),
      };
    }
  }
  if (panDrag) {
    const dx = e.clientX - panDrag.x, dy = e.clientY - panDrag.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) panMoved = true;
    const d = panDelta(dx, dy);
    state.camera.x = panDrag.camX - d.x;
    state.camera.y = panDrag.camY - d.y;
  }
});

window.addEventListener("mouseup", (e) => {
  if (e.button === 0 && leftDown) {
    if (state.dragBox) finishBoxSelect();
    else handleClick(e.clientX, e.clientY);
    leftDown = null;
    state.dragBox = null;
  } else if (panDrag) {
    if (!panMoved) handleContextOrder(e.clientX, e.clientY);
    panDrag = null;
  }
});
window.addEventListener("blur", () => {
  leftDown = null; panDrag = null; state.dragBox = null;
});

// 화면에 실제로 보이는 부대 위치 (3D 는 겹친 대열을 밀어내 그린다).
function xy(p) { return { x: p.x, y: p.y }; }
function posOf(a) { return (state.use3D && state.armyRenderPos && state.armyRenderPos(a.id)) || a; }
function distTo(a, tile) { const p = posOf(a); return Math.hypot(p.x - tile.x, p.y - tile.y); }

// 표식(병력 라벨) 위를 눌렀는가 — 눈에 보이는 것을 누르면 그것이 잡혀야 한다.
function labelAt(sx, sy, filter) {
  const rects = state.labelRects || [];
  for (let i = rects.length - 1; i >= 0; i--) {
    const r = rects[i];
    if (sx >= r.x0 && sx <= r.x1 && sy >= r.y0 && sy <= r.y1 && filter(r)) return r;
  }
  return null;
}

canvas.addEventListener("dblclick", (e) => {
  // Double-click empty area issues a move for selected unit(s).
  // 부대를 두 번 누른 것은 선택이지 이동 명령이 아니다.
  if (labelAt(e.clientX, e.clientY, (r) => r.ownerId === state.you)) return;
  const tile = state.screenToTile(e.clientX, e.clientY);
  const own = state.gameView && state.gameView.armies.some((a) =>
    a.ownerId === state.you && distTo(a, tile) <= (a.footprint || 1) + 0.9);
  if (own) return;
  issueGroupMoveOrAttack(tile, false);
});

canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  const before = state.screenToTile(e.clientX, e.clientY);
  state.camera.zoom = Math.max(6, Math.min(state.use3D ? 420 : 96, state.camera.zoom * (e.deltaY < 0 ? 1.12 : 0.9)));
  const after = state.screenToTile(e.clientX, e.clientY);
  state.camera.x += before.x - after.x;
  state.camera.y += before.y - after.y;
}, { passive: false });

// === 집단 선택/명령 ===========================================================

// 현재 명령 대상 부대 id 목록 (그룹 우선, 없으면 단일 선택).
function selectedArmyIds() {
  if (!state.gameView) return [];
  const mine = (id) => {
    const a = state.gameView.armies.find((x) => x.id === id);
    return a && a.ownerId === state.you ? a : null;
  };
  const ids = [];
  if (state.selectedGroup && state.selectedGroup.length) {
    for (const id of state.selectedGroup) if (mine(id)) ids.push(id);
  } else if (state.selected && state.selected.kind === "army" && mine(state.selected.id)) {
    ids.push(state.selected.id);
  }
  return ids;
}

function finishBoxSelect() {
  if (!state.gameView) return;
  const b = state.dragBox;
  const picked = [];
  for (const a of state.gameView.armies) {
    if (a.ownerId !== state.you) continue;
    const ap = posOf(a), s = state.tileToScreen(ap.x, ap.y);
    if (s.x >= b.x0 - 4 && s.x <= b.x1 + 4 && s.y >= b.y0 - 4 && s.y <= b.y1 + 4) picked.push(a.id);
  }
  if (picked.length === 0) {
    state.selected = null;
    state.selectedGroup = null;
  } else if (picked.length === 1) {
    state.selected = { kind: "army", id: picked[0] };
    state.selectedGroup = null;
  } else {
    state.selectedGroup = picked;
    state.selected = { kind: "army", id: picked[0] };
    state.toast && state.toast(picked.length + "개 부대 선택 — 우클릭으로 이동/공격");
  }
  hideStackPicker();
  window.SAM.updateUI && window.SAM.updateUI();
}

// 우클릭 즉시 명령: 적 부대/적 도시 → 공격, 그 외 → 진형 오프셋 유지 이동.
function handleContextOrder(sx, sy) {
  if (!state.gameView) return;
  const lab = labelAt(sx, sy, (r) => r.ownerId !== state.you);
  const foe = lab && state.gameView.armies.find((a) => a.id === lab.id);
  const tile = foe ? { ...xy(posOf(foe)) } : state.screenToTile(sx, sy);
  issueGroupMoveOrAttack(tile, true);
}

function issueGroupMoveOrAttack(tile, allowAttack) {
  const ids = selectedArmyIds();
  if (!ids.length) return;
  const v = state.gameView;

  // 1) 적 부대 타격? (관대한 footprint 히트)
  let bestA = null, bestD = Infinity;
  if (allowAttack) {
    for (const a of v.armies) {
      if (a.ownerId === state.you) continue;
      const d = distTo(a, tile);
      const hit = Math.max(2.0, (a.footprint || 1) + 0.9);
      if (d <= hit && d < bestD) { bestD = d; bestA = a; }
    }
  }
  if (bestA) {
    for (const id of ids) {
      state.sendOrder({ type: "attack", armyId: id, targetArmyId: bestA.id, x: bestA.x, y: bestA.y });
    }
    flashOrderMarker(bestA.x, bestA.y, true);
    return;
  }

  // 2) 도시? 내 도시 = 입성 이동, 남의 도시 = 공격.
  let bestC = null, bestCD = Infinity;
  for (const c of v.cities) {
    const d = Math.hypot(c.x - tile.x, c.y - tile.y);
    if (d <= 2.0 && d < bestCD) { bestCD = d; bestC = c; }
  }
  if (bestC && bestC.ownerId !== state.you && allowAttack) {
    for (const id of ids) {
      state.sendOrder({ type: "attack", armyId: id, x: bestC.x, y: bestC.y });
    }
    flashOrderMarker(bestC.x, bestC.y, true);
    return;
  }
  if (bestC && bestC.ownerId === state.you) {
    for (const id of ids) {
      state.sendOrder({ type: "move", armyId: id, x: bestC.x, y: bestC.y });
    }
    flashOrderMarker(bestC.x, bestC.y, false);
    return;
  }

  // 3) 지형 이동 — 그룹이면 상대 위치(진형)를 유지한 채 평행이동.
  const armies = ids.map((id) => v.armies.find((a) => a.id === id)).filter(Boolean);
  if (!armies.length) return;
  let cx = 0, cy = 0;
  for (const a of armies) { cx += a.x; cy += a.y; }
  cx /= armies.length; cy /= armies.length;
  let maxd = 0;
  for (const a of armies) maxd = Math.max(maxd, Math.hypot(a.x - cx, a.y - cy));
  const k = maxd > 5 ? 5 / maxd : 1; // 너무 흩어져 있으면 좁혀서 집결
  const mw = v.map.width, mh = v.map.height;
  for (const a of armies) {
    const gx = Math.max(1, Math.min(mw - 2, Math.round(tile.x + (a.x - cx) * k)));
    const gy = Math.max(1, Math.min(mh - 2, Math.round(tile.y + (a.y - cy) * k)));
    state.sendOrder({ type: "move", armyId: a.id, x: gx, y: gy });
  }
  flashOrderMarker(tile.x, tile.y, false);
}

// 명령 지점 표시 (renderer 가 그린다).
function flashOrderMarker(x, y, attack) {
  state.orderMarker = { x, y, attack, until: Date.now() + 700 };
}

// ---- Touch ----
let touchPoints = new Map();
let pinchStartDist = 0;
let pinchStartZoom = 0;
let lastTap = 0;
let lastTapPos = null;
let dragStart = null;
let dragMoved = false;

canvas.addEventListener("touchstart", (e) => {
  e.preventDefault();
  for (const t of e.changedTouches) {
    touchPoints.set(t.identifier, { x: t.clientX, y: t.clientY, sx: t.clientX, sy: t.clientY });
  }
  if (touchPoints.size === 2) {
    const arr = [...touchPoints.values()];
    pinchStartDist = Math.hypot(arr[0].x - arr[1].x, arr[0].y - arr[1].y);
    pinchStartZoom = state.camera.zoom;
  } else if (touchPoints.size === 1) {
    const t = e.changedTouches[0];
    dragStart = { x: t.clientX, y: t.clientY, camX: state.camera.x, camY: state.camera.y };
    dragMoved = false;
  }
}, { passive: false });

canvas.addEventListener("touchmove", (e) => {
  e.preventDefault();
  for (const t of e.changedTouches) {
    if (touchPoints.has(t.identifier)) {
      const p = touchPoints.get(t.identifier);
      p.x = t.clientX; p.y = t.clientY;
    }
  }
  if (touchPoints.size === 2 && pinchStartDist > 0) {
    const arr = [...touchPoints.values()];
    const dist = Math.hypot(arr[0].x - arr[1].x, arr[0].y - arr[1].y);
    const ratio = dist / pinchStartDist;
    const cx = (arr[0].x + arr[1].x) / 2;
    const cy = (arr[0].y + arr[1].y) / 2;
    const before = state.screenToTile(cx, cy);
    state.camera.zoom = Math.max(6, Math.min(state.use3D ? 420 : 96, pinchStartZoom * ratio));
    const after = state.screenToTile(cx, cy);
    state.camera.x += before.x - after.x;
    state.camera.y += before.y - after.y;
  } else if (touchPoints.size === 1 && dragStart) {
    const t = [...touchPoints.values()][0];
    const dx = t.x - dragStart.x;
    const dy = t.y - dragStart.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) dragMoved = true;
    const d = panDelta(dx, dy);
    state.camera.x = dragStart.camX - d.x;
    state.camera.y = dragStart.camY - d.y;
  }
}, { passive: false });

canvas.addEventListener("touchend", (e) => {
  e.preventDefault();
  for (const t of e.changedTouches) {
    const p = touchPoints.get(t.identifier);
    if (p && touchPoints.size === 1 && !dragMoved) {
      // Single tap.
      const now = Date.now();
      const isDouble = lastTapPos
        && now - lastTap < 300
        && Math.hypot(t.clientX - lastTapPos.x, t.clientY - lastTapPos.y) < 30;
      if (isDouble && selectedArmyIds().length) {
        const tile = state.screenToTile(t.clientX, t.clientY);
        issueGroupMoveOrAttack(tile, true);
        lastTap = 0;
      } else {
        handleClick(t.clientX, t.clientY);
        lastTap = now;
        lastTapPos = { x: t.clientX, y: t.clientY };
      }
    }
    touchPoints.delete(t.identifier);
  }
  if (touchPoints.size < 2) pinchStartDist = 0;
}, { passive: false });

// ---- Click handler: select unit, or apply pending order ----
function handleClick(sx, sy) {
  if (!state.gameView) return;
  let tile = state.screenToTile(sx, sy);
  // 표적 지정 중이면 적 표식을 누른 것도 그 부대를 가리킨 것으로 본다.
  if (state.pendingOrder) {
    const lab = labelAt(sx, sy, (r) => r.ownerId !== state.you);
    const foe = lab && state.gameView.armies.find((a) => a.id === lab.id);
    if (foe && (state.pendingOrder === "tac:surround" || !String(state.pendingOrder).startsWith("tac:"))) tile = xy(posOf(foe));
  } else {
    const lab = labelAt(sx, sy, (r) => r.ownerId === state.you);
    const same = lab ? state.gameView.armies.filter((a) => a.ownerId === state.you && labelAt(sx, sy, (r) => r.id === a.id)) : [];
    if (same.length > 1) {            // 표식이 겹쳐 있으면 고르게 한다
      state.selectedGroup = null;
      showStackPicker(sx, sy, same);
      return;
    }
    if (lab) {
      state.selectedGroup = null;
      state.selected = { kind: "army", id: lab.id };
      hideStackPicker();
      window.SAM.updateUI && window.SAM.updateUI();
      return;
    }
  }
  const tx = Math.round(tile.x), ty = Math.round(tile.y);

  // 지략 장치(녹각·허수아비·군량고): 땅을 찍어 놓는다. 녹각은 남은 만큼 이어서 놓을 수 있다.
  if (typeof state.pendingOrder === "string" && state.pendingOrder.startsWith("tac:")) {
    const kind = state.pendingOrder.slice(4), tac = state.gameView.tac || {};
    state.sendOrder(kind === "surround" ? { type: "tactic", kind, armyIds: selectedArmyIds(), x: tx, y: ty } : { type: "tactic", kind, x: tx, y: ty });
    if (!(tac.deploy && kind !== "depot" && ((tac.left || {})[kind + "s"] || 0) > 1)) state.pendingOrder = null;
    window.SAM.updateUI && window.SAM.updateUI();
    return;
  }

  // Pending rally order: format "rally:<cityId>"
  if (typeof state.pendingOrder === "string" && state.pendingOrder.startsWith("rally:")) {
    const cityId = state.pendingOrder.slice("rally:".length);
    state.sendOrder({ type: "city:rally", cityId, x: tx, y: ty });
    state.pendingOrder = null;
    window.SAM.updateUI && window.SAM.updateUI();
    return;
  }

  // Pending army policy needing city target: "policy:guard" or "policy:siege"
  if (typeof state.pendingOrder === "string" && state.pendingOrder.startsWith("policy:")) {
    if (state.selected && state.selected.kind === "army") {
      const kind = state.pendingOrder.slice("policy:".length);
      const c = state.gameView.cities.find((cc) => Math.abs(cc.x - tile.x) < 0.6 && Math.abs(cc.y - tile.y) < 0.6);
      if (c) {
        if (kind === "guard" && c.ownerId !== state.you) {
          // Guard requires own city - silently ignore.
        } else {
          state.sendOrder({ type: "army:policy", armyId: state.selected.id, kind, cityId: c.id });
        }
      }
    }
    state.pendingOrder = null;
    window.SAM.updateUI && window.SAM.updateUI();
    return;
  }

  // 계략: "strat:<kind>". 매복은 타일, 나머지는 적 부대(병량 소각은 적 도시도 가능).
  if (typeof state.pendingOrder === "string" && state.pendingOrder.startsWith("strat:")) {
    const kind = state.pendingOrder.slice("strat:".length);
    state.pendingOrder = null;
    if (state.selected && state.selected.kind === "army") {
      const armyId = state.selected.id;
      if (kind === "ambush" || (kind === "fire" && state.gameView.fire)) {
        state.sendOrder({ type: "stratagem", kind, armyId, x: tx, y: ty });
      } else {
        // 공격 명령과 같은 관대한 히트 판정 — 부대 표식 근처를 누르면 잡힌다.
        let best = null, bestD = Infinity;
        for (const a of state.gameView.armies) {
          if (a.ownerId === state.you) continue;
          const d = distTo(a, tile);
          const hit = Math.max(2.0, (a.footprint || 1) + 0.9);
          if (d <= hit && d < bestD) { bestD = d; best = a; }
        }
        if (best) {
          state.sendOrder({ type: "stratagem", kind, armyId, targetArmyId: best.id });
        } else if (kind === "raid") {
          // 부대가 없으면 도시 창고를 노린 것으로 본다.
          let bestC = null, bestCD = Infinity;
          for (const c of state.gameView.cities) {
            if (c.ownerId === state.you || !c.ownerId) continue;
            const d = Math.hypot(c.x - tile.x, c.y - tile.y);
            if (d <= 2.5 && d < bestCD) { bestCD = d; bestC = c; }
          }
          if (bestC) state.sendOrder({ type: "stratagem", kind, armyId, x: bestC.x, y: bestC.y });
          else state.toast("적 부대나 적 도시를 지정하세요", true);
        } else {
          state.toast("적 부대를 지정하세요", true);
        }
      }
    }
    window.SAM.updateUI && window.SAM.updateUI();
    return;
  }

  // Other army-targeted orders (좌클릭 지정 모드 — 그룹에도 적용)
  if (state.pendingOrder) {
    const ids = selectedArmyIds();
    if ((state.pendingOrder === "move" || state.pendingOrder === "attack") && ids.length) {
      issueGroupMoveOrAttack(tile, state.pendingOrder === "attack");
      state.pendingOrder = null;
      window.SAM.updateUI && window.SAM.updateUI();
      return;
    }
    if (state.selected && state.selected.kind === "army") {
      const armyId = state.selected.id;
      if (state.pendingOrder === "spy") {
        state.sendOrder({ type: "spy", x: tx, y: ty });
      } else if (state.pendingOrder === "merge") {
        const target = state.gameView.armies.find((a) => a.ownerId === state.you && a.x === tx && a.y === ty && a.id !== armyId);
        if (target) state.sendOrder({ type: "merge", armyId, intoId: target.id });
      }
      state.pendingOrder = null;
      window.SAM.updateUI && window.SAM.updateUI();
      return;
    }
  }

  // Selection: priority — own army on tile > city on tile > nothing.
  // Hit radius scales with army footprint (big armies are visually big) and the
  // current zoom level (smaller zoom → wider tap target so phones are usable).
  const own = state.gameView.armies.filter((a) => a.ownerId === state.you);
  const minHitR = state.camera.zoom < 18 ? 2.6 : 2.0;
  const candidates = [];
  for (const a of own) {
    const d = distTo(a, tile);
    const fp = a.footprint || 1;
    const hit = Math.max(minHitR, fp + 0.9);
    if (d <= hit) candidates.push({ a, d });
  }
  state.selectedGroup = null;
  if (candidates.length > 1) {
    // Multiple own armies near the tap — show a chooser so the player can pick.
    candidates.sort((x, y) => x.d - y.d);
    showStackPicker(sx, sy, candidates.map((k) => k.a));
    return;
  }
  if (candidates.length === 1) {
    state.selected = { kind: "army", id: candidates[0].a.id };
    hideStackPicker();
  } else {
    // Try city tile (also more forgiving: 0.6 → 1.0 tile radius).
    const c = state.gameView.cities.find((cc) => Math.abs(cc.x - tile.x) < 1.0 && Math.abs(cc.y - tile.y) < 1.0);
    state.selected = c ? { kind: "city", id: c.id } : null;
    hideStackPicker();
  }
  window.SAM.updateUI && window.SAM.updateUI();
}

// --- Stack picker (multiple armies on the same tile) ---
//
// When a click lands on more than one own army (stacked at a city, merging, etc.)
// we float a small chooser at the tap position. Picking an entry sets selection
// and dismisses; tapping outside also dismisses. "전체 선택" grabs the stack as a group.
let _stackEl = null;
function ensureStackEl() {
  if (_stackEl) return _stackEl;
  _stackEl = document.createElement("div");
  _stackEl.id = "stackPicker";
  Object.assign(_stackEl.style, {
    position: "fixed", zIndex: 1000, display: "none",
    background: "#1a1814", border: "1px solid #6b5a3a",
    borderRadius: "6px", padding: "4px",
    minWidth: "150px", maxWidth: "240px",
    fontSize: "13px", boxShadow: "0 2px 10px rgba(0,0,0,0.4)",
  });
  document.body.appendChild(_stackEl);
  // Dismiss on outside click.
  document.addEventListener("mousedown", (ev) => {
    if (_stackEl.style.display === "none") return;
    if (!_stackEl.contains(ev.target)) hideStackPicker();
  }, true);
  document.addEventListener("touchstart", (ev) => {
    if (_stackEl.style.display === "none") return;
    if (!_stackEl.contains(ev.target)) hideStackPicker();
  }, { capture: true, passive: true });
  return _stackEl;
}
function hideStackPicker() {
  if (_stackEl) _stackEl.style.display = "none";
}
function showStackPicker(sx, sy, armies) {
  const el = ensureStackEl();
  // Position near tap, clamped to viewport.
  const w = 220, h = Math.min(70 + armies.length * 30, 290);
  const px = Math.min(window.innerWidth - w - 8, Math.max(8, sx + 8));
  const py = Math.min(window.innerHeight - h - 8, Math.max(8, sy + 8));
  el.style.left = px + "px";
  el.style.top = py + "px";
  el.style.display = "block";
  const labelType = (t) => ({ infantry: "보병", cavalry: "기병", archer: "궁병", crossbow: "노병" })[t] || t;
  const polTag = (p) => {
    const k = p?.kind || "manual";
    return ({ manual: "직접", guard: "수비", expand: "평정", conquer: "공격",
             siege: "공략", hunt: "사냥", auto: "위임" })[k] || k;
  };
  el.innerHTML = `<div style="color:#cba; font-size:11px; padding:2px 4px 6px">부대 선택</div>`
    + `<button data-stack-all="1" style="
        display:block; width:100%; text-align:left;
        background:#3a3020; border:1px solid #6b5a3a; color:#ffe8b0;
        padding:6px 8px; margin:2px 0; border-radius:4px; cursor:pointer;
        font-weight:600;">⚑ 전체 선택 (${armies.length}개 부대)</button>`
    + armies.map((a, i) => `
      <button data-stack-idx="${i}" style="
        display:block; width:100%; text-align:left;
        background:#2a241c; border:1px solid #4a3e2b; color:#e8d8b0;
        padding:6px 8px; margin:2px 0; border-radius:4px; cursor:pointer;">
        <div style="font-weight:600">${a.name}</div>
        <div style="font-size:11px; color:#aa9870">${labelType(a.type)} · ${a.strength.toLocaleString()} · ${polTag(a.policy)}</div>
      </button>`).join("");
  const allBtn = el.querySelector("button[data-stack-all]");
  if (allBtn) allBtn.onclick = (ev) => {
    ev.stopPropagation();
    state.selectedGroup = armies.map((a) => a.id);
    state.selected = { kind: "army", id: armies[0].id };
    window.SAM.updateUI && window.SAM.updateUI();
    hideStackPicker();
  };
  el.querySelectorAll("button[data-stack-idx]").forEach((b) => {
    b.onclick = (ev) => {
      ev.stopPropagation();
      const idx = parseInt(b.dataset.stackIdx, 10);
      const a = armies[idx];
      if (a) {
        state.selected = { kind: "army", id: a.id };
        state.selectedGroup = null;
        window.SAM.updateUI && window.SAM.updateUI();
      }
      hideStackPicker();
    };
  });
}
window.SAM.hideStackPicker = hideStackPicker;

})();
