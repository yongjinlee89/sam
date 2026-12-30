"use strict";

(function () {
const state = window.SAM;
function $(id) { return document.getElementById(id); }

const BUILDINGS = {
  walls:      { name: "성벽" },
  barracks:   { name: "병영" },
  granary:    { name: "곳간" },
  market:     { name: "시장" },
  watchtower: { name: "망루" },
  farm:       { name: "농지" },
  magistrate: { name: "관청" },
};
// Formation rates (must match server/empire.js FORM_RATES).
const FORM = {
  infantry: { name: "보병", goldPer: 0.22, mpMul: 1.00, baseDays: 4 },
  cavalry:  { name: "기병", goldPer: 0.78, mpMul: 1.30, baseDays: 7 },
  archer:   { name: "궁병", goldPer: 0.30, mpMul: 1.05, baseDays: 3.0 },
  crossbow: { name: "노병", goldPer: 0.42, mpMul: 1.10, baseDays: 3.6 },
};
const ROLES = {
  guard:   { label: "수비군", desc: "도시에 주둔, 접근하는 적 요격" },
  expand:  { label: "평정군", desc: "주변 중립지를 점령하며 영토 확장" },
  conquer: { label: "공격군", desc: "적 도시·군대 적극 공격" },
};

// Legacy state objects (per-city / per-army formation UI) are no longer used —
// formation is now empire-wide via the [동원] button in the 군사 modal.
delete state.formUI; delete state.armiesFormUI;

// Match server cost table (server/empire.js). Used for optimistic deduction.
const BUILD_COSTS = {
  walls:      { gold: [180, 450, 1100], mp: [200, 500, 1200], food: [60, 150, 350], days: [8, 14, 24] },
  barracks:   { gold: [150, 400, 900],  mp: [150, 400, 900],  food: [40, 100, 220], days: [7, 12, 20] },
  granary:    { gold: [100, 280, 680],  mp: [80, 200, 480],   food: [20, 50, 120],  days: [6, 10, 16] },
  market:     { gold: [120, 350, 800],  mp: [60, 160, 380],   food: [30, 80, 180],  days: [7, 12, 18] },
  watchtower: { gold: [80, 240, 540],   mp: [100, 250, 600],  food: [20, 50, 120],  days: [5, 9, 14] },
  farm:       { gold: [90, 240, 560],   mp: [120, 300, 700],  food: [0, 0, 0],      days: [5, 9, 15] },
  magistrate: { gold: [140, 380, 850],  mp: [80, 220, 520],   food: [30, 70, 160],  days: [6, 11, 18] },
};

// Press-active guard: server pushes state @ 5Hz, and panel/modal rebuilds wipe innerHTML.
// If a snapshot lands between mousedown and mouseup the button vanishes mid-click and the
// click event is lost. Track whether a pointer is pressed and skip cosmetic rebuilds during
// that window; the next snapshot (after release) restores fresh data.
let _pressActive = false;
["mousedown", "pointerdown", "touchstart"].forEach((ev) => {
  document.addEventListener(ev, () => { _pressActive = true; }, true);
});
["mouseup", "pointerup", "touchend", "touchcancel"].forEach((ev) => {
  document.addEventListener(ev, () => { _pressActive = false; }, true);
});

function updateUI() {
  const v = state.gameView;
  if (!v) return;

  const seasonIcon = v.season ? ["🌸", "☀", "🍂", "❄"][v.season.idx] || "" : "";
  $("hudDay").textContent = `Day ${v.day} ${seasonIcon}${v.season ? v.season.name : ""}`;

  // 날씨: 아이콘 + 이름 + 남은 일수. 툴팁에 실제 보정치를 적어 둔다 —
  // "왜 갑자기 행군이 느리지?" 를 화면에서 바로 답할 수 있어야 한다.
  const wxEl = $("hudWeather");
  if (v.weather && wxEl) {
    const wx = v.weather;
    wxEl.textContent = `${wx.icon} ${wx.name}${wx.daysLeft > 0 ? ` ${wx.daysLeft}일` : ""}`;
    const pctOf = (m) => `${Math.round(m * 100)}%`;
    wxEl.title =
      `${wx.name} — ${wx.desc}\n`
      + `행군 ${pctOf(wx.moveMul)} · 시야 ${pctOf(wx.visionMul)} · `
      + `군량소모 ${pctOf(wx.supplyMul)} · 식량생산 ${pctOf(wx.foodMul)}\n`
      + `화공 ${pctOf(wx.fireMul)} · 매복 ${pctOf(wx.ambushMul)}`;
  }

  // 바람: 전투 모드에서는 불길의 방향과 화살의 정확도를 좌우한다. 화살표는 화면에서 바람이 가는 쪽.
  const wd = $("hudWind");
  if (wd) {
    wd.classList.toggle("hidden", !v.fire);
    if (v.fire) {
      const a = v.fire.a - (state.use3D ? (state.camera.yaw || 0) : 0), ar = "→↘↓↙←↖↑↗"[((Math.round(a / (Math.PI / 4)) % 8) + 8) % 8];
      wd.textContent = `${ar} ${v.fire.name} ${v.fire.s < 0.2 ? "잔잔" : v.fire.s < 0.45 ? "약" : v.fire.s < 0.75 ? "중" : "강"}${v.fire.dry < 0.3 ? " · 젖음" : v.fire.dry >= 1.4 ? " · 바싹 마름" : ""}`;
      wd.title = "바람이 가는 쪽으로 불길이 번집니다. 비가 온 뒤에는 땅이 말라야 불이 붙습니다.";
    }
  }

  // 외교 제안 뱃지 — 미처리 제안이 있으면 버튼에 개수를 띄운다.
  const badge = $("diploBadge");
  if (badge) {
    const n = v.diplo && v.diplo.incoming ? v.diplo.incoming.length : 0;
    badge.textContent = String(n);
    badge.classList.toggle("hidden", n === 0);
  }
  const diploM = $("diploModal");
  if (diploM && !diploM.classList.contains("hidden")) refreshDiploModal();
  // User-facing scale: engine's 10x is shown as "1x" (the new baseline). Other
  // labels: 20→2x, 50→5x, 100→10x. Anything else falls back to engine value/10.
  const sp = v.speed;
  let spLabel = "⏸";
  if (sp > 0) {
    const rel = sp / (v.mode === "battle" ? 2 : 10);
    spLabel = `▶ ${Number.isInteger(rel) ? rel : rel.toFixed(1)}x`;
  }
  $("hudSpeed").textContent = spLabel;
  document.querySelectorAll(".speed").forEach((b) => {
    b.classList.toggle("active",
      Math.abs(parseFloat(b.dataset.speed) * (v.mode === "battle" ? 0.2 : 1) - v.speed) < 1e-6);
  });

  // 전투 모드 HUD: 내정·외교를 숨기고 명령 이름을 전술 용어로 바꾼다 (모드가 바뀔 때 1회).
  if (state._hudMode !== v.mode) {
    state._hudMode = v.mode;
    const battle = v.mode === "battle";
    for (const id of ["btnEmpire", "btnDiplo", "hudFood", "hudManpower"]) {
      const el = $(id); if (el) el.style.display = battle ? "none" : "";
    }
    const spyBtn = document.querySelector('#orders button[data-order="spy"]');
    if (spyBtn) spyBtn.textContent = battle ? "척후(30G)" : "세작(50G)";
    const buildBtn = document.querySelector('#orders button[data-order="build"]');
    if (buildBtn) buildBtn.textContent = battle ? "진 치기" : "보루 건설";
    if (battle && state.toast) state.toast(v.tac && v.tac.deploy ? "포진 — 부대를 고르고 우클릭으로 배치하세요. 적은 볼 수 없습니다" : "전투 개시 — 적 본영을 함락하거나 적군을 전멸시켜라");
  }

  const fb = $("forceBar");
  if (fb) {
    fb.classList.toggle("hidden", !v.forces);
    if (v.forces) {
      const f = v.forces, hex = (id) => { const c = (v.factions.find((q) => q.id === id) || {}).color; return c || ""; };
      $("fbMe").textContent = `아군 ${f.me}%`; $("fbFoe").textContent = `적군 ${f.foe}%`;
      $("fbFill").style.width = (f.me + f.foe ? f.me / (f.me + f.foe) * 100 : 50) + "%";
      const own = hex(v.you), foe = hex(f.foeId);
      if (typeof own === "string" && own) $("fbFill").style.background = own;
      if (typeof foe === "string" && foe) fb.querySelector(".fb-track").style.background = foe;
    }
  }
  updateValor(v);
  updateTactics(v);

  if (v.empire) {
    const rate = (n) => {
      if (n == null || !isFinite(n)) return "";
      const sign = n > 0 ? "+" : (n < 0 ? "−" : "");
      return ` (${sign}${fmtN(Math.abs(n))}/d)`;
    };
    $("hudGold").textContent = "💰 " + fmtN(v.empire.gold) + (v.mode === "battle" ? " 군자금" : rate(v.empire.goldPerDay));
    $("hudFood").textContent = "🌾 " + fmtN(v.empire.food) + rate(v.empire.foodPerDay);
    $("hudManpower").textContent = "⚔ " + fmtN(v.empire.manpower) + rate(v.empire.manpowerPerDay);
  }

  // Selection: army or city
  const selArmy = state.selected && state.selected.kind === "army" ? v.armies.find((a) => a.id === state.selected.id) : null;
  const selCity = state.selected && state.selected.kind === "city" ? v.cities.find((c) => c.id === state.selected.id) : null;

  const ai = $("armyInfo");
  const orders = $("orders");
  const cp = $("cityPanel");

  // 묶음 선택 (좌드래그 상자): 2개 이상이면 묶음 패널.
  const groupArmies = (state.selectedGroup || [])
    .map((id) => v.armies.find((a) => a.id === id && a.ownerId === v.you))
    .filter(Boolean);
  const isGroup = groupArmies.length > 1;
  const formDefs = v.formations || {};

  if (isGroup) {
    cp.classList.add("hidden");
    orders.classList.remove("hidden");
    const total = groupArmies.reduce((s, a) => s + a.strength, 0);
    const avgMorale = groupArmies.reduce((s, a) => s + a.morale * a.strength, 0) / Math.max(1, total);
    const rows = groupArmies.slice(0, 8).map((a) => {
      const fd = formDefs[a.formation];
      return `<div class="stat"><span class="lbl">${a.name}</span><span class="val">${a.strength.toLocaleString()} · ${fd ? fd.name : "-"}</span></div>`;
    }).join("");
    ai.innerHTML = `
      <div class="name">⚑ 부대 묶음 — ${groupArmies.length}개</div>
      <div class="sub">총 병력 ${total.toLocaleString()} · 평균 사기 ${Math.round(avgMorale)}</div>
      ${rows}
      ${groupArmies.length > 8 ? `<div class="muted small">… 외 ${groupArmies.length - 8}개 부대</div>` : ""}
      <div class="muted small" style="margin-top:4px">우클릭: 이동/공격 · 진형 버튼은 전체 적용</div>
    `;
    document.querySelectorAll('#orders button[data-policy]').forEach((b) => b.classList.remove("active"));
    const hint = $("armyPolicyHint");
    if (hint) hint.textContent = "";
    updateStratButtons(groupArmies[0], v);
  } else if (selArmy && selArmy.ownerId === v.you) {
    cp.classList.add("hidden");
    orders.classList.remove("hidden");
    const a = selArmy;
    const supply = a.lastSupplyState || { connected: true, interdicted: false, length: 0 };
    const supplyMsg = supply.interdicted
      ? `<span style="color:#ff8866">차단! ${a.supplyDays.toFixed(1)}일분</span>`
      : (supply.connected
        ? `연결 (${supply.length}칸)` + (supply.frontSupply ? ` <span style="color:#ffaa00" title="보급로가 부대 정면으로 들어옵니다 — 등 뒤에 보급원을 두세요">⚠ 정면 보급 ½</span>` : "")
        : `<span style="color:#ffaa00">미연결 ${a.supplyDays.toFixed(1)}일분</span>`);
    const fdef = formDefs[a.formation];
    const formLine = `<div class="stat"><span class="lbl">진형</span><span class="val">${fdef ? fdef.glyph + " " + fdef.name : "-"}${a.forming ? ' <span style="color:#ffaa00">재정렬 중</span>' : ""}</span></div>`;
    const polTxt = policyLabel(a.policy, v);
    const genLine = a.general
      ? `<div class="sub" style="color:#ffd060">★ ${a.general}${a.gen ? ` (무${a.gen.war} 통${a.gen.lead} 지${a.gen.int})` : ""}</div>`
      : "";
    ai.innerHTML = `
      <div class="name">${a.name}</div>
      ${genLine}
      <div class="sub">${typeLabel(a.type)} · ${stateLabel(a.state)}${a.fortLevel ? " · 보루 " + a.fortLevel : ""}</div>
      <div class="sub" style="color:${a.policy && a.policy.kind !== "manual" ? "#ffd060" : "#9a8868"}">⚙ ${polTxt}</div>
      ${stat("병력", a.strength.toLocaleString(), a.strength / a.maxStrength, "#d94a3a")}
      ${stat("사기", Math.round(a.morale), a.morale / 100, "#e9c779")}
      ${stat("피로", Math.round(a.fatigue), a.fatigue / 100, "#9c7a4a", true)}
      ${stat("훈련", Math.round(a.training), a.training / 100, "#6b9c5a")}
      <div class="stat"><span class="lbl">군량</span><span class="val">${supplyMsg}</span></div>
      ${a.touch ? `<div class="stat" title="적과 맞닿은 폭이 넓을수록 양쪽 피해가 빠르게 커집니다. 둘러싸이면 불리합니다."><span class="lbl">접촉</span><span class="val">폭 ${a.touch[0]}${a.touch[1] >= 35 ? ` · <span style="color:${a.touch[1] >= 60 ? "#ff8866" : "#ffaa00"}">${a.touch[1] >= 60 ? "포위" : "측면"} ${a.touch[1]}%</span>` : ""}${a.touch[2] ? ' · <span style="color:#ff8866">짓눌림</span>' : ""}</span></div>` : ""}
      ${v.fire && a.coh != null ? stat("대열", a.coh < 35 ? "무너짐" : a.coh < 75 ? "흐트러짐" : "온전", a.coh / 100, a.coh < 35 ? "#d94a3a" : a.coh < 75 ? "#d99a3a" : "#7fae6a") : ""}
      ${a.cond && a.cond.length ? `<div class="conds" title="지금 이 부대에 걸린 전투 조건 (주는 피해 / 받는 피해)">${a.cond.map(([n, d, t]) => `<div><span>${n}</span><b>${d ? `<i class="${d > 0 ? "good" : "bad"}">공 ${d > 0 ? "+" : ""}${d}%</i>` : ""}${t ? `<i class="${t < 0 ? "good" : "bad"}">피해 ${t > 0 ? "+" : ""}${t}%</i>` : ""}</b></div>`).join("")}</div>` : ""}
      ${a.shock > 0.1 ? `<div class="stat" title="기습을 당해 대열이 무너졌습니다. 회복될 때까지 훨씬 많이 죽고 거의 반격하지 못합니다."><span class="lbl">혼란</span><span class="val" style="color:#ff8866">${a.shock >= 0.7 ? "대혼란" : "흔들림"}</span></div>` : ""}
      ${a.lurk || a.cover ? `<div class="stat"><span class="lbl">은신</span><span class="val" style="color:#8fd49a">${a.lurk ? (a.cover ? "매복 대기 — 지나가는 적을 덮친다" : "몸을 숨기는 중") : "숲에 가려 잘 안 보인다"}</span></div>` : ""}
      ${a.ammo != null ? stat("화살", a.ammo + "%", a.ammo / 100, "#c9a24a") : ""}
      ${formLine}
      ${a.state === "build" ? `<div class="stat"><span class="lbl">축성</span><span class="val">${Math.round(a.fortBuildProgress * 100)}%</span></div>` : ""}
    `;
    // Highlight current policy button.
    document.querySelectorAll('#orders button[data-policy]').forEach((b) => {
      b.classList.toggle("active", a.policy && b.dataset.policy === a.policy.kind);
    });
    // Hint based on pending policy needing target.
    const hint = $("armyPolicyHint");
    if (state.pendingOrder === "policy:guard") hint.textContent = "수비할 아군 도시를 클릭하세요";
    else if (state.pendingOrder === "policy:siege") hint.textContent = "공략할 도시를 클릭하세요 (적/중립)";
    else hint.textContent = "";

    updateStratButtons(a, v);
  } else if (selCity) {
    orders.classList.add("hidden");
    cp.classList.remove("hidden");
    if (!_pressActive) renderCityPanel(selCity, v);
    ai.innerHTML = "";
  } else {
    cp.classList.add("hidden");
    orders.classList.add("hidden");
    ai.innerHTML = '<div class="muted small">좌클릭 선택 · 좌드래그 부대 묶음 · 우클릭 이동/공격 · 우드래그 화면 이동 · Q/E 시점 회전</div>';
  }

  // Highlight pending order button
  document.querySelectorAll('#orders button').forEach((b) => {
    if (b.dataset.form || b.dataset.policy || b.dataset.tac) return; // 각자 전용 로직이 켠다
    if (b.dataset.strat) b.classList.toggle("active", state.pendingOrder === "strat:" + b.dataset.strat);
    else b.classList.toggle("active", state.pendingOrder === b.dataset.order);
  });

  // 진형 버튼: 현재 진형 강조 (묶음은 전원이 같을 때만) + 설명.
  const formSubjects = isGroup ? groupArmies : (selArmy && selArmy.ownerId === v.you ? [selArmy] : []);
  document.querySelectorAll('#orders button[data-form]').forEach((b) => {
    b.classList.toggle("active",
      formSubjects.length > 0 && formSubjects.every((a) => a.formation === b.dataset.form));
  });
  const formHint = $("formHint");
  if (formHint) {
    const same = formSubjects.length > 0 && formSubjects.every((a) => a.formation === formSubjects[0].formation);
    const fd = same ? formDefs[formSubjects[0].formation] : null;
    formHint.textContent = fd ? fd.desc : (formSubjects.length ? "부대마다 진형이 다릅니다" : "");
  }
  const formState = $("formState");
  if (formState) formState.textContent = formSubjects.some((a) => a.forming) ? "재정렬 중…" : "";

  // Events
  const ul = $("events");
  ul.innerHTML = "";
  const recent = (v.events || []).slice(-15).reverse();
  for (const ev of recent) {
    if (ev.ownerId && ev.ownerId !== v.you) continue;
    const li = document.createElement("li");
    if (/차단|붕괴|전멸|와해|굶|점령됨/.test(ev.text)) li.className = "urgent";
    li.textContent = `D${ev.day}: ${state.josa(ev.text)}`;
    ul.appendChild(li);
  }
}
state.updateUI = updateUI;

function renderCityPanel(c, v) {
  const ownerName = (v.factions.find((f) => f.id === c.ownerId)?.name) || "중립";
  const mine = c.ownerId === v.you;
  $("cityHeader").innerHTML = `${c.name} ${c.isCapital ? "★" : ""}<br><span class="small">${ownerName} ${mine ? "(나)" : ""}</span>`;

  if (!mine) {
    if (!c.seen) {
      $("cityStats").innerHTML = `<div class="muted small">시야가 닿지 않습니다 — 추정 정보만</div>`;
    } else {
      $("cityStats").innerHTML = `
        <div class="row2"><span>인구</span><span>${c.population || "?"}</span></div>
        <div class="row2"><span>성벽</span><span>${c.buildings ? c.buildings.walls : "?"}</span></div>
      `;
    }
    $("cityActions").innerHTML = "";
    $("cityQueue").innerHTML = "";
    $("cityFoot").textContent = "";
    return;
  }

  // Mine: full panel
  const b = c.buildings;
  $("cityStats").innerHTML = `
    <div class="row2"><span>인구</span><span>${c.population} / ${c.maxPopulation}</span></div>
    <div class="row2"><span>만족도</span><span>${c.happiness ?? "-"}</span></div>
    <div class="row2"><span>곳간 식량</span><span>${c.storedFood ?? "-"} / 200</span></div>
    ${c.siegeDays > 0 ? `<div class="row2"><span style="color:#ff8866">포위 ${c.siegeDays}일</span><span></span></div>` : ""}
    <div class="row2"><span>성벽 ${b.walls}</span><span>병영 ${b.barracks}</span></div>
    <div class="row2"><span>곳간 ${b.granary}</span><span>시장 ${b.market}</span></div>
    <div class="row2"><span>망루 ${b.watchtower}</span><span>농지 ${b.farm || 0}</span></div>
    <div class="row2"><span>관청 ${b.magistrate || 0}</span><span></span></div>
  `;

  // Action buttons
  const acts = $("cityActions");
  acts.innerHTML = "";
  acts.appendChild(label("건물"));
  for (const k of Object.keys(BUILDINGS)) {
    const cur = b[k] || 0;
    const queuedHere = (c.buildQueue || []).filter((q) => q.kind === "building" && q.key === k).length;
    const target = cur + queuedHere + 1;
    const max = 3;
    const btn = document.createElement("button");
    const tbl = BUILD_COSTS[k];
    let costText = "";
    if (tbl && target <= max) {
      const i = target - 1;
      const g = tbl.gold[i], m = tbl.mp[i], food = tbl.food[i];
      const canAfford = v.empire && v.empire.gold >= g && v.empire.manpower >= m && v.empire.food >= food;
      costText = `<div style="font-size:10px; color:${canAfford ? '#aa9870' : '#d96a55'}; margin-top:2px">💰${g} 장정${m} 식${food}</div>`;
      if (!canAfford) btn.classList.add("disabled");
    }
    btn.innerHTML = `<div>${BUILDINGS[k].name} → ${Math.min(target, max)}</div>${costText}`;
    if (target > max) btn.classList.add("disabled");
    btn.onclick = () => state.sendOrder(
      { type: "city:enqueue", cityId: c.id, kind: "building", key: k },
      (vw) => {
        const cc = vw.cities.find((cv) => cv.id === c.id);
        if (!cc || !cc.mine) return;
        const t = BUILD_COSTS[k]; if (!t) return;
        const lvl = (cc.buildings[k] || 0) + cc.buildQueue.filter((q) => q.kind === "building" && q.key === k).length + 1;
        if (lvl > 3) return;
        const g = t.gold[lvl - 1], m = t.mp[lvl - 1], f = t.food[lvl - 1];
        if (vw.empire.gold < g || vw.empire.manpower < m || vw.empire.food < f) return;
        vw.empire.gold -= g;
        vw.empire.manpower -= m;
        vw.empire.food -= f;
        cc.buildQueue.push({
          kind: "building", key: k,
          label: `${BUILDINGS[k].name} ${lvl}단계`,
          progress: 0, total: t.days[lvl - 1],
        });
      }
    );
    acts.appendChild(btn);
  }
  // Per-city formation pickers were removed in favor of empire-wide [동원] (in 군사 modal).
  // The city panel is now: buildings + queue + rally only.

  // Queue
  const q = $("cityQueue");
  q.innerHTML = "";
  if (!c.buildQueue || c.buildQueue.length === 0) {
    q.innerHTML = '<li class="muted">대기 항목 없음</li>';
  } else {
    c.buildQueue.forEach((item, i) => {
      const li = document.createElement("li");
      const pct = Math.min(100, (item.progress / Math.max(0.001, item.total)) * 100);
      li.innerHTML = `
        <span>${item.label}</span>
        <span class="progress"><div style="width:${pct.toFixed(0)}%"></div></span>
        <button class="ghost">×</button>
      `;
      li.querySelector("button").onclick = () => state.sendOrder({ type: "city:cancel", cityId: c.id, index: i });
      q.appendChild(li);
    });
  }

  // Rally point hint
  const rallyMsg = c.rallyPoint
    ? `집결지 (${c.rallyPoint.x}, ${c.rallyPoint.y}) — 우클릭/길게 눌러 해제`
    : "맵에서 [집결] 버튼 누른 뒤 타일 클릭으로 모병 후 집결지 설정";
  $("cityFoot").textContent = rallyMsg;

  // Add a Rally button to actions
  const rallyBtn = document.createElement("button");
  rallyBtn.textContent = c.rallyPoint ? "집결 해제" : "집결지 지정";
  rallyBtn.style.gridColumn = "1/-1";
  if (c.rallyPoint) {
    rallyBtn.onclick = () => state.sendOrder({ type: "city:rally", cityId: c.id, x: null, y: null });
  } else {
    rallyBtn.onclick = () => {
      state.pendingOrder = "rally:" + c.id;
      updateUI();
    };
  }
  acts.appendChild(rallyBtn);

  // 수도 이전 — only for non-capital owned cities. Costs 500 gold + 200 manpower and
  // moves the capital flag here; old capital becomes a normal city.
  if (!c.isCapital) {
    const moveBtn = document.createElement("button");
    moveBtn.textContent = "수도 이전 (💰500 / 장정 200)";
    moveBtn.style.gridColumn = "1/-1";
    if ((v.empire?.gold ?? 0) < 500 || (v.empire?.manpower ?? 0) < 200) moveBtn.classList.add("disabled");
    moveBtn.onclick = () => {
      if (!confirm(`${c.name}(으)로 수도를 옮기시겠습니까?`)) return;
      state.sendOrder(
        { type: "empire:moveCapital", cityId: c.id },
        (vw) => {
          if (!vw.empire) return;
          if (vw.empire.gold < 500 || vw.empire.manpower < 200) return;
          vw.empire.gold -= 500;
          vw.empire.manpower -= 200;
          for (const cc of vw.cities) {
            if (cc.ownerId === vw.you && cc.isCapital) cc.isCapital = false;
          }
          const tgt = vw.cities.find((cc) => cc.id === c.id);
          if (tgt) tgt.isCapital = true;
        }
      );
    };
    acts.appendChild(moveBtn);
  }
}

function label(text) {
  const d = document.createElement("div");
  d.className = "group-label";
  d.textContent = text;
  return d;
}

function stat(label, valueStr, frac, color, invert) {
  const pct = Math.max(0, Math.min(1, frac));
  const fill = invert ? 1 - pct : pct;
  return `
    <div class="stat"><span class="lbl">${label}</span><span class="val">${valueStr}</span></div>
    <div class="bar"><div class="fill" style="width:${(fill*100).toFixed(0)}%; background:${color}"></div></div>
  `;
}
function typeLabel(t) { return ({ infantry: "보병", cavalry: "기병", archer: "궁병", crossbow: "노병" })[t] || t; }
function stateLabel(s) {
  return ({ march: "행군중", defend: "수비", fortified: "주둔", build: "축성중", attack: "공격중", retreat: "후퇴", skirmish: "교란" })[s] || s;
}
function fmtN(n) {
  if (Math.abs(n) >= 10000) return (n/1000).toFixed(1) + "k";
  return Math.round(n).toLocaleString();
}
function policyLabel(p, v) {
  if (!p || p.kind === "manual") return "직접";
  if (p.kind === "guard") {
    const c = p.cityId && v.cities.find((cc) => cc.id === p.cityId);
    return "수비" + (c ? " · " + c.name : "");
  }
  if (p.kind === "expand")  return "평정";
  if (p.kind === "conquer") return "공격";
  if (p.kind === "siege") {
    const c = p.cityId && v.cities.find((cc) => cc.id === p.cityId);
    return "공략" + (c ? " · " + c.name : "");
  }
  if (p.kind === "hunt") return "사냥";
  if (p.kind === "auto") return "위임";
  return p.kind;
}

// 현재 명령 대상 부대 id 목록: 묶음 선택이 있으면 묶음 전체, 아니면 단일 선택.
function commandIds() {
  const v = state.gameView; if (!v) return [];
  const own = (id) => v.armies.some((a) => a.id === id && a.ownerId === v.you);
  if (state.selectedGroup && state.selectedGroup.length > 1) return state.selectedGroup.filter(own);
  if (state.selected && state.selected.kind === "army" && own(state.selected.id)) return [state.selected.id];
  return [];
}

// Order buttons (army) — 즉시 명령(수비/축성/후퇴/교란)은 묶음 전체에 적용된다.
document.querySelectorAll("#orders button[data-order]").forEach((b) => {
  b.onclick = () => {
    const ord = b.dataset.order;
    const ids = commandIds();
    if (!ids.length) return;
    const findArmy = (v, armyId) => v.armies.find((a) => a.id === armyId);
    if (ord === "defend") {
      for (const armyId of ids) {
        state.sendOrder({ type: "defend", armyId }, (v) => {
          const a = findArmy(v, armyId); if (!a) return;
          a.state = a.fortLevel > 0 ? "fortified" : "defend";
          a.path = []; a.policy = { kind: "manual" };
        });
      }
      state.pendingOrder = null;
    } else if (ord === "build") {
      for (const armyId of ids) {
        state.sendOrder({ type: "build", armyId }, (v) => {
          const a = findArmy(v, armyId); if (!a) return;
          a.state = "build"; a.path = []; a.policy = { kind: "manual" };
        });
      }
      state.pendingOrder = null;
    } else if (ord === "retreat") {
      for (const armyId of ids) {
        state.sendOrder({ type: "retreat", armyId }, (v) => {
          const a = findArmy(v, armyId); if (!a) return;
          a.state = "retreat"; a.policy = { kind: "manual" };
        });
      }
      state.pendingOrder = null;
    } else if (ord === "split") {
      // 분할은 대표 부대 하나에만.
      state.sendOrder({ type: "split", armyId: ids[0], fraction: 0.5 });
      state.pendingOrder = null;
    } else if (ord === "skirmish") {
      for (const armyId of ids) {
        state.sendOrder({ type: "stance", armyId, stance: "skirmish" }, (v) => {
          const a = findArmy(v, armyId); if (!a) return;
          a.state = "skirmish"; a.path = []; a.policy = { kind: "manual" };
        });
      }
      state.pendingOrder = null;
    } else {
      state.pendingOrder = state.pendingOrder === ord ? null : ord;
    }
    updateUI();
  };
});

// 전술 명령: 돌격(묶음 전체) · 고무(전군 공용)
function valorSubjects(v) { const ids = new Set(commandIds()); return v.armies.filter((a) => ids.has(a.id) && a.ownerId === v.you); }
function updateValor(v) {
  const row = $("valorRow"); if (!row) return;
  row.classList.toggle("hidden", v.mode !== "battle");
  if (v.mode !== "battle") return;
  const subj = valorSubjects(v), now = v.simTime, k = v.speed || 2;
  const left = { charge: subj.length ? Math.min(...subj.map((a) => (a.chargeAt || 0) - now)) : 0,
    rally: ((v.forces && v.forces.rallyAt) || 0) - now };
  const name = { charge: ["🐎 돌격", "Z"], rally: ["🥁 고무", "X"] };
  for (const b of row.querySelectorAll("button")) {
    const key = b.dataset.valor, s = Math.ceil(left[key] / k);
    const label = name[key][0] + (left[key] > 0 ? ` ${s}초` : ` <kbd>${name[key][1]}</kbd>`);
    if (b.dataset.l !== label) { b.dataset.l = label; b.innerHTML = label; }
    b.classList.toggle("disabled", left[key] > 0);
  }
}
function issueValor(kind) {
  const v = state.gameView; if (!v || v.mode !== "battle") return;
  const subj = valorSubjects(v); if (!subj.length) return;
  if (kind === "charge") { for (const a of subj) if (subj.length === 1 || (a.chargeAt || 0) <= v.simTime) state.sendOrder({ type: "valor", kind, armyId: a.id }); return; }
  // 고무는 통솔이 가장 높은 장수가 북을 친다.
  const a = subj.sort((p, q) => ((q.gen && q.gen.lead) || 0) - ((p.gen && p.gen.lead) || 0))[0];
  if (a) state.sendOrder({ type: "valor", kind, armyId: a.id });
}
document.querySelectorAll("#orders button[data-valor]").forEach((b) => { b.onclick = () => issueValor(b.dataset.valor); });
window.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || /^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || "")) return;
  const kind = { KeyZ: "charge", KeyX: "rally" }[e.code];
  if (kind) issueValor(kind);
});

