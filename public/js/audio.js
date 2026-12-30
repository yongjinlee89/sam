"use strict";

// === 소리 ====================================================================
// 음악과 효과음을 모두 그 자리에서 합성한다 — 음원 파일이 없으니 내려받을 것도, 저작권 문제도 없다.
//  · 음악: 오음계(궁상각치우) 창작곡. 고요 / 행군 / 전투 / 승리 / 패배 로 장면에 따라 갈아탄다.
//  · 효과음: 칼부림·함성·시위·말발굽·발소리·북·뿔나팔·징. 카메라에서 멀면 작게, 화면 옆이면 옆에서 들린다.
// 브라우저 규칙상 첫 클릭·키 입력 뒤에야 소리가 난다.
(function (root) {
const TAU = Math.PI * 2;
let seed = 20270104;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const rr = (a, b) => a + rnd() * (b - a);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// --- 파형 만들기 (순수 계산) ---------------------------------------------------
function norm(d, peak) { let m = 1e-9; for (let i = 0; i < d.length; i++) m = Math.max(m, Math.abs(d[i])); const k = (peak || 1) / m; for (let i = 0; i < d.length; i++) d[i] *= k; return d; }
function band(d, sr, f, q) {                    // 대역 통과 (RBJ)
  const w = TAU * Math.min(f, sr * 0.45) / sr, al = Math.sin(w) / (2 * q), a0 = 1 + al, b0 = al / a0, a1 = -2 * Math.cos(w) / a0, a2 = (1 - al) / a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0; const o = new Float32Array(d.length);
  for (let i = 0; i < d.length; i++) { const x = d[i], y = b0 * (x - x2) - a1 * y1 - a2 * y2; x2 = x1; x1 = x; y2 = y1; y1 = y; o[i] = y; }
  return o;
}
function low(d, sr, f) { const k = 1 - Math.exp(-TAU * f / sr); let y = 0; for (let i = 0; i < d.length; i++) d[i] = y += (d[i] - y) * k; return d; }
function mix(dst, src, at, g) { for (let i = Math.max(0, -at); i < src.length && at + i < dst.length; i++) dst[at + i] += src[i] * g; }
const make = (sr, sec, fn) => { const d = new Float32Array(Math.floor(sr * sec)); for (let i = 0; i < d.length; i++) d[i] = fn(i / sr, i); return d; };

const W = {
  pluck(sr, f) {                                // 고쟁/비파: 퉁긴 줄 (Karplus–Strong)
    const n = Math.floor(sr * 2.4), d = new Float32Array(n), P = sr / f, L = Math.floor(P), fr = P - L, b = new Float32Array(L + 2);
    for (let i = 0; i < b.length; i++) b[i] = rnd() * 2 - 1;
    low(b, sr, 5200);
    const g = Math.pow(0.001, 1 / (f * (f < 200 ? 3.4 : 2.4)));
    let p = 0, last = 0; const M = L + 1;
    for (let i = 0; i < n; i++) { const a = b[p], c = b[(p + 1) % M], v = a + (c - a) * (1 - fr); d[i] = v; const y = (v * 0.62 + last * 0.38) * g; last = v; b[p] = y; p = (p + 1) % M; }
    for (let i = 0; i < n; i++) d[i] *= Math.min(1, (n - i) / (sr * 0.3));
    return norm(d);
  },
  clash(sr) {                                   // 쇠와 쇠
    const fs = [rr(1700, 2600), rr(2700, 3900), rr(4000, 5400), rr(5500, 7600), rr(900, 1500)], dc = fs.map(() => rr(12, 40)), ph = fs.map(() => rnd() * 6);
    return norm(make(sr, 0.38, (t) => { let v = (rnd() * 2 - 1) * Math.exp(-t * 260) * 1.6; for (let k = 0; k < 5; k++) v += Math.sin(TAU * fs[k] * t + ph[k]) * Math.exp(-t * dc[k]) * (k === 4 ? 0.35 : 0.5); return v * Math.min(1, t * 3000); }));
  },
  wood(sr) { const f = rr(240, 480); return norm(make(sr, 0.16, (t) => (Math.sin(TAU * f * t) + 0.6 * Math.sin(TAU * f * 2.3 * t)) * Math.exp(-t * 45) + (rnd() * 2 - 1) * Math.exp(-t * 140) * 0.9)); },
  drum(sr, f0) {                                // 큰북
    let ph = 0; const d = make(sr, 1.3, (t) => { ph += TAU * (f0 * (1 + 0.9 * Math.exp(-t * 28))) / sr; return Math.sin(ph) * Math.exp(-t * 4.6) + 0.35 * Math.sin(ph * 1.59) * Math.exp(-t * 9); });
    const n = low(make(sr, 0.12, (t) => (rnd() * 2 - 1) * Math.exp(-t * 55)), sr, 2400); mix(d, n, 0, 1.6); return norm(d);
  },
  rim(sr) { return norm(make(sr, 0.09, (t) => Math.sin(TAU * 820 * t) * Math.exp(-t * 90) + (rnd() * 2 - 1) * Math.exp(-t * 160) * 0.8)); },
  gong(sr) { const p = [98, 147, 211, 263, 331, 421, 548, 690, 873, 1090, 1390].map((f) => [f * rr(0.99, 1.01), rnd() * 6, rr(0.5, 1.6)]);
    return norm(make(sr, 4.5, (t) => { let v = 0; for (let k = 0; k < p.length; k++) v += Math.sin(TAU * p[k][0] * t + p[k][1]) * Math.exp(-t * (p[k][2] * (0.45 + k * 0.1))) * Math.min(1, t * (60 / (1 + k * 1.4))) / (1 + k * 0.25); return v * Math.min(1, (4.5 - t) * 3); })); },
  horn(sr, f, sec) {                            // 뿔나팔
    let ph = 0; const raw = make(sr, sec, (t) => { const fq = f * (1 - 0.06 * Math.exp(-t * 9)) * (1 + 0.004 * Math.sin(TAU * 5 * t)); ph += fq / sr; ph -= Math.floor(ph); return ph * 2 - 1; });
    const lp = low(low(raw, sr, 900), sr, 1400), n = lp.length; for (let i = 0; i < n; i++) { const t = i / sr; lp[i] *= Math.min(1, t * 9) * Math.min(1, (sec - t) * 4); } return norm(lp);
  },
  voices(sr, sec, count, f0, f1, shape) {       // 수십 명의 목청: 톱니파 여럿 + 입 모양 공명
    const n = Math.floor(sr * sec), src = new Float32Array(n);
    for (let k = 0; k < count; k++) { const a = rr(0.8, 1.35), st = rr(0, 0.16) * sec, vib = rr(4, 7), vp = rnd() * 6, amp = rr(0.5, 1); let ph = rnd();
      for (let i = 0; i < n; i++) { const t = i / sr - st; if (t < 0) continue; const u = t / sec, f = a * (f0 + (f1 - f0) * Math.min(1, u * 2.2)) * (1 + 0.025 * Math.sin(TAU * vib * t + vp)); ph += f / sr; ph -= Math.floor(ph); src[i] += (ph * 2 - 1) * amp * shape(u); } }
    for (let i = 0; i < n; i++) src[i] += (rnd() * 2 - 1) * count * 0.16 * shape(i / n);
    const o = new Float32Array(n); mix(o, band(src, sr, 720, 3.2), 0, 1); mix(o, band(src, sr, 1180, 4), 0, 0.75); mix(o, band(src, sr, 2650, 4), 0, 0.3); return norm(o);
  },
  loop(d, sr, x) { const m = Math.floor(sr * x), n = d.length - m, o = d.slice(0, n); for (let i = 0; i < m; i++) { const k = i / m; o[i] = d[i] * Math.sqrt(k) + d[n + i] * Math.sqrt(1 - k); } return norm(o); },
  volley(sr) {                                  // 시위 소리 여럿 + 바람 가르는 소리
    const d = new Float32Array(Math.floor(sr * 1.3));
    for (let k = 0; k < 26; k++) { const f = rr(130, 260), g = make(sr, 0.14, (t) => (Math.sin(TAU * f * t) + 0.5 * Math.sin(TAU * f * 2.02 * t)) * Math.exp(-t * 34) + (rnd() * 2 - 1) * Math.exp(-t * 220) * 0.6); mix(d, g, Math.floor(rr(0, 0.34) * sr), rr(0.3, 0.8)); }
    const w = band(make(sr, 1.2, () => rnd() * 2 - 1), sr, 2300, 0.9), w2 = band(make(sr, 1.2, () => rnd() * 2 - 1), sr, 900, 0.8);
    for (let i = 0; i < w.length; i++) { const t = i / sr; w[i] = (w[i] + w2[i] * 0.6) * Math.min(1, t * 7) * Math.exp(-t * 3.2); } mix(d, norm(w), Math.floor(sr * 0.05), 1.5); return norm(d);
  },
  hits(sr) { const d = new Float32Array(Math.floor(sr * 0.9)); for (let k = 0; k < 34; k++) { const f = rr(120, 340), g = make(sr, 0.09, (t) => Math.sin(TAU * f * t) * Math.exp(-t * 60) + (rnd() * 2 - 1) * Math.exp(-t * 150)); mix(d, g, Math.floor(rr(0, 0.7) * sr), rr(0.2, 1)); } return norm(low(d, sr, 3600)); },
  hoof(sr) { const d = new Float32Array(Math.floor(sr * 0.5)); for (let h = 0; h < 5; h++) for (const [at, g] of [[0, 1], [0.09, 0.8], [0.17, 1.1]]) { const f = rr(75, 130), b = make(sr, 0.1, (t) => Math.sin(TAU * f * t) * Math.exp(-t * 42) + (rnd() * 2 - 1) * Math.exp(-t * 90) * 0.5); mix(d, b, Math.floor((at + rr(0, 0.12)) * sr), g * rr(0.4, 1)); } return norm(low(d, sr, 1500)); },
  step(sr) { const d = new Float32Array(Math.floor(sr * 0.3)); for (let h = 0; h < 22; h++) { const b = make(sr, 0.08, (t) => (rnd() * 2 - 1) * Math.exp(-t * 55)); mix(d, b, Math.floor(Math.abs(rr(-0.09, 0.09) + rr(-0.05, 0.05)) * sr), rr(0.3, 1)); } return norm(low(low(d, sr, 1100), sr, 1800)); },
  click(sr) { return norm(make(sr, 0.05, (t) => Math.sin(TAU * 1250 * t) * Math.exp(-t * 130) + 0.4 * Math.sin(TAU * 2400 * t) * Math.exp(-t * 200))); },
  room(sr, sec) { return make(sr, sec, (t) => (rnd() * 2 - 1) * Math.exp(-t * 3.6) * Math.min(1, t * 120)); },
};

// --- 악보 ----------------------------------------------------------------------
// 음 이름은 반음 번호(0 = D4). 한 줄은 [음, 길이(박), ...] — null 은 쉼표.
const hz = (n) => 293.665 * Math.pow(2, n / 12);
const CALM_A = [7, 1.5, 9, .5, 12, 2, 9, 1, 7, 1, 4, 2, 2, 1.5, 4, .5, 7, 1, 9, 1, 7, 4];
const CALM_B = [12, 1.5, 14, .5, 16, 2, 14, 1, 12, 1, 9, 2, 7, 1, 9, .5, 7, .5, 4, 1, 2, 1, 0, 4];
const CALM_C = [16, 1, 14, .5, 16, .5, 19, 2, 16, 1.5, 14, .5, 12, 2, 9, .5, 12, .5, 14, 1, 12, 1, 9, 1, 7, 3, null, 1];
const CALM_BASS = [[-12, -5, 0, 4], [-15, -8, -3, 0], [-10, -5, 2, 7], [-12, -5, 0, 7], [-12, -5, 0, 4], [-19, -7, -3, 0], [-17, -5, 2, 7], [-12, -5, 0, 4]];
const MARCH_A = [0, 1, 3, .5, 5, .5, 7, 2, 10, 1, 7, .5, 5, .5, 7, 2, 5, 1, 3, .5, 5, .5, 7, 1, 5, 1, 3, 1, 0, 3];
const MARCH_B = [12, 1.5, 10, .5, 7, 2, 10, 1, 12, 1, 15, 2, 12, 1, 10, .5, 7, .5, 5, 1, 7, 1, 0, 4];
const WAR_A = [0, .5, 0, .5, 3, 1, 5, 1, 7, 1, 10, 1.5, 7, .5, 5, 2, 3, .5, 5, .5, 7, 1, 5, 1, 3, 1, 0, 3, null, 1];
const WAR_B = [12, 1, 12, .5, 10, .5, 12, 2, 15, 1, 12, .5, 10, .5, 7, 2, 5, .5, 7, .5, 10, 1, 7, 1, 5, 1, 7, 3, null, 1];
const WAR_C = [15, 1.5, 17, .5, 19, 2, 17, 1, 15, 1, 12, 2, 10, .5, 12, .5, 15, 1, 12, 1, 10, 1, 12, 4];
function line(ev, at, notes, inst, vel, shift) { for (let i = 0; i < notes.length; i += 2) { if (notes[i] != null) ev.push({ b: at, i: inst, n: notes[i] + (shift || 0), d: notes[i + 1], v: vel }); at += notes[i + 1]; } }
function build(name) {
  const ev = []; let len = 0, bpm = 72;
  if (name === "calm") {
    len = 128; bpm = 70;
    [[CALM_A, "pluck"], [CALM_B, "pluck"], [CALM_A, "flute"], [CALM_B, "flute"], [CALM_C, "flute"], [CALM_B, "pluck"], [null], [CALM_B, "flute"]].forEach(([m, inst], k) => {
      if (m) line(ev, k * 16, m, inst, inst === "flute" ? 0.62 : 0.8);
      if (m && inst === "flute" && k % 2) line(ev, k * 16, m, "pluck", 0.3, -12);
      for (let q = 0; q < 4; q++) { const c = CALM_BASS[(k % 2) * 4 + q], b = k * 16 + q * 4; ev.push({ b, i: "pluck", n: c[0], d: 4, v: 0.62 }); [1, 2, 3, 2].forEach((x, j) => ev.push({ b: b + 0.5 + j * (m ? 1 : 0.75), i: "pluck", n: c[x], d: 1, v: m ? 0.26 : 0.4 })); if (!q) ev.push({ b, i: "pad", n: c[0], d: 15, v: 0.5 }); }
      if (k % 4 === 0) ev.push({ b: k * 16, i: "gong", v: 0.16 });
    });
  } else if (name === "march") {
    len = 96; bpm = 92;
    [[MARCH_A, "flute"], [MARCH_B, "flute"], [MARCH_A, "pluck"], [MARCH_A, "horn"], [MARCH_B, "flute"], [MARCH_B, "horn"]].forEach(([m, inst], k) => {
      line(ev, k * 16, m, inst, inst === "horn" ? 0.4 : 0.6); if (k > 2) line(ev, k * 16, m, "pluck", 0.35, k === 5 ? -12 : 0);
      for (let b = 0; b < 16; b++) { ev.push({ b: k * 16 + b, i: b % 4 === 0 ? "drum" : "rim", v: b % 4 === 0 ? 0.6 : 0.22 }); if (b % 4 === 2) ev.push({ b: k * 16 + b, i: "drum", v: 0.4 }); if (b % 4 === 3) ev.push({ b: k * 16 + b + 0.5, i: "rim", v: 0.18 }); }
      for (let q = 0; q < 8; q++) ev.push({ b: k * 16 + q * 2, i: "pluck", n: [-24, -17, -21, -17, -19, -12, -17, -24][q], d: 2, v: 0.6 });
      ev.push({ b: k * 16, i: "pad", n: -12, d: 15, v: 0.45 });
    });
  } else if (name === "battle") {
    len = 128; bpm = 138;
    [[WAR_A, "horn"], [WAR_A, "horn"], [WAR_B, "horn"], [WAR_C, "horn"], [null], [WAR_A, "flute"], [WAR_B, "horn"], [WAR_C, "horn"]].forEach(([m, inst], k) => {
      if (m) { line(ev, k * 16, m, inst, inst === "horn" ? 0.5 : 0.6); if (k % 2) line(ev, k * 16, m, "pluck", 0.45); }
      for (let q = 0; q < 4; q++) { const b = k * 16 + q * 4, root = [-24, -24, -21, -19][q];
        for (const [o, v] of [[0, 0.95], [0.75, 0.5], [1.5, 0.65], [2, 0.85], [2.75, 0.45], [3.5, 0.6]]) ev.push({ b: b + o, i: "drum", v: v * (m ? 0.75 : 1) });
        for (let j = 0; j < 8; j++) { ev.push({ b: b + j / 2, i: "rim", v: j % 2 ? 0.22 : 0.13 }); ev.push({ b: b + j / 2, i: "bass", n: root + (j === 3 || j === 6 ? 12 : j === 7 ? 10 : 0), d: 0.45, v: j % 4 ? 0.38 : 0.55 }); }
        if (!m) for (let j = 0; j < 8; j++) ev.push({ b: b + j / 2, i: "pluck", n: [0, 3, 7, 10, 12, 10, 7, 3][(j + q) % 8], d: 0.5, v: 0.5 }); }
      if (k % 4 === 0) ev.push({ b: k * 16, i: "gong", v: 0.35 });
      if (k % 4 === 3) for (let j = 0; j < 8; j++) ev.push({ b: k * 16 + 14 + j / 4, i: "drum", v: 0.3 + j * 0.07 });
    });
  } else if (name === "victory") {
    len = 20; bpm = 104; ev.once = true;
    line(ev, 0, [0, .5, 4, .5, 7, .5, 12, 1.5, 9, .5, 12, .5, 14, 1, 16, 3], "horn", 0.6); line(ev, 0, [0, .5, 4, .5, 7, .5, 12, 1.5, 9, .5, 12, .5, 14, 1, 16, 3], "pluck", 0.7); line(ev, 8, CALM_B.slice(0, 12), "flute", 0.6);
    [0, 1.5, 3, 4, 4.5, 5, 5.5, 6, 8].forEach((b) => ev.push({ b, i: "drum", v: 0.8 })); ev.push({ b: 5, i: "gong", v: 0.5 }); ev.push({ b: 0, i: "pad", n: -12, d: 16, v: 0.6 });
  } else {
    len = 24; bpm = 60; ev.once = true;
    line(ev, 0, [7, 2, 5, 1, 3, 1, 5, 2, 0, 2, 3, 1.5, 0, .5, -2, 2, -5, 5], "flute", 0.6); [0, 4, 8, 12].forEach((b) => ev.push({ b, i: "drum", v: 0.5 }));
    [-12, -16, -19, -24].forEach((n, q) => ev.push({ b: q * 4, i: "pluck", n, d: 4, v: 0.7 })); ev.push({ b: 0, i: "pad", n: -12, d: 18, v: 0.6 }); ev.push({ b: 12, i: "gong", v: 0.35 });
  }
  ev.sort((a, b) => a.b - b.b); ev.len = len; ev.bpm = bpm; return ev;
}

// --- 엔진 ----------------------------------------------------------------------
const VSR = 22050;                               // 목청 소리는 낮은 표본율로 충분하다 (합성이 몇 배 빠르다)
function createEngine(ctx) {
  const sr = ctx.sampleRate, bufs = new Map(), songs = {};
  const buf = (key, fn, rate) => { let b = bufs.get(key); if (!b) { const d = fn(); b = ctx.createBuffer(1, d.length, rate || sr); b.copyToChannel ? b.copyToChannel(d, 0) : b.getChannelData(0).set(d); bufs.set(key, b); } return b; };
  const G = (v, to) => { const g = ctx.createGain(); g.gain.value = v; if (to) g.connect(to); return g; };
  const lim = ctx.createDynamicsCompressor(); lim.threshold.value = -9; lim.ratio.value = 12; lim.attack.value = 0.003; lim.release.value = 0.2; lim.connect(ctx.destination);
  const music = G(1, lim), sfx = G(1, lim), rev = ctx.createConvolver(); rev.normalize = true;
  { const b = ctx.createBuffer(2, Math.floor(sr * 2), sr); b.getChannelData(0).set(W.room(sr, 2)); b.getChannelData(1).set(W.room(sr, 2)); rev.buffer = b; }
  const mRev = G(0.5, rev), sRev = G(0.28, rev); music.connect(mRev); sfx.connect(sRev); const wet = G(0.7, lim); rev.connect(wet);
  const VAR = { clash: 7, wood: 4, hoof: 4, step: 3, volley: 3, hits: 3, cry: 4 };
  const RATE = { cry: VSR, wail: VSR, roar: VSR };
  const GEN = {
    clash: () => W.clash(sr), wood: () => W.wood(sr), hoof: () => W.hoof(sr), step: () => W.step(sr), volley: () => W.volley(sr), hits: () => W.hits(sr), click: () => W.click(sr),
    drum: () => W.drum(sr, 62), rim: () => W.rim(sr), gong: () => W.gong(sr), horn: () => W.horn(sr, 146.8, 1.7), hornLow: () => W.horn(sr, 98, 2.2),
    cry: () => W.voices(VSR, 1.5, 18, rr(120, 150), rr(190, 250), (u) => Math.min(1, u * 9) * Math.pow(Math.max(0, 1 - u), 0.7)),
    wail: () => W.voices(VSR, 1.6, 10, 230, 130, (u) => Math.min(1, u * 9) * Math.max(0, 1 - u)),
    roar: () => W.loop(W.voices(VSR, 5.4, 16, 135, 150, () => 1), VSR, 0.9),
  };
  const one = (name) => { const v = VAR[name] ? Math.floor(Math.random() * VAR[name]) : 0; return buf(name + v, GEN[name], RATE[name]); };
  let voices = 0;
  function shot(name, vol, pan, when, rate, bus) {
    if (vol < 0.004 || voices > 56) return null;
    const s = ctx.createBufferSource(); s.buffer = one(name); s.playbackRate.value = rate || 1;
    const g = G(vol); s.connect(g);
    if (pan && ctx.createStereoPanner) { const p = ctx.createStereoPanner(); p.pan.value = clamp(pan, -0.9, 0.9); g.connect(p); p.connect(bus || sfx); } else g.connect(bus || sfx);
    voices++; s.onended = () => { voices--; g.disconnect(); };
    s.start(when || ctx.currentTime); return s;
  }
  function note(e, t, spb, out) {
    const d = (e.d || 1) * spb, v = e.v;
    if (e.i === "drum" || e.i === "rim" || e.i === "gong") { const s = ctx.createBufferSource(); s.buffer = buf(e.i + "0", GEN[e.i]); s.connect(G(v * (e.i === "drum" ? 0.42 : e.i === "gong" ? 0.4 : 0.3), out)); s.start(t); return; }
    const f = hz(e.n);
    if (e.i === "pluck") { const s = ctx.createBufferSource(); s.buffer = buf("p" + e.n, () => W.pluck(sr, f)); s.connect(G(v * 0.3, out)); s.start(t); return; }
    const o = ctx.createOscillator(), g = G(0, out), end = t + d; g.gain.setValueAtTime(0, t);
    if (e.i === "flute") {
      o.type = "sine"; o.frequency.setValueAtTime(f * 1.982, t); o.frequency.exponentialRampToValueAtTime(f * 2, t + 0.07);
      const o2 = ctx.createOscillator(), g2 = G(0.22, g); o2.type = "triangle"; o2.frequency.value = f * 4; o2.connect(g2);
      const l = ctx.createOscillator(), lg = G(0, o.frequency); l.frequency.value = 5.2; l.connect(lg); lg.gain.setValueAtTime(0, t); lg.gain.linearRampToValueAtTime(f * 0.018, t + Math.min(d, 0.6));
      g.gain.linearRampToValueAtTime(v * 0.15, t + 0.06); g.gain.setValueAtTime(v * 0.15, Math.max(t + 0.06, end - 0.08)); g.gain.linearRampToValueAtTime(0, end + 0.12);
      o.connect(g); for (const x of [o2, l]) { x.start(t); x.stop(end + 0.15); }
    } else {
      const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.connect(g); o.connect(lp); o.type = "sawtooth"; o.frequency.value = f;
      if (e.i === "horn") { const o2 = ctx.createOscillator(); o2.type = "sawtooth"; o2.frequency.value = f * 1.006; o2.connect(lp); o2.start(t); o2.stop(end + 0.15);
        lp.frequency.setValueAtTime(500, t); lp.frequency.linearRampToValueAtTime(1900, t + 0.09); lp.frequency.linearRampToValueAtTime(1100, end); g.gain.linearRampToValueAtTime(v * 0.13, t + 0.05); g.gain.setValueAtTime(v * 0.12, Math.max(t + 0.05, end - 0.06)); g.gain.linearRampToValueAtTime(0, end + 0.1); }
      else if (e.i === "bass") { lp.frequency.setValueAtTime(900, t); lp.frequency.exponentialRampToValueAtTime(220, end); g.gain.linearRampToValueAtTime(v * 0.3, t + 0.01); g.gain.linearRampToValueAtTime(0, end); }
      else { lp.frequency.value = 420; g.gain.linearRampToValueAtTime(v * 0.1, t + d * 0.3); g.gain.linearRampToValueAtTime(0, end); }   // pad
    }
    o.start(t); o.stop(end + 0.15);
  }
  // 악보 재생: 앞으로 0.5초 안에 울릴 음만 예약한다.
  let cur = null;
  function play(name, fade) {
    if (cur && cur.name === name) return;
    const t = ctx.currentTime;
    if (cur) { const g = cur.out; g.gain.cancelScheduledValues(t); g.gain.setValueAtTime(g.gain.value, t); g.gain.linearRampToValueAtTime(0, t + (fade || 2)); setTimeout(() => g.disconnect(), (fade || 2) * 1000 + 3000); }
    if (!name) { cur = null; return; }
    const out = G(0, music); out.gain.setValueAtTime(0, t); out.gain.linearRampToValueAtTime(name === "calm" ? 1.7 : 1, t + (cur ? 1.2 : 0.4));
    cur = { name, out, ev: songs[name] || (songs[name] = build(name)), k: 0, t0: t + 0.12, done: false };
  }
  function pump(ahead) {
    if (!cur || cur.done) return;
    const spb = 60 / cur.ev.bpm, lim = ctx.currentTime + (ahead || 0.5);
    for (let guard = 0; guard < 4000; guard++) {
      if (cur.k >= cur.ev.length) { cur.k = 0; cur.t0 += cur.ev.len * spb; if (cur.ev.once) { cur.done = true; return; } }
      const e = cur.ev[cur.k], t = cur.t0 + e.b * spb; if (t > lim) return;
      cur.k++; if (t > ctx.currentTime - 0.05) note(e, Math.max(t, ctx.currentTime), spb, cur.out);
    }
  }
  let bed = null;
  function roar(v, pan) {                        // 전장의 웅성거림 (끊기지 않는 바탕 소리)
    if (!bed) { if (v < 0.01) return; const s = ctx.createBufferSource(); s.buffer = one("roar"); s.loop = true; const g = G(0, sfx), p = ctx.createStereoPanner ? ctx.createStereoPanner() : null; if (p) { s.connect(p); p.connect(g); } else s.connect(g); s.start(); bed = { g, p }; }
    bed.g.gain.setTargetAtTime(v, ctx.currentTime, 0.35); if (bed.p) bed.p.pan.setTargetAtTime(clamp(pan || 0, -0.7, 0.7), ctx.currentTime, 0.3);
  }
  // 소리 파형을 미리 조금씩 만들어 둔다 — 첫 교전에서 화면이 멈칫하지 않게.
  const queue = []; for (const k in GEN) for (let v = 0; v < (VAR[k] || 1); v++) queue.push([k + v, GEN[k], RATE[k]]);
  const warm = () => { const q = queue.shift(); if (q) buf(q[0], q[1], q[2]); return queue.length; };
  return { ctx, music, sfx, shot, play, pump, roar, warm, get song() { return cur && cur.name; }, get songDone() { return !cur || cur.done; } };
}
root.SAMAudio = { createEngine, build, W };
if (!root.document || !root.SAM) return;

// --- 게임에 붙이기 ---------------------------------------------------------------
const state = root.SAM.state || root.SAM, cfg = { music: 0.6, sfx: 0.8, mute: false };
try { Object.assign(cfg, JSON.parse(localStorage.getItem("sam.audio") || "{}")); } catch (e) { /* 저장값이 깨졌으면 기본값 */ }
let E = null;
function levels() {
  if (!E) return; const t = E.ctx.currentTime, talk = state.voice && state.voice.active ? 0.4 : 1;      // 음성 대화 중에는 음악을 낮춘다
  E.music.gain.setTargetAtTime(cfg.mute ? 0 : cfg.music * cfg.music * 2.2 * talk, t, 0.15); E.sfx.gain.setTargetAtTime(cfg.mute ? 0 : cfg.sfx * cfg.sfx * 1.3 * (talk < 1 ? 0.6 : 1), t, 0.1);
}
function wake() {
  const Ctx = root.AudioContext || root.webkitAudioContext; if (!Ctx || cfg.mute) return;
  if (!E) { try { E = createEngine(new Ctx({ latencyHint: "interactive" })); } catch (e) { return; } levels(); }
  if (E.ctx.state === "suspended" && !document.hidden) E.ctx.resume().catch(() => {});
}
for (const k of ["pointerdown", "keydown", "touchend"]) addEventListener(k, wake, { capture: true, passive: true });
document.addEventListener("visibilitychange", () => { if (!E) return; if (document.hidden) E.ctx.suspend().catch(() => {}); else if (!cfg.mute) E.ctx.resume().catch(() => {}); });
document.addEventListener("click", (e) => { if (live() && e.target.closest && e.target.closest("button")) E.shot("click", 0.16); }, true);
const live = () => E && !cfg.mute && E.ctx.state === "running";

// 카메라에서 본 소리의 크기와 방향
function hear(x, y) {
  const c = state.camera || { x: 0, y: 0, zoom: 40 }, R = Math.max(5, 620 / Math.max(4, c.zoom)), dx = x - c.x, dy = y - c.y, d = Math.hypot(dx, dy) / R, yaw = c.yaw || 0;
  return { v: clamp(1.15 - d * 0.75, 0, 1) * clamp(0.25 + c.zoom / 75, 0.3, 1), p: clamp((dx * Math.cos(yaw) - dy * Math.sin(yaw)) / R, -1, 1) * 0.8 };
}
const mem = new Map(); let seq = null, game = null, mood = "calm", moodT = 0, endT = 0, over = false;
function battleState() {
  const v = state.gameView; if (!v || !live()) return;
  if (game !== state.roomId) { game = state.roomId; mem.clear(); seq = null; over = false; }
  const now = performance.now(), seen = new Set();
  for (const a of v.armies || []) {
    seen.add(a.id); const m = mem.get(a.id), h = hear(a.x, a.y), size = clamp(Math.sqrt((a.strength || 0) / 2500), 0.35, 1.25);
    if (m) {
      if (a.vol != null && a.vol !== m.vol) {
        const D = a.shot ? Math.hypot(a.shot[0] - a.x, a.shot[1] - a.y) : 5, T = (a.type === "archer" ? 0.55 + D * 0.085 : 0.16 + D * 0.045) * 2 / Math.max(0.5, v.speed || 2);
        E.shot("volley", h.v * 0.42 * size, h.p, 0, a.type === "archer" ? rr(0.92, 1.05) : rr(1.15, 1.3));
        if (a.shot) { const q = hear(a.shot[0], a.shot[1]); E.shot("hits", q.v * 0.38 * size, q.p, E.ctx.currentTime + T, rr(0.9, 1.1)); }
      }
      if (a.charging && !m.ch) { E.shot("horn", h.v * 0.4, h.p); E.shot("cry", h.v * 0.5 * size, h.p, E.ctx.currentTime + 0.5); }
      if (a.inCombat && !m.fi && now - (m.cryT || 0) > 9000) { m.cryT = now; E.shot("cry", h.v * 0.5 * size, h.p, 0, rr(0.9, 1.1)); E.shot("drum", h.v * 0.5, h.p); }
    }
    const n = m || {}; n.vol = a.vol; n.ch = a.charging; n.fi = a.inCombat; n.mv = m ? Math.hypot(a.x - n.x, a.y - n.y) > 0 ? now : n.mv || 0 : 0; n.x = a.x; n.y = a.y; mem.set(a.id, n);
  }
  for (const id of mem.keys()) if (!seen.has(id)) mem.delete(id);
  const evs = v.events || [], last = evs.reduce((s, e) => Math.max(s, e.seq || 0), 0);
  if (seq == null || last < seq) seq = last;
  let said = 0;
  for (const e of evs) {
    if ((e.seq || 0) <= seq || said > 2) continue; const t = String(e.text || "");
    if (e.fx && e.fx.kind === "rally") { for (let k = 0; k < 6; k++) E.shot("drum", 0.4 + k * 0.05, 0, E.ctx.currentTime + k * 0.17, 1.1); E.shot("cry", 0.4, 0, E.ctx.currentTime + 1); said++; }
    else if (/붕괴! 후퇴|굶어 와해/.test(t)) { E.shot("wail", 0.4); E.shot("hornLow", 0.3); said++; }
    else if (/포위당했다|물러설 곳이 없다|급습당했다|대혼란|녹각에 걸렸다|군량고가/.test(t)) { E.shot("rim", 0.4); E.shot("drum", 0.55, 0, E.ctx.currentTime + 0.1); E.shot("drum", 0.55, 0, E.ctx.currentTime + 0.35); said++; }
    else if (/전멸/.test(t)) { E.shot("hornLow", 0.4); said++; }
    else if (/함락|점령/.test(t) && !/공략/.test(t)) { E.shot("gong", 0.4); E.shot("cry", 0.4, 0, E.ctx.currentTime + 0.3); said++; }
  }
  seq = Math.max(seq, last);
}
state.socket.on("game:state", () => { try { battleState(); } catch (e) { console.warn("소리:", e); } });
state.socket.on("game:start", () => { over = false; mem.clear(); seq = null; endT = 0; });

let acc = { clash: 0, hoof: 0, step: 0 }, lastT = performance.now();
setInterval(() => {
  if (!live()) return;
  E.warm(); levels(); E.pump(0.6);
  const now = performance.now(), dt = Math.min(0.3, (now - lastT) / 1000); lastT = now;
  const v = document.body.classList.contains("in-game") ? state.gameView : null;
  // 음악: 싸움이 붙으면 전투곡, 행군하면 행군곡, 아니면 고요한 곡. 자주 바뀌지 않게 몇 초 지켜본다.
  let want = "calm", fight = 0, fp = 0, hoof = 0, hp = 0, step = 0, sp = 0;
  if (v) {
    let near = 0, mine = 0, march = 0;
    for (const a of v.armies || []) {
      const h = hear(a.x, a.y), k = Math.sqrt((a.strength || 0) / 2500), moving = now - ((mem.get(a.id) || {}).mv || -1e9) < 1600;
      if (a.inCombat) { fight += h.v * k; fp += h.v * k * h.p; near += h.v; if (a.ownerId === v.you) mine++; }
      if (moving) { if (a.ownerId === v.you) march++; if (a.type === "cavalry") { hoof += h.v * k; hp += h.v * k * h.p; } else { step += h.v * k; sp += h.v * k * h.p; } }
    }
    want = mine || near > 0.5 ? "battle" : march ? "march" : "calm";
    const end = v.won || v.winner;
    if (end && !over) { over = true; endT = now; E.play(end === v.you ? "victory" : "defeat", 0.6); if (end === v.you) E.shot("cry", 0.5, 0, E.ctx.currentTime + 0.4); }
    if ((v.speed === 0 || v.paused) && !over) fight = hoof = step = 0;
  }
  if (over && v) { if (E.songDone && now - endT > 15000) E.play("calm", 1); }
  else { if (want === mood) moodT = now; else if (now - moodT > (want === "battle" ? 700 : 7000)) { mood = want; moodT = now; } E.play(mood, 2.2); }
  E.roar(clamp(fight * 0.13, 0, 0.3), fight ? fp / fight : 0);
  const tick = (key, rate, name, vol, pan) => { acc[key] = rate > 0 ? acc[key] + rate * dt : 0; for (let g = 0; acc[key] >= 1 && g < 6; g++) { acc[key]--; name(vol, pan); } acc[key] = Math.min(acc[key], 1); };
  tick("clash", Math.min(15, fight * 8), (a, p) => E.shot(Math.random() < 0.68 ? "clash" : "wood", a * rr(0.25, 1), p + rr(-0.35, 0.35), E.ctx.currentTime + rr(0, 0.12), rr(0.8, 1.25)), clamp(fight * 0.16, 0, 0.2), fight ? fp / fight : 0);
  tick("hoof", hoof > 0.05 ? 4.2 : 0, (a, p) => E.shot("hoof", a, p, 0, rr(0.9, 1.1)), clamp(hoof * 0.3, 0, 0.34), hoof ? hp / hoof : 0);
  tick("step", step > 0.05 ? 2.1 : 0, (a, p) => E.shot("step", a, p, 0, rr(0.92, 1.06)), clamp(step * 0.14, 0, 0.16), step ? sp / step : 0);
}, 100);

// --- 조절판 ---------------------------------------------------------------------
const $ = (id) => document.getElementById(id);
function paint() {
  const off = cfg.mute || (!cfg.music && !cfg.sfx);
  for (const id of ["btnSound", "btnSoundLobby"]) if ($(id)) { $(id).textContent = off ? "🔇" : "🔊"; $(id).title = off ? "소리 꺼짐" : "소리 조절"; }
  if ($("sndMute")) $("sndMute").textContent = cfg.mute ? "소리 켜기" : "소리 끄기";
  if ($("sndMusic")) $("sndMusic").value = Math.round(cfg.music * 100); if ($("sndSfx")) $("sndSfx").value = Math.round(cfg.sfx * 100);
}
function save() { try { localStorage.setItem("sam.audio", JSON.stringify(cfg)); } catch (e) { /* 저장 못 해도 이번 판에는 적용된다 */ } levels(); paint(); }
for (const id of ["btnSound", "btnSoundLobby"]) if ($(id)) $(id).onclick = () => $("audioPanel").classList.toggle("hidden");
if ($("sndClose")) $("sndClose").onclick = () => $("audioPanel").classList.add("hidden");
if ($("sndMusic")) $("sndMusic").oninput = (e) => { cfg.music = +e.target.value / 100; save(); };
if ($("sndSfx")) { $("sndSfx").oninput = (e) => { cfg.sfx = +e.target.value / 100; save(); }; $("sndSfx").onchange = () => { if (live()) E.shot("clash", 0.3); }; }
if ($("sndMute")) $("sndMute").onclick = () => { cfg.mute = !cfg.mute; save(); if (cfg.mute) { if (E) setTimeout(() => { if (cfg.mute) E.ctx.suspend().catch(() => {}); }, 500); } else wake(); };
paint();
state.audio = { cfg, get engine() { return E; }, hear, get mood() { return mood; } };
})(typeof self !== "undefined" ? self : globalThis);
