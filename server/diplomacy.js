"use strict";

// === 외교 시스템 ============================================================
// 세력 간 관계는 기본이 전쟁(war)이다. 여기에 두 가지 협정을 얹는다.
//
//   truce(휴전)    — 20일 한정. 서로 교전/점령 불가. 만료되면 자동으로 전쟁 복귀.
//   alliance(동맹) — 기한 없음. 휴전 효과 + 시야 공유. 파기해야만 끝난다.
//
// 신의(trust, 0~100)는 쌍마다 하나. 조공을 보내면 오르고, 협정을 깨면 크게
// 떨어진다. 봇은 이 값과 세력 균형을 보고 제안을 수락/거절/배신한다.
//
// 승리 조건은 그대로 "최후의 1세력"이다. 그래서 동맹은 언젠가 반드시 깨야 하는
// 계약이고, 생존자가 전부 우방만 남으면 자동으로 파기된다(최후의 결전).

const TRUCE_DAYS = 20;
const PROPOSAL_TTL_DAYS = 5;
const BOT_DIPLO_INTERVAL = 12;  // 봇이 먼저 제안을 시도하는 주기 (일)

function relKey(a, b) { return a < b ? a + "|" + b : b + "|" + a; }

function initDiplo(game) {
  game.diplo = { rels: {}, proposals: [], _nextId: 1 };
}

function getRel(game, a, b) {
  if (!game.diplo) initDiplo(game);
  if (a === b) return { state: "self", untilDay: 0, trust: 100 };
  return game.diplo.rels[relKey(a, b)] || { state: "war", untilDay: 0, trust: 50 };
}

function putRel(game, a, b, patch) {
  if (!game.diplo) initDiplo(game);
  const k = relKey(a, b);
  const cur = game.diplo.rels[k] || { state: "war", untilDay: 0, trust: 50 };
  game.diplo.rels[k] = Object.assign(cur, patch);
  return game.diplo.rels[k];
}

// 우방 = 휴전 또는 동맹. 전투/점령/보급차단 판정이 전부 이걸 본다.
function areFriendly(game, a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const s = getRel(game, a, b).state;
  return s === "truce" || s === "alliance";
}
function areAllied(game, a, b) {
  if (!a || !b || a === b) return false;
  return getRel(game, a, b).state === "alliance";
}

function adjustTrust(game, a, b, delta) {
  const cur = getRel(game, a, b);
  putRel(game, a, b, { trust: Math.max(0, Math.min(100, cur.trust + delta)) });
}

function factionName(game, id) {
  const f = game.factions.find((x) => x.id === id);
  return f ? f.name : id;
}

function pushDiploEvent(game, ownerId, text) {
  game.events.push({ t: game.simTime, day: game.day, ownerId, text });
}

// --- 세력 국력 지표 -------------------------------------------------------
// 도시(생산 기반) + 병력. 봇의 외교 판단은 전부 이 비율 위에서 이뤄진다.
function powerOf(game, fid) {
  let p = 0;
  for (const c of game.cities) {
    if (c.ownerId !== fid) continue;
    p += c.isCapital ? 500 : (c.minor ? 90 : 220);
  }
  for (const a of game.armies) {
    if (a.alive && a.ownerId === fid) p += a.strength * 0.35;
  }
  return p;
}

function livingFactions(game) {
  return game.factions.filter((f) => !game.eliminated[f.id]);
}

// --- 협정 체결/파기 -------------------------------------------------------

// 협정이 맺어지는 순간 상대를 향하던 진군을 멈춘다. 그대로 두면 이제 때릴 수
// 없는 도시 위에 부대가 눌러앉아 시간을 버린다.
function standDown(game, a, b) {
  for (const army of game.armies) {
    if (!army.alive) continue;
    if (army.ownerId !== a && army.ownerId !== b) continue;
    const foe = army.ownerId === a ? b : a;
    const tgtCity = army.target ? game.cityAt(army.target.x, army.target.y) : null;
    const here = game.cityAt(army.x, army.y);
    const aimedAtFoe = !!(tgtCity && tgtCity.ownerId === foe) || !!(here && here.ownerId === foe);
    if ((army.state === "attack" || army.state === "march") && aimedAtFoe) {
      army.state = "defend";
      army.path = [];
      army.target = null;
    }
    if (army.policy && army.policy.kind === "siege" && tgtCity && tgtCity.ownerId === foe) {
      army.policy = { kind: "manual" };
    }
  }
  // 위임 공격 대상이 이제 우방이면 대상 지정을 푼다.
  for (const fid of [a, b]) {
    const emp = game.empires[fid];
    const foe = fid === a ? b : a;
    if (emp && emp.conquerTargetId === foe) emp.conquerTargetId = null;
  }
}

