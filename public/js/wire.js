"use strict";

// === 전송 압축 ================================================================
// 배포 환경의 중계 서버는 웹소켓 압축을 지원하지 않는다. 그래서 게임이 직접 압축한다.
// 서버는 앞서 보낸 32KB 를 사전으로 삼아 deflate 로 줄이고, 여기서 같은 사전으로 푼다.
// 한 덩어리 = [푼 길이][deflate(글 길이, JSON, 이진 자료…)]   (길이는 7비트씩 끊어 쓴 수)
// 브라우저의 DecompressionStream 은 비동기라 순서와 지원 여부를 따져야 하므로 직접 푼다.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.SAMWire = factory();
})(typeof self !== "undefined" ? self : this, function () {

const HIST = 32768;
const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function table(lens) {
  const count = new Uint16Array(16), offs = new Uint16Array(17), sym = new Uint16Array(lens.length);
  for (const l of lens) count[l]++;
  count[0] = 0;
  for (let i = 1; i < 16; i++) offs[i + 1] = offs[i] + count[i];
  lens.forEach((l, s) => { if (l) sym[offs[l]++] = s; });
  return { count, sym };
}
let FIX = null;
const fixed = () => FIX || (FIX = [table(Array.from({ length: 288 }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8))), table(new Array(30).fill(5))]);

// src[pos…] 의 raw deflate 를 dict 에 이어 size 바이트로 푼다. 반환: dict + 푼 것
function inflate(src, pos, dict, size) {
  const out = new Uint8Array(dict.length + size); out.set(dict);
  let o = dict.length, hold = 0, nb = 0, last = 0;
  const bits = (n) => {
    while (nb < n) { if (pos >= src.length) throw new Error("압축 자료가 끊겼다"); hold |= src[pos++] << nb; nb += 8; }
    const v = hold & ((1 << n) - 1); hold >>>= n; nb -= n; return v;
  };
  const symbol = (t) => {
    let code = 0, first = 0, at = 0;
    for (let l = 1; l < 16; l++) {
      code |= bits(1); const c = t.count[l];
      if (code - c < first) return t.sym[at + code - first];
      at += c; first = (first + c) << 1; code <<= 1;
    }
    throw new Error("잘못된 부호");
  };
  while (!last) {
    last = bits(1); const kind = bits(2);
    if (kind === 0) {
      hold = nb = 0; const n = src[pos] | (src[pos + 1] << 8); pos += 4;
      out.set(src.subarray(pos, pos + n), o); pos += n; o += n; continue;
    }
    if (kind === 3) throw new Error("잘못된 덩어리");
    let L, D;
    if (kind === 1) [L, D] = fixed();
    else {
      const nl = bits(5) + 257, nd = bits(5) + 1, nc = bits(4) + 4, cl = new Array(19).fill(0), lens = [];
      for (let i = 0; i < nc; i++) cl[ORDER[i]] = bits(3);
      const C = table(cl);
      while (lens.length < nl + nd) {
        const s = symbol(C);
        if (s < 16) { lens.push(s); continue; }
        const v = s === 16 ? lens[lens.length - 1] : 0;
        for (let k = s === 16 ? 3 + bits(2) : s === 17 ? 3 + bits(3) : 11 + bits(7); k > 0; k--) lens.push(v);
      }
      L = table(lens.slice(0, nl)); D = table(lens.slice(nl));
    }
    for (;;) {
      const s = symbol(L);
      if (s < 256) { out[o++] = s; continue; }
      if (s === 256) break;
      const n = LBASE[s - 257] + bits(LEXT[s - 257]), d = symbol(D), back = DBASE[d] + bits(DEXT[d]);
      for (let k = 0; k < n; k++, o++) out[o] = out[o - back];
    }
  }
  if (o !== out.length) throw new Error("길이가 맞지 않는다");
  return out;
}

function bytesOf(d) {
  if (typeof d === "string") { const s = atob(d), b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b; }
  return d instanceof Uint8Array ? d : new Uint8Array(d instanceof ArrayBuffer ? d : d.buffer);
}
// 연결 하나에 하나씩. 순서대로 온 덩어리를 원래 메시지로 되돌린다.
function reader() {
  let hist = new Uint8Array(0);
  const num = (b, p) => { let v = 0, m = 1, c; do { c = b[p.i++]; v += (c & 127) * m; m *= 128; } while (c & 128); return v; };
  return function read(d) {
    const src = bytesOf(d), p = { i: 0 }, size = num(src, p), all = inflate(src, p.i, hist, size), body = all.subarray(hist.length);
    hist = all.slice(Math.max(0, all.length - HIST));
    const q = { i: 0 }, n = num(body, q), msg = JSON.parse(new TextDecoder().decode(body.subarray(q.i, q.i + n)));
    const bin = (r) => body.slice(q.i + n + r.$b[0], q.i + n + r.$b[0] + r.$b[1]);
    if (msg.vis && msg.vis.$b) msg.vis = bin(msg.vis);
    if (msg.map && msg.map.tilesIdx && msg.map.tilesIdx.$b) msg.map.tilesIdx = bin(msg.map.tilesIdx);
    return msg;
  };
}

return { reader, inflate, HIST };
});
