"use strict";

(function () {
const state = window.SAM;
const canvas = document.getElementById("canvas");

let dragging = false;
let dragStart = null;
let dragMoved = false;
let lastMoveTime = 0;

// ---- Mouse / desktop ----
canvas.addEventListener("mousedown", (e) => {
  dragging = true;
  dragStart = { x: e.clientX, y: e.clientY, camX: state.camera.x, camY: state.camera.y };
  dragMoved = false;
});
canvas.addEventListener("mousemove", (e) => {
  state.cursorTile = state.screenToTile(e.clientX, e.clientY);
  state.cursorTile.x = Math.round(state.cursorTile.x);
  state.cursorTile.y = Math.round(state.cursorTile.y);
  if (dragging) {
    const dx = e.clientX - dragStart.x;
    const dy = e.clientY - dragStart.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) dragMoved = true;
    state.camera.x = dragStart.camX - dx / state.camera.zoom;
    state.camera.y = dragStart.camY - dy / state.camera.zoom;
  }
});
canvas.addEventListener("mouseup", (e) => {
  if (dragging && !dragMoved) handleClick(e.clientX, e.clientY);
  dragging = false;
});
canvas.addEventListener("mouseleave", () => { dragging = false; });

canvas.addEventListener("dblclick", (e) => {
  // Double-click empty area issues a move for selected unit.
  if (!state.selected || state.selected.kind !== "army") return;
  const tile = state.screenToTile(e.clientX, e.clientY);
  state.sendOrder({ type: "move", armyId: state.selected.id, x: Math.round(tile.x), y: Math.round(tile.y) });
});

canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  const before = state.screenToTile(e.clientX, e.clientY);
  state.camera.zoom = Math.max(6, Math.min(96,state.camera.zoom * (e.deltaY < 0 ? 1.12 : 0.9)));
  const after = state.screenToTile(e.clientX, e.clientY);
  state.camera.x += before.x - after.x;
  state.camera.y += before.y - after.y;
}, { passive: false });