function formPact(game, a, b, kind) {
  const untilDay = kind === "truce" ? game.day + TRUCE_DAYS : 0;
  const prior = getRel(game, a, b).pactCount || 0;
  putRel(game, a, b, { state: kind, untilDay, pactCount: prior + 1 });
  adjustTrust(game, a, b, kind === "alliance" ? 12 : 6);
  standDown(game, a, b);
  const label = kind === "alliance" ? "동맹" : ("휴전(" + TRUCE_DAYS + "일)");
  pushDiploEvent(game, a, factionName(game, b) + "와(과) " + label + " 체결");
  pushDiploEvent(game, b, factionName(game, a) + "와(과) " + label + " 체결");
}

// 협정 파기. 배신자는 신의를 잃고, 그 대가로 전군 사기가 잠시 흔들린다
// (병사들도 명분 없는 전쟁은 안다).
function breakPact(game, playerId, targetId) {
  const rel = getRel(game, playerId, targetId);
  if (rel.state !== "truce" && rel.state !== "alliance") return { ok: false, msg: "맺은 협정이 없습니다" };
  const wasAlliance = rel.state === "alliance";
  putRel(game, playerId, targetId, { state: "war", untilDay: 0 });
  adjustTrust(game, playerId, targetId, wasAlliance ? -45 : -30);
  for (const a of game.armies) {
    if (a.alive && a.ownerId === playerId) a.morale = Math.max(0, a.morale - 8);
  }
  // 제3세력도 배신을 지켜본다.
  for (const f of game.factions) {
    if (f.id === playerId || f.id === targetId) continue;
    adjustTrust(game, playerId, f.id, wasAlliance ? -12 : -6);
  }
  const emp = game.empires[targetId];
  if (emp && emp.grudges) emp.grudges[playerId] = (emp.grudges[playerId] || 0) + 400;
  pushDiploEvent(game, null,
    factionName(game, playerId) + ", " + factionName(game, targetId) + "와(과)의 "
    + (wasAlliance ? "동맹" : "휴전") + " 파기");
  return { ok: true, msg: factionName(game, targetId) + "와(과)의 협정을 파기했습니다 (전군 사기 −8)" };
}

// --- 조공 ----------------------------------------------------------------
function tribute(game, fromId, toId, opts) {
  const o = opts || {};
  const src = game.empires[fromId], dst = game.empires[toId];
  if (!src || !dst || fromId === toId) return { ok: false, msg: "대상이 잘못되었습니다" };
  const g = Math.max(0, Math.min(Math.floor(o.gold || 0), Math.floor(src.gold)));
  const f = Math.max(0, Math.min(Math.floor(o.food || 0), Math.floor(src.food)));
  if (g + f <= 0) return { ok: false, msg: "보낼 물자가 없습니다" };
  src.gold -= g; src.food -= f;
  dst.gold += g; dst.food += f;
  // 국력 대비 규모로 신의가 오른다 — 대국에 푼돈을 보내봐야 소용없다.
  const scale = (g + f * 1.5) / Math.max(200, powerOf(game, toId) * 0.25);
  adjustTrust(game, fromId, toId, Math.min(25, 4 + scale * 20));
  if (dst.grudges && dst.grudges[fromId]) dst.grudges[fromId] *= 0.7;
  pushDiploEvent(game, toId, factionName(game, fromId) + "의 조공 도착: 금 " + g + " 군량 " + f);
  pushDiploEvent(game, fromId, factionName(game, toId) + "에 조공: 금 " + g + " 군량 " + f);
  return { ok: true, msg: factionName(game, toId) + "에 조공을 보냈습니다 (신의 상승)" };
}

// --- 봇 판단 --------------------------------------------------------------
const DIFF_APPETITE = { easy: 28, normal: 0, hard: -14, brutal: -28 };