// === 지략: 포진 · 매복 대기 · 거짓 후퇴 · 장치 ================================
function updateTactics(v) {
  const T = v.tac, bar = $("deployBar"), row = $("tacRow");
  if (row) row.classList.toggle("hidden", !T);
  if (bar) bar.classList.toggle("hidden", !T || !T.deploy);
  const sky = $("hudNight");
  if (sky) {
    sky.classList.toggle("hidden", !T);
    if (T) { const s = Math.max(0, Math.ceil((T.turnAt - v.simTime) / Math.max(0.5, v.speed || 2))); sky.textContent = T.deploy ? "포진" : T.night ? `🌙 밤 ${s}초` : `☀ 낮 ${s}초`; }
  }
  if (!T) return;
  const left = T.left || {}, now = v.simTime, k = v.speed || 2, subj = valorSubjects(v);
  if (T.deploy) {
    $("depTime").textContent = T.ready ? "상대를 기다리는 중" : `포진 ${T.deploy}초`;
    $("btnDeployGo").disabled = !!T.ready;
    bar.querySelector('[data-tac="stake"]').textContent = `녹각 ${left.stakes}`;
    bar.querySelector('[data-tac="decoy"]').textContent = `허수아비 ${left.decoys}`;
  }
  if (row) {
    const feint = subj.length ? Math.min(...subj.map((a) => (a.feintAt || 0) - now)) : 0;
    const set = (key, html, off) => { const b = row.querySelector(`[data-tac="${key}"]`); if (b.dataset.l !== html) { b.dataset.l = html; b.innerHTML = html; } b.classList.toggle("disabled", !!off); };
    set("lurk", (subj.length && subj.every((a) => a.lurk) ? "伏 매복 풀기" : "伏 매복 대기") + " <kbd>C</kbd>");
    set("feint", feint > 0 ? `거짓 후퇴 ${Math.ceil(feint / k)}초` : "거짓 후퇴 <kbd>V</kbd>", feint > 0 || T.deploy);
    set("surround", "圍 포위 공격 <kbd>B</kbd>", subj.length < 2 || T.deploy);
    set("stake", `녹각 ${left.stakes} <kbd>F</kbd>`, !left.stakes);
    set("decoy", `허수아비 ${left.decoys} <kbd>G</kbd>`, !left.decoys);
  }
  document.querySelectorAll("[data-tac]").forEach((b) => b.classList.toggle("active", state.pendingOrder === "tac:" + b.dataset.tac));
  const hint = $("tacHint");
  if (hint) hint.textContent = { "tac:stake": "녹각을 세울 땅을 클릭 (기병을 막는다)", "tac:surround": "에워쌀 적 부대를 클릭 — 저마다 다른 방향을 맡는다", "tac:decoy": "허수아비를 세울 땅을 클릭 (적에게 2,500명으로 보인다)" }[state.pendingOrder] || "";
}
function issueTactic(kind) {
  const v = state.gameView; if (!v || !v.tac) return;
  if (kind === "surround" && valorSubjects(v).length < 2) { state.toast("부대를 둘 이상 고르세요 (좌드래그)", true); return; }
  if (kind === "stake" || kind === "decoy" || kind === "depot" || kind === "surround") { const key = "tac:" + kind; state.pendingOrder = state.pendingOrder === key ? null : key; updateUI(); return; }
  const subj = valorSubjects(v); if (!subj.length) { state.toast("먼저 부대를 고르세요", true); return; }
  const all = subj.every((a) => a.lurk);
  for (const a of subj) { if (kind === "lurk" && !all && a.lurk) continue; state.sendOrder({ type: "tactic", kind, armyId: a.id }); }
}
document.querySelectorAll("[data-tac]").forEach((b) => { b.onclick = () => issueTactic(b.dataset.tac); });
if ($("btnDeployGo")) $("btnDeployGo").onclick = () => { state.pendingOrder = null; state.sendOrder({ type: "tactic", kind: "ready" }); };
window.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || /^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || "")) return;
  const kind = { KeyC: "lurk", KeyV: "feint", KeyF: "stake", KeyG: "decoy", KeyB: "surround" }[e.code];
  if (kind) issueTactic(kind);
});