// ---- Touch ----
let touchPoints = new Map();
let pinchStartDist = 0;
let pinchStartZoom = 0;
let lastTap = 0;
let lastTapPos = null;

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
    state.camera.zoom = Math.max(6, Math.min(96,pinchStartZoom * ratio));
    const after = state.screenToTile(cx, cy);
    state.camera.x += before.x - after.x;
    state.camera.y += before.y - after.y;
  } else if (touchPoints.size === 1) {
    const t = [...touchPoints.values()][0];
    const dx = t.x - dragStart.x;
    const dy = t.y - dragStart.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) dragMoved = true;
    state.camera.x = dragStart.camX - dx / state.camera.zoom;
    state.camera.y = dragStart.camY - dy / state.camera.zoom;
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
      if (isDouble && state.selected && state.selected.kind === "army") {
        const tile = state.screenToTile(t.clientX, t.clientY);
        state.sendOrder({ type: "move", armyId: state.selected.id, x: Math.round(tile.x), y: Math.round(tile.y) });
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
  const tile = state.screenToTile(sx, sy);
  const tx = Math.round(tile.x), ty = Math.round(tile.y);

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
      if (kind === "ambush") {
        state.sendOrder({ type: "stratagem", kind, armyId, x: tx, y: ty });
      } else {
        // 공격 명령과 같은 관대한 히트 판정 — 부대 표식 근처를 누르면 잡힌다.
        let best = null, bestD = Infinity;
        for (const a of state.gameView.armies) {
          if (a.ownerId === state.you) continue;
          const d = Math.hypot(a.x - tile.x, a.y - tile.y);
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

  // Other army-targeted orders
  if (state.pendingOrder && state.selected && state.selected.kind === "army") {
    const armyId = state.selected.id;
    if (state.pendingOrder === "move" || state.pendingOrder === "attack") {
      let targetArmyId = null;
      let goalX = tx, goalY = ty;

      if (state.pendingOrder === "attack") {
        // 1) Enemy army hit — loose footprint-based, not exact tile.
        let bestA = null, bestD = Infinity;
        for (const a of state.gameView.armies) {
          if (a.ownerId === state.you) continue;
          const d = Math.hypot(a.x - tile.x, a.y - tile.y);
          const fp = a.footprint || 1;
          const hit = Math.max(2.0, fp + 0.9);
          if (d <= hit && d < bestD) { bestD = d; bestA = a; }
        }
        if (bestA) {
          targetArmyId = bestA.id;
          goalX = bestA.x; goalY = bestA.y;
        } else {
          // 2) Snap to nearest non-friendly city within ~2.5 tile radius so
          // tapping anywhere on/around a city issues an attack on its center.
          let bestC = null, bestCD = Infinity;
          for (const c of state.gameView.cities) {
            if (c.ownerId === state.you) continue;
            const d = Math.hypot(c.x - tile.x, c.y - tile.y);
            if (d <= 2.5 && d < bestCD) { bestCD = d; bestC = c; }
          }
          if (bestC) { goalX = bestC.x; goalY = bestC.y; }
        }
      } else if (state.pendingOrder === "move") {
        // Move snap: clicking near a friendly city → move to its center
        // (player usually wants "garrison this city", not "stand 2 tiles east").
        let bestC = null, bestCD = Infinity;
        for (const c of state.gameView.cities) {
          if (c.ownerId !== state.you) continue;
          const d = Math.hypot(c.x - tile.x, c.y - tile.y);
          if (d <= 1.5 && d < bestCD) { bestCD = d; bestC = c; }
        }
        if (bestC) { goalX = bestC.x; goalY = bestC.y; }
      }
      state.sendOrder({ type: state.pendingOrder, armyId, targetArmyId, x: goalX, y: goalY });
    } else if (state.pendingOrder === "spy") {
      state.sendOrder({ type: "spy", x: tx, y: ty });
    } else if (state.pendingOrder === "merge") {
      const target = state.gameView.armies.find((a) => a.ownerId === state.you && a.x === tx && a.y === ty && a.id !== armyId);
      if (target) state.sendOrder({ type: "merge", armyId, intoId: target.id });
    }
    state.pendingOrder = null;
    window.SAM.updateUI && window.SAM.updateUI();
    return;
  }

  // Selection: priority — own army on tile > city on tile > nothing.
  // Hit radius scales with army footprint (big armies are visually big) and the
  // current zoom level (smaller zoom → wider tap target so phones are usable).
  // 2026-05: bumped baseline 1.2 → 2.0, plus footprint-aware reach so taps near
  // a unit's edge still register.
  const own = state.gameView.armies.filter((a) => a.ownerId === state.you);
  const minHitR = state.camera.zoom < 18 ? 2.6 : 2.0;
  const candidates = [];
  for (const a of own) {
    const d = Math.hypot(a.x - tile.x, a.y - tile.y);
    const fp = a.footprint || 1;
    const hit = Math.max(minHitR, fp + 0.9);
    if (d <= hit) candidates.push({ a, d });
  }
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
// and dismisses; tapping outside also dismisses.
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
  const w = 220, h = Math.min(40 + armies.length * 30, 260);
  const px = Math.min(window.innerWidth - w - 8, Math.max(8, sx + 8));
  const py = Math.min(window.innerHeight - h - 8, Math.max(8, sy + 8));
  el.style.left = px + "px";
  el.style.top = py + "px";
  el.style.display = "block";
  const labelType = (t) => ({ infantry: "보병", cavalry: "기병" })[t] || t;
  const polTag = (p) => {
    const k = p?.kind || "manual";
    return ({ manual: "직접", guard: "수비", expand: "평정", conquer: "공격",
             siege: "공략", hunt: "사냥", auto: "위임" })[k] || k;
  };
  el.innerHTML = `<div style="color:#cba; font-size:11px; padding:2px 4px 6px">부대 선택</div>`
    + armies.map((a, i) => `
      <button data-stack-idx="${i}" style="
        display:block; width:100%; text-align:left;
        background:#2a241c; border:1px solid #4a3e2b; color:#e8d8b0;
        padding:6px 8px; margin:2px 0; border-radius:4px; cursor:pointer;">
        <div style="font-weight:600">${a.name}</div>
        <div style="font-size:11px; color:#aa9870">${labelType(a.type)} · ${a.strength.toLocaleString()} · ${polTag(a.policy)}</div>
      </button>`).join("");
  el.querySelectorAll("button[data-stack-idx]").forEach((b) => {
    b.onclick = (ev) => {
      ev.stopPropagation();
      const idx = parseInt(b.dataset.stackIdx, 10);
      const a = armies[idx];
      if (a) {
        state.selected = { kind: "army", id: a.id };
        window.SAM.updateUI && window.SAM.updateUI();
      }
      hideStackPicker();
    };
  });
}
window.SAM.hideStackPicker = hideStackPicker;

})();