// 봇이 제안을 받았을 때의 점수. ACCEPT_THRESHOLD 초과면 수락.
//
// 핵심은 "다전선 압박"이다. 삼국지에서 화친이 성립하는 이유는 상대가 좋아서가
// 아니라 등 뒤에 다른 적이 있기 때문이다. 그래서 적대 세력 수와 제3세력 국력이
// 가장 큰 가중치를 갖는다.
const ACCEPT_THRESHOLD = 15;

function botAcceptScore(game, fromId, toId, kind, tributeValue) {
  const emp = game.empires[toId];
  const me = Math.max(1, powerOf(game, toId));
  const them = powerOf(game, fromId);
  const rel = getRel(game, fromId, toId);

  let score = 0;
  score += (rel.trust - 50) * 0.5;                              // 신의 ±25
  score += Math.max(-30, Math.min(60, (them / me - 1) * 45));   // 상대가 강할수록 화친
  // 제3세력 위협: 나와 제안자를 뺀 최강 세력이 나보다 크면 등 뒤가 급하다.
  let topOther = 0;
  let hostileCount = 0;
  for (const f of livingFactions(game)) {
    if (f.id === toId) continue;
    if (!areFriendly(game, toId, f.id)) hostileCount++;
    if (f.id === fromId) continue;
    topOther = Math.max(topOther, powerOf(game, f.id));
  }
  score += Math.max(0, Math.min(35, (topOther / me - 1) * 30));
  // 전선이 둘 이상이면 하나는 접고 싶다.
  score += Math.min(18, Math.max(0, hostileCount - 1) * 9);
  // 같은 상대와 협정을 거듭할수록 신뢰가 아니라 피로가 쌓인다. 이게 없으면
  // 만료 → 재체결이 무한 반복되어 지도가 영구 휴전으로 굳는다.
  score -= Math.min(24, (rel.pactCount || 0) * 8);
  // 전쟁 피로: 얻은 것보다 잃은 게 많으면 화친이 급해진다.
  const st = emp && emp.stats;
  if (st) score += Math.min(22, Math.max(0, (st.losses - st.kills) / 700));
  const grudge = emp && emp.grudges ? (emp.grudges[fromId] || 0) : 0;
  score -= Math.min(45, grudge / 350);
  score += Math.min(40, tributeValue / 55);
  if (kind === "alliance") score -= 18;                         // 동맹은 더 신중하게
  const app = DIFF_APPETITE[emp && emp.botDifficulty];
  score += (app == null ? 0 : app);
  return score;
}

// 제안. 상대가 봇이면 즉답, 사람이면 대기열에 쌓는다.
function propose(game, fromId, toId, opts) {
  const o = opts || {};
  const kind = o.kind === "alliance" ? "alliance" : "truce";
  if (fromId === toId) return { ok: false, msg: "자기 자신에게는 제안할 수 없습니다" };
  if (game.eliminated[fromId] || game.eliminated[toId]) return { ok: false, msg: "멸망한 세력입니다" };
  const rel = getRel(game, fromId, toId);
  if (rel.state === kind) return { ok: false, msg: "이미 같은 관계입니다" };
  const src = game.empires[fromId];
  if (!src) return { ok: false, msg: "세력 없음" };
  if (!game.diplo) initDiplo(game);

  const already = game.diplo.proposals.find((p) => p.fromId === fromId && p.toId === toId);
  if (already) return { ok: false, msg: "이미 보낸 제안이 처리되지 않았습니다" };

  const g = Math.max(0, Math.min(Math.floor(o.gold || 0), Math.floor(src.gold)));
  const f = Math.max(0, Math.min(Math.floor(o.food || 0), Math.floor(src.food)));

  // 조공은 제안 시점에 선불로 빠진다. 거절당해도 돌려받지 못한다 —
  // 그래서 "얼마를 태울 것인가"가 실제 판단이 된다.
  if (g || f) {
    src.gold -= g; src.food -= f;
    const dst = game.empires[toId];
    if (dst) { dst.gold += g; dst.food += f; }
    adjustTrust(game, fromId, toId, Math.min(18, (g + f * 1.5) / 120));
  }

  const toFaction = game.factions.find((x) => x.id === toId);
  if (toFaction && toFaction.isBot) {
    const score = botAcceptScore(game, fromId, toId, kind, g + f * 1.5);
    if (score > ACCEPT_THRESHOLD) {
      formPact(game, fromId, toId, kind);
      return { ok: true, accepted: true, msg: factionName(game, toId) + ": 수락" };
    }
    adjustTrust(game, fromId, toId, -2);
    pushDiploEvent(game, fromId, factionName(game, toId) + ": 제안 거절");
    return { ok: true, accepted: false, msg: factionName(game, toId) + ": 거절" };
  }

  game.diplo.proposals.push({
    id: "d" + game.diplo._nextId++,
    fromId, toId, kind, gold: g, food: f,
    day: game.day, expiresDay: game.day + PROPOSAL_TTL_DAYS,
  });
  pushDiploEvent(game, toId,
    factionName(game, fromId) + "의 " + (kind === "alliance" ? "동맹" : "휴전") + " 제안 도착");
  return { ok: true, pending: true, msg: "제안을 보냈습니다" };
}