// 진형 버튼 — 단일/묶음 모두. 전환에는 재정렬 시간이 걸린다(서버가 타이머를 건다).
document.querySelectorAll("#orders button[data-form]").forEach((b) => {
  b.onclick = () => {
    const ids = commandIds();
    const f = b.dataset.form;
    for (const armyId of ids) {
      state.sendOrder({ type: "formation", armyId, formation: f }, (v) => {
        const a = v.armies.find((x) => x.id === armyId);
        if (a && a.formation !== f) { a.formation = f; a.forming = true; }
      });
    }
    updateUI();
  };
});

// Army policy buttons
document.querySelectorAll("#orders button[data-policy]").forEach((b) => {
  b.onclick = () => {
    if (!state.selected || state.selected.kind !== "army") return;
    const armyId = state.selected.id;
    const k = b.dataset.policy;
    // These kinds need no target — fire immediately.
    if (k === "manual" || k === "hunt" || k === "auto" || k === "expand" || k === "conquer") {
      state.sendOrder({ type: "army:policy", armyId, kind: k }, (v) => {
        const a = v.armies.find((x) => x.id === armyId);
        if (a) a.policy = { kind: k };
      });
      state.pendingOrder = null;
    } else {
      // guard / siege need a city target click.
      state.pendingOrder = "policy:" + k;
    }
    updateUI();
  };
});

