"use strict";

// 스냅샷을 연결마다 이어지는 사전으로 압축한다. 푸는 쪽과 형식 설명은 public/js/wire.js.
const zlib = require("zlib");
const { HIST } = require("../public/js/wire");

const num = (v) => { const o = []; while (v > 127) { o.push(v % 128 + 128); v = Math.floor(v / 128); } o.push(v); return Buffer.from(o); };

function writer() {
  let hist = Buffer.alloc(0);
  return function write(view) {
    const msg = { ...view }, bins = []; let off = 0;
    const put = (b) => { const r = { $b: [off, b.length] }; bins.push(b); off += b.length; return r; };
    if (Buffer.isBuffer(msg.vis)) msg.vis = put(msg.vis);
    if (msg.map && Buffer.isBuffer(msg.map.tilesIdx)) msg.map = { ...msg.map, tilesIdx: put(msg.map.tilesIdx) };
    const json = Buffer.from(JSON.stringify(msg)), body = Buffer.concat([num(json.length), json, ...bins]);
    const opt = { level: 6 }; if (hist.length) opt.dictionary = hist;
    const out = Buffer.concat([num(body.length), zlib.deflateRawSync(body, opt)]);
    hist = Buffer.from(Buffer.concat([hist, body]).subarray(-HIST));
    // 이진 메시지는 머리글이 약 45바이트 붙는다 — 아주 짧은 것은 글자로 바꿔 보내는 편이 작다.
    return out.length < 90 ? out.toString("base64") : out;
  };
}
module.exports = { writer };