function respond(game, playerId, proposalId, accept) {
  if (!game.diplo) initDiplo(game);
  const idx = game.diplo.proposals.findIndex((p) => p.id === proposalId && p.toId === playerId);
  if (idx < 0) return { ok: false, msg: "그런 제안이 없습니다" };
  const p = game.diplo.proposals[idx];
  game.diplo.proposals.splice(idx, 1);
  if (accept) {
    formPact(game, p.fromId, p.toId, p.kind);
  } else {
    adjustTrust(game, p.fromId, p.toId, -4);
    pushDiploEvent(game, p.fromId, factionName(game, playerId) + ": 제안 거절");
  }
  return { ok: true };
}

// --- 일일 처리 ------------------------------------------------------------
function dailyDiploTick(game) {
  if (!game.diplo) initDiplo(game);

  // 1) 휴전 만료
  for (const k of Object.keys(game.diplo.rels)) {
    const rel = game.diplo.rels[k];
    if (rel.state === "truce" && rel.untilDay && game.day >= rel.untilDay) {
      const parts = k.split("|");
      rel.state = "war"; rel.untilDay = 0;
      adjustTrust(game, parts[0], parts[1], 8); // 끝까지 지킨 휴전은 신의를 쌓는다
      pushDiploEvent(game, parts[0], factionName(game, parts[1]) + "와(과)의 휴전 만료");
      pushDiploEvent(game, parts[1], factionName(game, parts[0]) + "와(과)의 휴전 만료");
    }
  }
  // 2) 제안 만료 + 멸망 세력 관계 정리
  game.diplo.proposals = game.diplo.proposals.filter((p) => game.day < p.expiresDay);
  for (const k of Object.keys(game.diplo.rels)) {
    const parts = k.split("|");
    if (game.eliminated[parts[0]] || game.eliminated[parts[1]]) {
      game.diplo.rels[k].state = "war";
      game.diplo.rels[k].untilDay = 0;
    }
  }

  // 3) 최후의 결전: 생존 세력이 전부 서로 우방이면 협정을 강제 파기한다.
  //    승리 조건이 "최후의 1세력"이므로 그대로 두면 게임이 영원히 멈춘다.
  const alive = livingFactions(game);
  if (alive.length >= 2) {
    let allFriendly = true;
    for (let i = 0; i < alive.length && allFriendly; i++) {
      for (let j = i + 1; j < alive.length; j++) {
        if (!areFriendly(game, alive[i].id, alive[j].id)) { allFriendly = false; break; }
      }
    }
    if (allFriendly) {
      for (let i = 0; i < alive.length; i++) {
        for (let j = i + 1; j < alive.length; j++) {
          putRel(game, alive[i].id, alive[j].id, { state: "war", untilDay: 0 });
        }
      }
      pushDiploEvent(game, null, "천하에 우방뿐 — 모든 협정이 파기되었다 (최후의 결전)");
    }
  }

  // 4) 봇 외교: 배신 검토 → 화친 제안
  for (const f of alive) {
    if (!f.isBot) continue;
    const emp = game.empires[f.id];
    if (!emp) continue;
    if (game.day - (emp._diploDay == null ? -99 : emp._diploDay) < BOT_DIPLO_INTERVAL) continue;
    emp._diploDay = game.day;
    botDiploTurn(game, f.id);
  }
}