// Empire policy modal
$("btnEmpire").onclick = () => {
  $("empireModal").classList.remove("hidden");
  refreshEmpireModal();
};
$("btnEmpireClose").onclick = () => $("empireModal").classList.add("hidden");
function refreshEmpireModal() {
  const v = state.gameView;
  if (!v || !v.empire) return;
  // 전공 + 행정 효율 + 약자 보너스 라인.
  const statsEl = document.getElementById("empireStats");
  if (statsEl && v.empire.stats) {
    const st = v.empire.stats;
    const oh = v.empire.overheadMul != null && v.empire.overheadMul < 1
      ? ` · 행정효율 ${Math.round(v.empire.overheadMul * 100)}%` : "";
    const ud = v.empire.underdog ? ` · <span style="color:#7fd07f">민심 결집 +30%</span>` : "";
    statsEl.innerHTML = `⚔ 적 격멸 ${st.kills.toLocaleString()} · 아군 손실 ${st.losses.toLocaleString()} · 점령 ${st.citiesTaken}성${oh}${ud}`;
  }
  // 장수 명단: 출전 중 / 대기 / 회복 중.
  const genEl = document.getElementById("empireGenerals");
  if (genEl && v.empire.generals) {
    const rows = v.empire.generals.map((g) => {
      const status = g.resting ? '<span style="color:#9a8868">회복</span>'
        : g.armyId ? '<span style="color:#7fd07f">출전</span>'
        : '<span style="color:#ffd060">대기</span>';
      return `<span style="display:inline-block; margin:1px 6px 1px 0; font-size:11px">★${g.name} <span class="muted">무${g.war} 통${g.lead} 지${g.int}</span> ${status}</span>`;
    }).join("");
    genEl.innerHTML = rows
      ? `<div class="group-label" style="margin-bottom:2px">장수 (${v.empire.generals.length})</div>${rows}`
      : "";
  }
  const ratios = v.empire.roleRatios || { guard: 0.4, expand: 0.4, conquer: 0.2 };
  document.querySelectorAll('.pol').forEach((b) => {
    const pol = b.dataset.pol, val = b.dataset.val;
    let cur = null;
    if (pol === "tax") cur = v.empire.taxRate;
    else if (pol === "conscript") cur = v.empire.conscription;
    else if (pol === "posture") cur = v.empire.posture;
    else if (pol === "autoFormCap") cur = String(v.empire.autoFormCap);
    else if (pol === "internalMode") cur = v.empire.internalMode;
    b.classList.toggle("active", cur === val);
  });
  // Role ratio button highlight: pick the bucket closest to each role's % (in 20-step ladder).
  document.querySelectorAll(".ratio").forEach((b) => {
    const r = b.dataset.r;
    const v100 = Math.round((ratios[r] || 0) * 100);
    const buckets = [0, 20, 40, 60, 80];
    const closest = buckets.reduce((a, c) => Math.abs(c - v100) < Math.abs(a - v100) ? c : a, 0);
    b.classList.toggle("active", parseInt(b.dataset.v, 10) === closest);
  });
  const sumLine = document.getElementById("ratioSummary");
  if (sumLine) {
    const g = Math.round((ratios.guard || 0) * 100);
    const e = Math.round((ratios.expand || 0) * 100);
    const c = Math.round((ratios.conquer || 0) * 100);
    sumLine.textContent = `현재: 수비 ${g} / 평정 ${e} / 공격 ${c}`;
  }
  if (btnDOn)  btnDOn.classList.toggle("active",  !!v.empire.autoDelegate);
  if (btnDOff) btnDOff.classList.toggle("active", !v.empire.autoDelegate);
  if (btnAFOn)  btnAFOn.classList.toggle("active",  !!v.empire.autoForm);
  if (btnAFOff) btnAFOff.classList.toggle("active", !v.empire.autoForm);
  if (btnIOn)  btnIOn.classList.toggle("active",  !!v.empire.autoInternal);
  if (btnIOff) btnIOff.classList.toggle("active", !v.empire.autoInternal);

  // 공격 대상 세력 — render dynamically since the faction list is per-game.
  const tgtRow = document.getElementById("conquerTargetRow");
  if (tgtRow) {
    const cur = v.empire.conquerTargetId || null;
    // Hide eliminated factions — once they've lost all cities, listing them as
    // a target is just noise (the conquer policy would never find a matching
    // city anyway, and the player can't attack a vanished empire).
    const others = (v.factions || []).filter((f) => f.id !== v.you && !f.eliminated);
    const buttons = [
      `<button class="conqTgt" data-tgt="">전체</button>`,
      ...others.map((f) =>
        `<button class="conqTgt" data-tgt="${f.id}" style="border-color:${f.color || '#888'}">${f.name}</button>`
      ),
    ].join("");
    if (tgtRow.dataset.lastList !== buttons) {
      tgtRow.innerHTML = buttons;
      tgtRow.dataset.lastList = buttons;
      tgtRow.querySelectorAll(".conqTgt").forEach((b) => {
        b.onclick = () => {
          const tgt = b.dataset.tgt || null;
          state.sendOrder(
            { type: "empire:delegate", conquerTargetId: tgt },
            (vw) => { vw.empire.conquerTargetId = tgt; }
          );
        };
      });
    }
    tgtRow.querySelectorAll(".conqTgt").forEach((b) => {
      const tgt = b.dataset.tgt || null;
      b.classList.toggle("active", tgt === cur);
    });
  }
}
document.querySelectorAll('.pol').forEach((b) => {
  b.onclick = () => {
    const pol = b.dataset.pol, val = b.dataset.val;
    let ord, mut;
    if (pol === "tax") { ord = { type: "empire:policy", taxRate: val }; mut = (v) => { v.empire.taxRate = val; }; }
    else if (pol === "conscript") { ord = { type: "empire:policy", conscription: val }; mut = (v) => { v.empire.conscription = val; }; }
    else if (pol === "posture") { ord = { type: "empire:posture", posture: val }; mut = (v) => { v.empire.posture = val; }; }
    else if (pol === "autoFormCap") {
      const iv = parseInt(val, 10);
      ord = { type: "empire:delegate", autoFormCap: iv };
      mut = (v) => { v.empire.autoFormCap = iv; };
    }
    else if (pol === "internalMode") {
      ord = { type: "empire:delegate", internalMode: val };
      mut = (v) => { v.empire.internalMode = val; };
    }
    if (ord) state.sendOrder(ord, mut);
  };
});