function botDiploTurn(game, fid) {
  const me = Math.max(1, powerOf(game, fid));
  const others = livingFactions(game).filter((f) => f.id !== fid);
  if (others.length === 0) return;
  const diff = (game.empires[fid] || {}).botDifficulty || "normal";

  // 배신 검토: 우방인데 내가 압도적으로 강하고 상대가 약체면 친다.
  const APPETITE = { easy: 3.2, normal: 2.4, hard: 1.9, brutal: 1.6 };
  for (const o of others) {
    if (!areFriendly(game, fid, o.id)) continue;
    const ratio = me / Math.max(1, powerOf(game, o.id));
    if (ratio > (APPETITE[diff] || 2.4) && Math.random() < 0.5) {
      breakPact(game, fid, o.id);
      return;
    }
  }

  // 화친 검토.
  //  - 전선이 하나뿐이고 내가 밀리지도 않으면 굳이 숙이지 않는다.
  //  - 전선이 둘 이상이면 "가장 센 적"이 아니라 "지금 덜 중요한 전선"을 접는다.
  //    주적과의 결전에 집중하기 위해서다. 최강자에게만 조르면 가장 거절할
  //    상대에게만 매달리는 꼴이 된다.
  const hostiles = others.filter((o) => !areFriendly(game, fid, o.id));
  if (hostiles.length === 0) return;
  let strongest = hostiles[0], sp = powerOf(game, strongest.id);
  for (const o of hostiles) {
    const p = powerOf(game, o.id);
    if (p > sp) { strongest = o; sp = p; }
  }
  const pressed = sp / me >= 1.15;
  if (!pressed && hostiles.length < 2) return;

  let pick = strongest, kind = "truce";
  if (hostiles.length >= 2) {
    // 주적(최강자)을 빼고 가장 약한 쪽과 접는다 — 그쪽이 수락할 확률도 높다.
    const rest = hostiles.filter((o) => o.id !== strongest.id);
    pick = rest.reduce((best, o) => (powerOf(game, o.id) < powerOf(game, best.id) ? o : best), rest[0]);
  } else if (sp / me > 2.2) {
    kind = "alliance"; // 압도적인 상대에게는 동맹까지 청한다
  }

  const emp = game.empires[fid];
  const gold = Math.floor(Math.min(emp.gold * 0.15, 400));
  propose(game, fid, pick.id, { kind, gold });
}

// --- 뷰 ------------------------------------------------------------------
function diploView(game, playerId) {
  if (!game.diplo) initDiplo(game);
  const rels = [];
  for (const f of game.factions) {
    if (f.id === playerId) continue;
    const rel = getRel(game, playerId, f.id);
    rels.push({
      id: f.id, name: f.name, color: f.color,
      state: rel.state, untilDay: rel.untilDay || 0,
      trust: Math.round(rel.trust),
      eliminated: !!game.eliminated[f.id],
      // 50 단위 양자화 — 국력은 병력 소모로 매 틱 미세하게 변해서, 그대로 보내면
      // 델타 전송이 diplo 섹션을 사실상 매 스냅샷 재전송하게 된다.
      power: Math.round(powerOf(game, f.id) / 50) * 50,
    });
  }
  return {
    myPower: Math.round(powerOf(game, playerId) / 50) * 50,
    rels,
    incoming: game.diplo.proposals
      .filter((p) => p.toId === playerId)
      .map((p) => ({ id: p.id, kind: p.kind, gold: p.gold, food: p.food, fromId: p.fromId, fromName: factionName(game, p.fromId), expiresDay: p.expiresDay })),
    outgoing: game.diplo.proposals
      .filter((p) => p.fromId === playerId)
      .map((p) => ({ id: p.id, kind: p.kind, toId: p.toId, toName: factionName(game, p.toId), expiresDay: p.expiresDay })),
  };
}

module.exports = {
  TRUCE_DAYS,
  initDiplo, getRel, areFriendly, areAllied, adjustTrust,
  propose, respond, breakPact, tribute,
  dailyDiploTick, diploView, powerOf,
};