// Role ratio buttons — clicking one sets that role's % (in 20-step ladder),
// the other two roles share the remainder proportionally to their current ratio.
document.querySelectorAll(".ratio").forEach((b) => {
  b.onclick = () => {
    const v = state.gameView;
    if (!v || !v.empire) return;
    const cur = { ...(v.empire.roleRatios || { guard: 0.4, expand: 0.4, conquer: 0.2 }) };
    const r = b.dataset.r;
    const newVal = (parseInt(b.dataset.v, 10) || 0) / 100;
    const otherRoles = ["guard", "expand", "conquer"].filter((x) => x !== r);
    const otherSum = otherRoles.reduce((s, x) => s + (cur[x] || 0), 0);
    const remaining = Math.max(0, 1 - newVal);
    const next = { guard: 0, expand: 0, conquer: 0 };
    next[r] = newVal;
    if (otherSum > 0) {
      for (const x of otherRoles) next[x] = (cur[x] || 0) / otherSum * remaining;
    } else {
      for (const x of otherRoles) next[x] = remaining / 2;
    }
    state.sendOrder(
      { type: "empire:delegate", roleRatios: next },
      (vw) => { vw.empire.roleRatios = next; }
    );
  };
});

const btnDOn = document.getElementById("btnDelegateOn");
const btnDOff = document.getElementById("btnDelegateOff");
const btnDApply = document.getElementById("btnDelegateApply");
const btnAFOn = document.getElementById("btnAutoFormOn");
const btnAFOff = document.getElementById("btnAutoFormOff");
if (btnAFOn) btnAFOn.onclick = () => state.sendOrder(
  { type: "empire:delegate", autoForm: true },
  (v) => { v.empire.autoForm = true; }
);
if (btnAFOff) btnAFOff.onclick = () => state.sendOrder(
  { type: "empire:delegate", autoForm: false },
  (v) => { v.empire.autoForm = false; }
);

const btnIOn = document.getElementById("btnInternalOn");
const btnIOff = document.getElementById("btnInternalOff");
if (btnIOn) btnIOn.onclick = () => state.sendOrder(
  { type: "empire:delegate", autoInternal: true },
  (v) => { v.empire.autoInternal = true; }
);
if (btnIOff) btnIOff.onclick = () => state.sendOrder(
  { type: "empire:delegate", autoInternal: false },
  (v) => { v.empire.autoInternal = false; }
);
if (btnDOn)  btnDOn.onclick  = () => state.sendOrder(
  { type: "empire:delegate", autoDelegate: true },
  (v) => { v.empire.autoDelegate = true; }
);
if (btnDOff) btnDOff.onclick = () => state.sendOrder(
  { type: "empire:delegate", autoDelegate: false },
  (v) => { v.empire.autoDelegate = false; }
);
if (btnDApply) btnDApply.onclick = () => state.sendOrder(
  { type: "empire:delegate", applyToAll: true },
  (v) => {
    // Optimistic: distribute current armies across guard/expand/conquer to match roleRatios.
    const ratios = v.empire.roleRatios || { guard: 0.4, expand: 0.4, conquer: 0.2 };
    const own = (v.armies || []).filter((a) => a.ownerId === v.you && a.policy?.kind !== "manual");
    own.sort((a, b) => b.strength - a.strength);
    const total = own.reduce((s, a) => s + a.strength, 0) || 1;
    const targets = {
      guard:   total * (ratios.guard   || 0),
      expand:  total * (ratios.expand  || 0),
      conquer: total * (ratios.conquer || 0),
    };
    const filled = { guard: 0, expand: 0, conquer: 0 };
    const cities = (v.cities || []).filter((c) => c.mine);
    for (const a of own) {
      let pick = "expand", best = -Infinity;
      for (const r of ["guard", "expand", "conquer"]) {
        const sh = targets[r] - filled[r];
        if (sh > best) { best = sh; pick = r; }
      }
      filled[pick] += a.strength;
      if (pick === "guard" && cities.length) {
        const home = cities.reduce((bestC, c) => {
          const dB = Math.hypot(bestC.x - a.x, bestC.y - a.y);
          const dC = Math.hypot(c.x - a.x, c.y - a.y);
          return dC < dB ? c : bestC;
        }, cities[0]);
        a.policy = { kind: "guard", cityId: home.id };
      } else if (pick === "conquer") {
        a.policy = { kind: "conquer" };
      } else {
        a.policy = { kind: "expand" };
      }
    }
  }
);

// Armies modal
const btnArmies = $("btnArmies");
const btnArmiesClose = $("btnArmiesClose");
if (btnArmies) {
  btnArmies.onclick = () => {
    $("armiesModal").classList.remove("hidden");
    refreshArmiesModal();
  };
}
if (btnArmiesClose) btnArmiesClose.onclick = () => $("armiesModal").classList.add("hidden");

// Empire-wide deployment UI: pick how many of the empire's reservists to mobilize.
// Server splits the amount across cities, picks unit type by role, and assigns each
// new unit a role per the empire's roleRatios when autoDelegate is on (else "수비").
state.deployUI = state.deployUI || { fraction: 0.25, unitType: "mixed" };
if (!state.deployUI.unitType) state.deployUI.unitType = "mixed";

function renderArmiesNewForm() {
  const v = state.gameView;
  const root = $("armiesNewForm");
  if (!v || !v.empire) { root.innerHTML = ""; return; }
  const ownCities = v.cities.filter((c) => c.mine);
  if (ownCities.length === 0) {
    root.innerHTML = '<div class="muted small">소유한 도시가 없습니다.</div>';
    return;
  }
  const withBarracks = ownCities.filter((c) => c.buildings && c.buildings.barracks >= 1).length;

  const mp = v.empire.manpower | 0;
  const f = Math.max(0, Math.min(1, state.deployUI.fraction));
  const utype = state.deployUI.unitType;
  // gold per soldier and mp per soldier per type (mixed = ~70% inf / 30% cav blend).
  const goldPerSoldier = utype === "cavalry" ? 0.62 : utype === "infantry" ? 0.18 : utype === "crossbow" ? 0.42 : 0.30;
  const mpPer = utype === "cavalry" ? 1.3 : utype === "infantry" ? 1.0 : utype === "archer" ? 1.05 : utype === "crossbow" ? 1.1 : 1.07;
  const mpToSpend = Math.floor(mp * f);
  // soldiers we'll actually field given the mp budget and the per-soldier mp cost.
  const amount = Math.floor(mpToSpend / mpPer);
  const goldEst = Math.ceil(amount * goldPerSoldier);
  const ratios = v.empire.roleRatios || { guard: 0.4, expand: 0.4, conquer: 0.2 };
  const delegated = !!v.empire.autoDelegate;

  const fractions = [0.10, 0.25, 0.50, 0.75, 1.00];
  const fracBtns = fractions.map((fr) =>
    `<button data-frac="${fr}" class="${Math.abs(fr - f) < 0.01 ? 'active' : ''}">${Math.round(fr * 100)}%</button>`
  ).join("");

  const typeBtns = [
    { k: "mixed",   label: "혼합" },
    { k: "infantry", label: "보병" },
    { k: "cavalry",  label: "기병" },
    { k: "archer",   label: "궁병" },
    { k: "crossbow", label: "노병" },
  ].map((t) => `<button data-utype="${t.k}" class="${utype === t.k ? 'active' : ''}">${t.label}</button>`).join("");

  const ratioLine = delegated
    ? `위임 ON: 수비 ${Math.round(ratios.guard * 100)} / 평정 ${Math.round(ratios.expand * 100)} / 공격 ${Math.round(ratios.conquer * 100)}`
    : `위임 OFF: 모두 수비군으로 본거지 주둔 (황제 정책에서 위임 ON으로 변경 가능)`;

  const barracksLine = withBarracks > 0
    ? `병영 보유 ${withBarracks}/${ownCities.length} 도시 (병영 도시는 +20%/단계 빠르게 편성)`
    : `병영이 있는 도시 없음 — 동원 가능하지만 편성이 느립니다`;
  // In-flight formations across all owned cities — so the player can SEE that
  // the 동원 button actually started something (it queues into city build queues
  // and trains over several sim days).
  const queueRows = [];
  for (const c of ownCities) {
    const items = (c.buildQueue || []).filter((q) => q.kind === "formation" || q.kind === "unit");
    items.forEach((q, i) => {
      const pct = Math.min(100, (q.progress / Math.max(0.001, q.total)) * 100);
      const remaining = Math.max(0, q.total - q.progress);
      const headOfQueue = i === 0; // only first item in city's queue is actually being worked
      const note = headOfQueue ? `${remaining.toFixed(1)}일 남음` : `대기중`;
      queueRows.push(`
        <div class="deploy-q-row">
          <div class="deploy-q-meta">
            <span class="deploy-q-city">${c.name}</span>
            <span class="deploy-q-label">${q.label}</span>
            <span class="deploy-q-eta ${headOfQueue ? '' : 'muted'}">${note}</span>
          </div>
          <div class="deploy-q-bar"><div style="width:${pct.toFixed(0)}%"></div></div>
        </div>
      `);
    });
  }
  const queueBlock = queueRows.length > 0
    ? `<div class="deploy-q-list">${queueRows.join("")}</div>`
    : `<div class="muted small" style="padding:4px 0">진행 중인 편성이 없습니다</div>`;

  root.innerHTML = `
    <div class="muted small" style="margin-bottom:6px">예비군 ${mp.toLocaleString()}명 · 황금 ${(v.empire.gold|0).toLocaleString()}</div>
    <div class="muted small" style="margin-bottom:4px">병종</div>
    <div class="form-row">${typeBtns}</div>
    <div class="muted small" style="margin:6px 0 4px">동원 비율</div>
    <div class="form-row">${fracBtns}</div>
    <div class="muted small" style="padding:4px 0">
      → ${amount.toLocaleString()}명 동원 · 약 💰${goldEst.toLocaleString()}
      ${({ cavalry: " · 기병은 장정 1.3배 소모", archer: " · 사거리 7, 붙잡히면 약함", crossbow: " · 사거리 5, 기병에 강함" })[utype] || ""}
    </div>
    <div class="muted small" style="padding:0 0 4px">${ratioLine}</div>
    <div class="muted small" style="padding:0 0 6px">${barracksLine}</div>
    <button id="armiesDeployBtn" style="background:#8a572b; width:100%" ${amount >= 400 ? '' : 'class="disabled"'}>동원</button>
    <div class="muted small" style="margin:10px 0 4px">편성 진행 (${queueRows.length})</div>
    ${queueBlock}
  `;

  root.querySelectorAll("button[data-frac]").forEach((b) => {
    b.onclick = () => {
      state.deployUI.fraction = parseFloat(b.dataset.frac);
      renderArmiesNewForm();
    };
  });
  root.querySelectorAll("button[data-utype]").forEach((b) => {
    b.onclick = () => {
      state.deployUI.unitType = b.dataset.utype;
      renderArmiesNewForm();
    };
  });
  $("armiesDeployBtn").onclick = () => {
    if (amount < 400) return;
    // Send the manpower budget (mp * fraction). Server interprets `amount` as the
    // manpower pool to spend and chunks it into units of the chosen type.
    const mpToSpend = Math.floor(mp * f);
    state.sendOrder(
      { type: "empire:deploy", amount: mpToSpend, unitType: utype },
      (vw) => {
        vw.empire.manpower = Math.max(0, vw.empire.manpower - mpToSpend);
      }
    );
  };
}

function refreshArmiesModal() {
  const v = state.gameView;
  if (!v) return;
  renderArmiesNewForm();
  const own = v.armies.filter((a) => a.ownerId === v.you);
  const total = own.reduce((s, a) => s + a.strength, 0) || 1;
  const sumByPolicy = (k) => own.filter((a) => (a.policy?.kind || "manual") === k).reduce((s, a) => s + a.strength, 0);
  const guard = sumByPolicy("guard");
  const auto  = sumByPolicy("auto");
  const conq  = sumByPolicy("conquer");
  const siege = sumByPolicy("siege");
  const hunt  = sumByPolicy("hunt");
  const manual = sumByPolicy("manual");
  const delegate = auto + siege + hunt;

  $("armiesSummary").innerHTML = `총 ${own.length} 부대 / ${total.toLocaleString()} 명`;

  const bar = $("armiesBars");
  function seg(label, val, color) {
    const pct = (val / total * 100);
    if (pct < 0.5) return "";
    return `<div style="background:${color}; flex-basis:${pct}%">${label} ${Math.round(pct)}%</div>`;
  }
  // expand replaces the legacy "auto" bucket; treat both as 평정 visually.
  const expand = sumByPolicy("expand") + auto;
  bar.innerHTML = `<div class="army-bar">
    ${seg("수비", guard, "#3a78d9")}
    ${seg("평정", expand, "#9c7a4a")}
    ${seg("공격", conq, "#d94a3a")}
    ${seg("직접", manual, "#6b9c5a")}
  </div>`;

  const list = $("armiesList");
  list.innerHTML = "";
  const sorted = own.slice().sort((a, b) => b.strength - a.strength);
  for (const a of sorted) {
    const row = document.createElement("div");
    row.className = "army-row";
    const polKind = a.policy?.kind || "manual";
    row.innerHTML = `
      <div class="meta">
        <div class="nm">${a.name}</div>
        <div class="sub">${typeLabel(a.type)} · ${a.strength.toLocaleString()} · ${stateLabel(a.state)} · 사기 ${Math.round(a.morale)}</div>
      </div>
      <div class="actions">
        <button data-r="guard" ${polKind === "guard" ? 'class="active"' : ''}>수비</button>
        <button data-r="expand" ${(polKind === "expand" || polKind === "auto") ? 'class="active"' : ''}>평정</button>
        <button data-r="conquer" ${polKind === "conquer" ? 'class="active"' : ''}>공격</button>
        <button data-r="manual" ${polKind === "manual" ? 'class="active"' : ''}>직접</button>
      </div>
    `;
    // Click row (not buttons) → focus map.
    row.addEventListener("click", (ev) => {
      if (ev.target.tagName === "BUTTON") return;
      state.camera.x = a.x;
      state.camera.y = a.y;
      state.selected = { kind: "army", id: a.id };
      $("armiesModal").classList.add("hidden");
      updateUI();
    });
    // Role buttons (optimistic)
    row.querySelectorAll("button[data-r]").forEach((b) => {
      b.onclick = (ev) => {
        ev.stopPropagation();
        const kind = b.dataset.r;
        if (kind === "guard") {
          const cities = v.cities.filter((c) => c.mine);
          if (!cities.length) return;
          const home = cities.reduce((best, c) => {
            const dB = Math.hypot(best.x - a.x, best.y - a.y);
            const dC = Math.hypot(c.x - a.x, c.y - a.y);
            return dC < dB ? c : best;
          }, cities[0]);
          state.sendOrder(
            { type: "army:policy", armyId: a.id, kind: "guard", cityId: home.id },
            (vw) => {
              const target = vw.armies.find((x) => x.id === a.id);
              if (target) target.policy = { kind: "guard", cityId: home.id };
            }
          );
        } else {
          state.sendOrder(
            { type: "army:policy", armyId: a.id, kind },
            (vw) => {
              const target = vw.armies.find((x) => x.id === a.id);
              if (target) target.policy = { kind };
            }
          );
        }
      };
    });
    list.appendChild(row);
  }
}

// === 계략 =================================================================
// 서버가 STRATAGEMS 정의(비용/사거리/대기일/설명)를 스냅샷에 실어 보내므로
// 클라이언트는 값을 따로 들고 있지 않는다 — 밸런스를 서버에서만 고치면 된다.
function stratDefs() {
  const v = state.gameView;
  return (v && v.stratagems) || {};
}

// 왜 못 쓰는지 문자열로 돌려준다 (null = 사용 가능). 서버 canUse 와 같은 순서로
// 검사해 화면과 실제 판정이 어긋나지 않게 한다.
function stratBlockReason(army, v, def) {
  if (!army) return "부대를 선택하세요";
  if (!army.gen && !def.noGen) return "장수가 없는 부대는 계략을 쓸 수 없습니다";
  if (army.strength < def.minStrength) return `병력 ${def.minStrength.toLocaleString()} 이상 필요`;
  if (army.stratCd > 0) return `재정비 ${Math.ceil(army.stratCd)}일 남음`;
  if (v.empire && v.empire.gold < def.gold) return `금 ${def.gold} 부족`;
  return null;
}

function updateStratButtons(army, v) {
  const defs = stratDefs();
  document.querySelectorAll("#orders button[data-strat]").forEach((b) => {
    const def = defs[b.dataset.strat];
    if (!def) { b.classList.add("disabled"); return; }
    const reason = stratBlockReason(army, v, def);
    b.classList.toggle("disabled", !!reason);
    b.title = reason
      ? `${def.name} — ${reason}`
      : `${def.name} (금 ${def.gold}, 사거리 ${def.shootRange && army && /archer|crossbow/.test(army.type) ? def.shootRange : def.range}, 대기 ${def.cooldownDays}일)
${def.desc}`;
  });

  // 계략 줄 옆 상태 표시: 장수 지력과 대기 상태.
  const st = $("stratState");
  if (st) {
    if (!army) st.textContent = "";
    else if (!army.gen) st.textContent = "· 장수 없음";
    else if (army.stratCd > 0) st.textContent = `· 재정비 ${Math.ceil(army.stratCd)}일`;
    else st.textContent = `· 지력 ${army.gen.int}`;
  }

  const hint = $("stratHint");
  if (!hint) return;
  const pending = typeof state.pendingOrder === "string" && state.pendingOrder.startsWith("strat:")
    ? state.pendingOrder.slice("strat:".length) : null;
  if (!pending) { hint.textContent = ""; return; }
  const def = defs[pending];
  if (pending === "ambush") hint.textContent = `매복할 타일을 클릭 (숲·구릉·산·늪, ${def.range}칸 이내)`;
  else if (pending === "fire" && v.fire) hint.textContent = `불을 놓을 땅을 클릭 (${army && /archer|crossbow/.test(army.type) ? def.shootRange : def.range}칸 이내). 지금 ${v.fire.name}`;
  else if (pending === "raid") hint.textContent = `적 부대 또는 적 도시를 클릭 (${def.range}칸 이내)`;
  else hint.textContent = `적 부대를 클릭 (${def.range}칸 이내)`;
}

document.querySelectorAll("#orders button[data-strat]").forEach((b) => {
  b.onclick = () => {
    const v = state.gameView;
    if (!v || !state.selected || state.selected.kind !== "army") return;
    const army = v.armies.find((a) => a.id === state.selected.id);
    const def = stratDefs()[b.dataset.strat];
    if (!def) return;
    const reason = stratBlockReason(army, v, def);
    if (reason) { state.toast(reason, true); return; }
    const key = "strat:" + b.dataset.strat;
    state.pendingOrder = state.pendingOrder === key ? null : key;
    updateUI();
  };
});

// === 외교 =================================================================
const REL_LABEL = { war: "전쟁", truce: "휴전", alliance: "동맹" };

if ($("btnDiplo")) {
  $("btnDiplo").onclick = () => {
    $("diploModal").classList.remove("hidden");
    refreshDiploModal();
  };
}
if ($("btnDiploClose")) $("btnDiploClose").onclick = () => $("diploModal").classList.add("hidden");

function refreshDiploModal() {
  const v = state.gameView;
  if (!v || !v.diplo) return;
  const d = v.diplo;

  const meEl = $("diploMyPower");
  if (meEl) {
    const strongest = d.rels.filter((r) => !r.eliminated).reduce((m, r) => Math.max(m, r.power), 0);
    const lead = d.myPower >= strongest;
    meEl.innerHTML = `내 국력 <b style="color:#e9c779">${d.myPower.toLocaleString()}</b>`
      + (lead ? ' · <span style="color:#7fd07f">천하 최강</span>' : "")
      + ' <span class="muted">(국력 = 도시 + 병력)</span>';
  }

  // 받은 제안 — 수락/거절.
  const inc = $("diploIncoming");
  const list = $("diploList");
  if (!inc || !list) return;
  inc.innerHTML = "";
  for (const p of d.incoming) {
    const div = document.createElement("div");
    div.className = "diplo-prop";
    const tribute = (p.gold || p.food)
      ? ` <span class="muted">(조공 금 ${p.gold} 군량 ${p.food})</span>` : "";
    div.innerHTML = `<div><b style="color:#e9c779">${p.fromName}</b>의 `
      + `<b>${REL_LABEL[p.kind]}</b> 제안${tribute}</div>`
      + `<div class="muted small">D${p.expiresDay}까지 유효</div>`
      + `<div class="acts"><button data-acc="1">수락</button>`
      + `<button class="ghost" data-acc="0">거절</button></div>`;
    div.querySelectorAll("button").forEach((btn) => {
      btn.onclick = () => {
        state.sendOrder({ type: "diplo:respond", proposalId: p.id, accept: btn.dataset.acc === "1" });
        refreshDiploModal();
      };
    });
    inc.appendChild(div);
  }

  // 세력 목록.
  list.innerHTML = "";
  for (const r of d.rels) {
    const row = document.createElement("div");
    row.className = "diplo-row " + (r.eliminated ? "dead" : r.state);
    const ratio = r.power / Math.max(1, d.myPower);
    const ratioTxt = r.eliminated ? "멸망"
      : ratio > 1.3 ? `<span style="color:#ff8866">우세 ×${ratio.toFixed(1)}</span>`
      : ratio < 0.77 ? `<span style="color:#7fd07f">열세 ×${ratio.toFixed(1)}</span>`
      : `대등 ×${ratio.toFixed(1)}`;
    const until = r.state === "truce" && r.untilDay ? ` · D${r.untilDay}까지` : "";
    const outgoing = d.outgoing.find((o) => o.toId === r.id);
    row.innerHTML =
      `<div class="head">`
      + `<span class="swatch" style="background:${r.color || "#888"}"></span>`
      + `<span class="nm">${r.name}</span>`
      + `<span class="rel ${r.state}">${REL_LABEL[r.state] || r.state}${until}</span>`
      + `</div>`
      + `<div class="bars">국력 ${r.power.toLocaleString()} · ${ratioTxt} · 신의 ${r.trust}`
      + (outgoing ? ` · <span style="color:#e9c779">${REL_LABEL[outgoing.kind]} 제안 대기 중</span>` : "")
      + `</div>`;

    const acts = document.createElement("div");
    acts.className = "acts";
    const dead = r.eliminated;
    const friendly = r.state === "truce" || r.state === "alliance";

    function actBtn(label, disabled, handler, ghost) {
      const b = document.createElement("button");
      b.textContent = label;
      if (ghost) b.className = "ghost";
      if (disabled || dead) b.classList.add("disabled");
      else b.onclick = handler;
      return b;
    }

    acts.appendChild(actBtn("휴전 제안", r.state === "truce" || !!outgoing, () => {
      state.sendOrder({ type: "diplo:propose", toId: r.id, kind: "truce" });
      refreshDiploModal();
    }));
    acts.appendChild(actBtn("동맹 제안", r.state === "alliance" || !!outgoing, () => {
      state.sendOrder({ type: "diplo:propose", toId: r.id, kind: "alliance" });
      refreshDiploModal();
    }));
    // 조공: 보유 금의 10% 를 한 번에 보낸다 (신의 상승 + 원한 완화).
    const tributeAmt = Math.max(50, Math.floor((v.empire ? v.empire.gold : 0) * 0.1));
    acts.appendChild(actBtn(`조공 ${tributeAmt}G`, !v.empire || v.empire.gold < tributeAmt, () => {
      state.sendOrder({ type: "diplo:tribute", toId: r.id, gold: tributeAmt });
      refreshDiploModal();
    }, true));
    acts.appendChild(actBtn("협정 파기", !friendly, () => {
      state.sendOrder({ type: "diplo:break", toId: r.id });
      refreshDiploModal();
    }, true));

    row.appendChild(acts);
    list.appendChild(row);
  }
}

// === 음성 채팅 UI =========================================================
// 같은 마크업을 대기실(#voiceRoom)과 게임 중 모달(#voiceGame) 두 곳에 그린다.
// 참가자 목록은 서버가 room:state 로 내려주는 voice 상태(state.room)를 읽는다.
if ($("btnVoice")) {
  $("btnVoice").onclick = () => {
    $("voiceModal").classList.remove("hidden");
    renderVoice();
  };
}
if ($("btnVoiceClose")) $("btnVoiceClose").onclick = () => $("voiceModal").classList.add("hidden");

function voiceBoxHTML() {
  const V = state.voice;
  if (!V) return "";
  const room = state.room;
  const humans = room ? room.players.filter((p) => !p.isBot) : [];
  const reason = V.unsupportedReason();

  let head;
  if (reason) {
    head = `<div class="voice-err">🎙 사용 불가 — ${reason}</div>`;
  } else {
    const joinLabel = V.connecting ? "연결 중…" : (V.active ? "나가기" : "음성 참가");
    head = `<div class="voice-ctl">`
      + `<button data-vc="toggle" class="${V.active ? "ghost" : ""}"${V.connecting ? " disabled" : ""}>${joinLabel}</button>`
      + (V.active
        ? `<button data-vc="mute" class="${V.muted ? "" : "ghost"}">${V.muted ? "🔇 마이크 꺼짐" : "🎙 마이크 켜짐"}</button>`
          + `<button data-vc="deafen" class="${V.deafened ? "" : "ghost"}">${V.deafened ? "🔈 소리 꺼짐" : "🔊 소리 켜짐"}</button>`
        : "")
      + `</div>`;
    if (V.error) head += `<div class="voice-err">${V.error}</div>`;
  }

  let rows = "";
  for (const p of humans) {
    const mine = p.id === state.playerId;
    const inVoice = p.voice && p.voice.on;
    const speaking = inVoice && !((mine ? V.muted : p.voice.muted)) && V.isSpeaking(p.id);
    let statusTxt, statusCls = "";
    if (!inVoice) { statusTxt = "미참가"; statusCls = "off"; }
    else if (mine) { statusTxt = V.muted ? "내 마이크 꺼짐" : "통화 중"; }
    else {
      const st = V.peerStatus(p.id);
      statusTxt = st === "connected" ? (p.voice.muted ? "음소거" : "통화 중")
        : st === "failed" ? "연결 실패"
        : V.active ? "연결 중…" : "참가 중";
      if (st === "failed") statusCls = "bad";
    }
    rows += `<div class="voice-row${speaking ? " speaking" : ""}${inVoice ? "" : " idle"}">`
      + `<span class="dot"></span>`
      + `<span class="nm">${p.name}${mine ? " (나)" : ""}</span>`
      + `<span class="st ${statusCls}">${(inVoice && ((mine && V.muted) || (!mine && p.voice.muted))) ? "🔇 " : ""}${statusTxt}</span>`
      + `</div>`;
  }
  if (!rows) rows = `<div class="muted small">참가자가 없습니다</div>`;
  return head + `<div class="voice-list">${rows}</div>`;
}

function bindVoiceBox(el) {
  el.querySelectorAll("[data-vc]").forEach((b) => {
    b.onclick = () => {
      const V = state.voice;
      if (b.dataset.vc === "toggle") V.toggle();
      else if (b.dataset.vc === "mute") V.toggleMute();
      else if (b.dataset.vc === "deafen") V.toggleDeafen();
    };
  });
}

function renderVoice() {
  const V = state.voice;
  if (!V) return;
  const html = voiceBoxHTML();
  for (const id of ["voiceRoom", "voiceGame"]) {
    const el = $(id);
    if (!el) continue;
    // 눌리는 순간 innerHTML 을 갈아치우면 click 이 유실된다 (_pressActive 주석 참고).
    if (_pressActive) continue;
    el.innerHTML = html;
    bindVoiceBox(el);
  }
  // HUD 버튼: 참가 인원 수 + 내 마이크 상태 + 말하는 사람 있으면 초록.
  const btn = $("btnVoice");
  if (btn) {
    const room = state.room;
    const n = room ? room.players.filter((p) => !p.isBot && p.voice && p.voice.on).length : 0;
    btn.textContent = V.active ? (V.muted ? "🔇" : "🎙") + " " + n : "🎙";
    const anySpeaking = room
      ? room.players.some((p) => !p.isBot && p.voice && p.voice.on && V.isSpeaking(p.id))
      : false;
    btn.classList.toggle("speaking", !!anySpeaking);
    btn.classList.toggle("active", !!V.active);
  }
}
state.renderVoice = renderVoice;
renderVoice();

// Auto-refresh open modals on every state update.
const _origUpdate = state.updateUI;
state.updateUI = function () {
  _origUpdate();
  // Skip rebuilds while a button is held — see _pressActive comment near top.
  // refreshEmpireModal only toggles .active classes (no innerHTML wipe), so it's safe always.
  if (!$("empireModal").classList.contains("hidden")) refreshEmpireModal();
  if (!_pressActive && !$("armiesModal").classList.contains("hidden")) refreshArmiesModal();
};
})();
