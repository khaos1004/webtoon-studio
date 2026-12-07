import type { BlendMode, Effect, EffectParams } from './types';
import { getMaterial } from './materials';
import { blurChannel, radiusToBox } from './blur';
import { fillPoly, type Bounds } from './mask';

export interface RGBA {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export const cloneRGBA = (s: RGBA): RGBA => ({ data: new Uint8ClampedArray(s.data), width: s.width, height: s.height });

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const RAD = Math.PI / 180;

export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  const n = h.length === 3 ? h.split('').map((c) => c + c).join('') : h.padEnd(6, '0');
  return [parseInt(n.slice(0, 2), 16) || 0, parseInt(n.slice(2, 4), 16) || 0, parseInt(n.slice(4, 6), 16) || 0];
}

/* ------------------------------------------------------------------ */
/* 물체 버퍼: 선택한 픽셀(프리멀티플라이드)만 따로 떼어 둔 작은 창        */
/* ------------------------------------------------------------------ */

interface Obj {
  x0: number;
  y0: number;
  w: number;
  h: number;
  r: Float32Array;
  g: Float32Array;
  b: Float32Array;
  a: Float32Array;
}

function makeObj(src: RGBA, mask: Float32Array, b: Bounds, reach: number): Obj {
  const x0 = Math.max(0, Math.floor(b.x0 - reach));
  const y0 = Math.max(0, Math.floor(b.y0 - reach));
  const x1 = Math.min(src.width, Math.ceil(b.x1 + reach));
  const y1 = Math.min(src.height, Math.ceil(b.y1 + reach));
  const w = Math.max(1, x1 - x0);
  const h = Math.max(1, y1 - y0);
  const o: Obj = { x0, y0, w, h, r: new Float32Array(w * h), g: new Float32Array(w * h), b: new Float32Array(w * h), a: new Float32Array(w * h) };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const gi = (y0 + y) * src.width + (x0 + x);
      const m = mask[gi];
      if (m <= 0) continue;
      const i = y * w + x;
      const q = gi * 4;
      o.r[i] = src.data[q] * m;
      o.g[i] = src.data[q + 1] * m;
      o.b[i] = src.data[q + 2] * m;
      o.a[i] = m;
    }
  }
  return o;
}

function blurObj(o: Obj, radius: number): Obj {
  if (radius < 0.5) return o;
  const r = radiusToBox(radius);
  return {
    ...o,
    r: blurChannel(o.r, o.w, o.h, r, r, 3),
    g: blurChannel(o.g, o.w, o.h, r, r, 3),
    b: blurChannel(o.b, o.w, o.h, r, r, 3),
    a: blurChannel(o.a, o.w, o.h, r, r, 3),
  };
}

/** 물체 버퍼를 전역 좌표(gx, gy)에서 쌍선형 샘플 → acc[r,g,b,a] (프리멀티플라이드) */
function sampleObj(o: Obj, gx: number, gy: number) {
  const fx0 = gx - o.x0 - 0.5;
  const fy0 = gy - o.y0 - 0.5;
  const x0 = Math.floor(fx0);
  const y0 = Math.floor(fy0);
  const fx = fx0 - x0;
  const fy = fy0 - y0;
  let r = 0;
  let g = 0;
  let b = 0;
  let a = 0;
  for (let j = 0; j < 2; j++) {
    const yy = y0 + j;
    if (yy < 0 || yy >= o.h) continue;
    const wy = j ? fy : 1 - fy;
    for (let i = 0; i < 2; i++) {
      const xx = x0 + i;
      if (xx < 0 || xx >= o.w) continue;
      const wgt = (i ? fx : 1 - fx) * wy;
      const k = yy * o.w + xx;
      r += o.r[k] * wgt;
      g += o.g[k] * wgt;
      b += o.b[k] * wgt;
      a += o.a[k] * wgt;
    }
  }
  acc[0] = r;
  acc[1] = g;
  acc[2] = b;
  acc[3] = a;
}

const acc = new Float32Array(4);

/** 이미지(src) 쌍선형 샘플 → acc[r,g,b] */
function sampleImg(src: RGBA, gx: number, gy: number) {
  const W = src.width;
  const H = src.height;
  const fx0 = gx - 0.5;
  const fy0 = gy - 0.5;
  const x0 = Math.floor(fx0);
  const y0 = Math.floor(fy0);
  const fx = fx0 - x0;
  const fy = fy0 - y0;
  let r = 0;
  let g = 0;
  let b = 0;
  for (let j = 0; j < 2; j++) {
    const yy = clamp(y0 + j, 0, H - 1);
    const wy = j ? fy : 1 - fy;
    for (let i = 0; i < 2; i++) {
      const xx = clamp(x0 + i, 0, W - 1);
      const wgt = (i ? fx : 1 - fx) * wy;
      const q = (yy * W + xx) * 4;
      r += src.data[q] * wgt;
      g += src.data[q + 1] * wgt;
      b += src.data[q + 2] * wgt;
    }
  }
  acc[0] = r;
  acc[1] = g;
  acc[2] = b;
}

/* ------------------------------------------------------------------ */
/* 흔들림 / 잔상: 선택 영역의 실제 픽셀을 복제·이동·회전해서 겹친다    */
/* ------------------------------------------------------------------ */

interface Ghost {
  dx: number;
  dy: number;
  rot: number;
  a: number;
  tint: number;
}

function drawGhost(out: RGBA, o: Obj, b: Bounds, g: Ghost, tintRgb: [number, number, number]) {
  const W = out.width;
  const H = out.height;
  const rad = g.rot * RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const { cx, cy } = b;
  let minx = Infinity;
  let miny = Infinity;
  let maxx = -Infinity;
  let maxy = -Infinity;
  for (const [px, py] of [
    [o.x0, o.y0],
    [o.x0 + o.w, o.y0],
    [o.x0, o.y0 + o.h],
    [o.x0 + o.w, o.y0 + o.h],
  ]) {
    const rx = cx + (px - cx) * cos - (py - cy) * sin + g.dx;
    const ry = cy + (px - cx) * sin + (py - cy) * cos + g.dy;
    minx = Math.min(minx, rx);
    maxx = Math.max(maxx, rx);
    miny = Math.min(miny, ry);
    maxy = Math.max(maxy, ry);
  }
  const xs = Math.max(0, Math.floor(minx) - 1);
  const xe = Math.min(W - 1, Math.ceil(maxx) + 1);
  const ys = Math.max(0, Math.floor(miny) - 1);
  const ye = Math.min(H - 1, Math.ceil(maxy) + 1);
  const od = out.data;
  for (let y = ys; y <= ye; y++) {
    for (let x = xs; x <= xe; x++) {
      const qx = x + 0.5 - g.dx - cx;
      const qy = y + 0.5 - g.dy - cy;
      sampleObj(o, cx + qx * cos + qy * sin, cy - qx * sin + qy * cos);
      const pa = acc[3];
      if (pa <= 0.002) continue;
      const A = clamp(pa * g.a, 0, 1);
      const p = (y * W + x) * 4;
      let r = acc[0] / pa;
      let gg = acc[1] / pa;
      let bb = acc[2] / pa;
      if (g.tint > 0) {
        r += (tintRgb[0] - r) * g.tint;
        gg += (tintRgb[1] - gg) * g.tint;
        bb += (tintRgb[2] - bb) * g.tint;
      }
      od[p] += (r - od[p]) * A;
      od[p + 1] += (gg - od[p + 1]) * A;
      od[p + 2] += (bb - od[p + 2]) * A;
    }
  }
}

function ghosts(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams, mode: 'shake' | 'trail'): RGBA {
  const out = cloneRGBA(src);
  const rand = mulberry32(p.seed);
  const dirx = Math.cos(p.angle * RAD);
  const diry = Math.sin(p.angle * RAD);
  const n = Math.max(1, Math.round(p.count));
  const list: Ghost[] = [];
  const fall = clamp(p.falloff, 0, 1);
  const tint = clamp(p.tint, 0, 1);
  if (mode === 'trail') {
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      list.push({ dx: -dirx * p.distance * t, dy: -diry * p.distance * t, rot: -p.rotation * t, a: p.strength * (1 - fall * (t - 1 / n) / (1 - 1 / n + 1e-6) * 0.92), tint: tint * t });
    }
  } else if (p.style === 'line') {
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      for (const s of [1, -1]) {
        list.push({ dx: s * dirx * p.distance * t, dy: s * diry * p.distance * t, rot: s * p.rotation * t, a: p.strength * (1 - fall * 0.8 * t) * 0.9, tint: tint * t });
      }
    }
  } else {
    for (let k = 0; k < n * 2; k++) {
      const ang = rand() * Math.PI * 2;
      const rad = Math.sqrt(rand()) * p.distance;
      list.push({ dx: Math.cos(ang) * rad, dy: Math.sin(ang) * rad, rot: (rand() * 2 - 1) * p.rotation, a: p.strength * (0.45 + 0.4 * rand()), tint: tint * rand() });
    }
  }
  list.sort((a, c) => a.a - c.a);
  const reach = p.distance * 1.1 + Math.abs(p.rotation) * 4 + p.soft * 2 + 4;
  const obj = blurObj(makeObj(src, mask, b, reach), p.soft);
  const tintRgb = hexToRgb(p.tintColor);
  for (const g of list) drawGhost(out, obj, b, g, tintRgb);

  // 원본 물체를 맨 위에 다시 올린다
  const W = src.width;
  const o = out.data;
  const s = src.data;
  for (let y = b.y0; y < b.y1; y++) {
    for (let x = b.x0; x < b.x1; x++) {
      const i = y * W + x;
      const m = mask[i];
      if (m <= 0) continue;
      const q = i * 4;
      o[q] = o[q] * (1 - m) + s[q] * m;
      o[q + 1] = o[q + 1] * (1 - m) + s[q + 1] * m;
      o[q + 2] = o[q + 2] * (1 - m) + s[q + 2] * m;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 흔들림(진동): 물체 자체가 떨리는 것처럼 보이게 한다                  */
/*  1) 물체를 여러 위치(자세)에 놓고, 자세와 자세 사이를 촘촘히 채운다  */
/*  2) 전부 평균 → 겹친 곳은 진하고, 한 번만 지나간 곳은 반투명 잔상    */
/*  3) 물체가 있던 자리는 배경으로 메워 원본이 또렷하게 남지 않게 한다   */
/* ------------------------------------------------------------------ */

interface Pose {
  dx: number;
  dy: number;
  rot: number;
  w: number;
  tint: number;
}

function shakeVibrate(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const rand = mulberry32(p.seed);
  const dirx = Math.cos(p.angle * RAD);
  const diry = Math.sin(p.angle * RAD);
  const n = Math.max(1, Math.round(p.count));
  const D = Math.max(0, p.distance);
  const fall = clamp(p.falloff, 0, 1);
  const tint = clamp(p.tint, 0, 1);
  const smear = clamp(p.amount, 0, 1);

  // 1) 핵심 자세(키 포즈): 지나가는 순서대로 나열한다
  const keys: Pose[] = [];
  if (p.style === 'random') {
    keys.push({ dx: 0, dy: 0, rot: 0, w: 1, tint: 0 });
    for (let k = 0; k < n * 2; k++) {
      const ang = rand() * Math.PI * 2;
      const r = (0.35 + 0.65 * Math.sqrt(rand())) * D;
      const t = r / (D || 1);
      keys.push({ dx: Math.cos(ang) * r, dy: Math.sin(ang) * r, rot: (rand() * 2 - 1) * p.rotation, w: 1 - fall * 0.75 * t, tint: tint * t });
    }
    keys.push({ dx: 0, dy: 0, rot: 0, w: 1, tint: 0 });
  } else {
    // 방향선: 한쪽 끝 → 가운데 → 반대쪽 끝으로 왕복
    for (let k = -n; k <= n; k++) {
      const t = k / n;
      const at = Math.abs(t);
      keys.push({ dx: dirx * D * t, dy: diry * D * t, rot: p.rotation * t, w: 1 - fall * 0.75 * at, tint: tint * at });
    }
  }

  // 2) 키 포즈 사이를 메우는 중간 자세(번짐)
  const reach = D * 1.05 + (Math.abs(p.rotation) * RAD * Math.hypot(b.x1 - b.x0, b.y1 - b.y0)) / 2 + p.soft * 2 + 4;
  const obj = blurObj(makeObj(src, mask, b, reach), p.soft);
  const area = obj.w * obj.h;
  const budget = Math.max(keys.length, Math.floor(30e6 / area));
  let gapPx = 0;
  for (let k = 1; k < keys.length; k++) gapPx += Math.hypot(keys[k].dx - keys[k - 1].dx, keys[k].dy - keys[k - 1].dy) + Math.abs(keys[k].rot - keys[k - 1].rot) * 3;
  const perPx = smear > 0 ? clamp((budget - keys.length) / Math.max(1, gapPx), 0, 0.8) : 0;
  const poses: Pose[] = [];
  for (let k = 0; k < keys.length; k++) {
    const a = keys[k];
    poses.push({ ...a, w: a.w * (1 + (1 - smear) * 2) });
    if (k + 1 >= keys.length || perPx <= 0) continue;
    const c = keys[k + 1];
    const gap = Math.hypot(c.dx - a.dx, c.dy - a.dy) + Math.abs(c.rot - a.rot) * 3;
    const m = Math.floor(gap * perPx);
    for (let j = 1; j <= m; j++) {
      const t = j / (m + 1);
      // 중간 자세 전체 무게가 간격 길이에 비례하도록(촘촘해도 과하게 진해지지 않게)
      const ww = (smear * 1.6 * (gap / 10)) / m;
      poses.push({
        dx: a.dx + (c.dx - a.dx) * t,
        dy: a.dy + (c.dy - a.dy) * t,
        rot: a.rot + (c.rot - a.rot) * t,
        w: ww * (a.w + (c.w - a.w) * t),
        tint: a.tint + (c.tint - a.tint) * t,
      });
    }
  }
  let wsum = 0;
  for (const q of poses) wsum += q.w;
  const cosA = poses.map((q) => Math.cos(q.rot * RAD));
  const sinA = poses.map((q) => Math.sin(q.rot * RAD));

  // 3) 평균 합성 + 빈자리 배경 메우기
  const fill = fillBackground(src, mask, obj.x0, obj.y0, obj.w, obj.h, clamp(D * 0.5, 6, 40));
  const [tr, tg, tb] = hexToRgb(p.tintColor);
  const S = clamp(p.strength, 0, 1);
  const keep = clamp(p.sharp, 0, 1);
  const { cx, cy } = b;
  const od = out.data;
  const sd = src.data;
  for (let y = 0; y < obj.h; y++) {
    for (let x = 0; x < obj.w; x++) {
      const gx = obj.x0 + x + 0.5;
      const gy = obj.y0 + y + 0.5;
      let pr = 0;
      let pg = 0;
      let pb = 0;
      let pa = 0;
      for (let k = 0; k < poses.length; k++) {
        const q = poses[k];
        const qx = gx - q.dx - cx;
        const qy = gy - q.dy - cy;
        sampleObj(obj, cx + qx * cosA[k] + qy * sinA[k], cy - qx * sinA[k] + qy * cosA[k]);
        const a = acc[3];
        if (a <= 0) continue;
        let r = acc[0];
        let g = acc[1];
        let bl = acc[2];
        if (q.tint > 0) {
          r += (tr * a - r) * q.tint;
          g += (tg * a - g) * q.tint;
          bl += (tb * a - bl) * q.tint;
        }
        pr += r * q.w;
        pg += g * q.w;
        pb += bl * q.w;
        pa += a * q.w;
      }
      const gi = (obj.y0 + y) * W + (obj.x0 + x);
      const m = mask[gi];
      if (pa <= 0 && m <= 0) continue;
      pr /= wsum;
      pg /= wsum;
      pb /= wsum;
      pa /= wsum;
      const q = gi * 4;
      const li = y * obj.w + x;
      const br = sd[q] * (1 - m) + fill[0][li] * m;
      const bg = sd[q + 1] * (1 - m) + fill[1][li] * m;
      const bb = sd[q + 2] * (1 - m) + fill[2][li] * m;
      let rr = br * (1 - pa) + pr;
      let rg = bg * (1 - pa) + pg;
      let rb = bb * (1 - pa) + pb;
      // 원본 선명도: 제자리 물체를 살짝 다시 비친다
      const km = m * keep;
      if (km > 0) {
        rr += (sd[q] - rr) * km;
        rg += (sd[q + 1] - rg) * km;
        rb += (sd[q + 2] - rb) * km;
      }
      od[q] = sd[q] + (rr - sd[q]) * S;
      od[q + 1] = sd[q + 1] + (rg - sd[q + 1]) * S;
      od[q + 2] = sd[q + 2] + (rb - sd[q + 2]) * S;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 방향성 모션 블러                                                    */
/*  1) 선택한 물체만 떼어 경로를 따라 번지게 한다(가중 평균)            */
/*  2) 물체가 있던 자리는 주변 배경색으로 메운다(정규화 컨볼루션)         */
/*  3) 번진 물체를 그 위에 올린다 → 가장자리에 원본이 비쳐 보이지 않음   */
/* ------------------------------------------------------------------ */

function fillBackground(src: RGBA, mask: Float32Array, x0: number, y0: number, w: number, h: number, radius: number) {
  const n = w * h;
  const wm = new Float32Array(n);
  const ch = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const gi = (y0 + y) * src.width + (x0 + x);
      const wgt = clamp(1 - mask[gi] * 1.6, 0, 1);
      const i = y * w + x;
      wm[i] = wgt;
      ch[0][i] = src.data[gi * 4] * wgt;
      ch[1][i] = src.data[gi * 4 + 1] * wgt;
      ch[2][i] = src.data[gi * 4 + 2] * wgt;
    }
  }
  const run = (r: number) => ({ w: blurChannel(wm, w, h, r, r, 3), c: ch.map((c) => blurChannel(c, w, h, r, r, 3)) });
  const r1 = radiusToBox(radius);
  const a = run(r1);
  const bigger = run(Math.max(r1 * 3, r1 + 6));
  const out = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  for (let i = 0; i < n; i++) {
    const wa = a.w[i];
    const wb = bigger.w[i];
    const gi = (y0 + ((i / w) | 0)) * src.width + x0 + (i % w);
    const t = clamp(wa / 0.2, 0, 1);
    for (let c = 0; c < 3; c++) {
      const vb = wb > 0.004 ? bigger.c[c][i] / wb : src.data[gi * 4 + c];
      const va = wa > 0.04 ? a.c[c][i] / wa : vb;
      out[c][i] = vb * (1 - t) + va * t;
    }
  }
  return out;
}

function motionBlur(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const L = Math.max(1, p.distance);
  const dirx = Math.cos(p.angle * RAD);
  const diry = Math.sin(p.angle * RAD);
  const reach = L + 2;
  const o = makeObj(src, mask, b, reach);
  // 영역이 아주 넓으면(배경 전체 등) 샘플 수를 줄여 미리보기 속도를 지킨다
  const taps = clamp(Math.min(Math.round(L * 0.9) + 3, Math.floor(36e6 / (o.w * o.h))), 5, 100);
  const fill = fillBackground(src, mask, o.x0, o.y0, o.w, o.h, clamp(L * 0.5, 6, 40));
  const fall = clamp(p.falloff, 0, 1);
  const wts = new Float32Array(taps);
  const offs = new Float32Array(taps);
  let wsum = 0;
  for (let k = 0; k < taps; k++) {
    const t = k / (taps - 1);
    offs[k] = p.oneSided ? L * t : L * (t - 0.5);
    wts[k] = p.oneSided ? 1 - fall * t * 0.95 : 1 - Math.abs(2 * t - 1) * 0.55;
    wsum += wts[k];
  }
  const S = clamp(p.strength, 0, 1);
  const od = out.data;
  const sd = src.data;
  for (let y = 0; y < o.h; y++) {
    for (let x = 0; x < o.w; x++) {
      const gx = o.x0 + x + 0.5;
      const gy = o.y0 + y + 0.5;
      let pr = 0;
      let pg = 0;
      let pb = 0;
      let pa = 0;
      for (let k = 0; k < taps; k++) {
        sampleObj(o, gx + dirx * offs[k], gy + diry * offs[k]);
        const w = wts[k];
        pr += acc[0] * w;
        pg += acc[1] * w;
        pb += acc[2] * w;
        pa += acc[3] * w;
      }
      pr /= wsum;
      pg /= wsum;
      pb /= wsum;
      pa /= wsum;
      const gi = (o.y0 + y) * W + (o.x0 + x);
      const q = gi * 4;
      const m = mask[gi];
      const li = y * o.w + x;
      // 물체가 있던 자리는 배경으로 메우고, 번진 물체를 올린다
      const br = sd[q] * (1 - m) + fill[0][li] * m;
      const bg = sd[q + 1] * (1 - m) + fill[1][li] * m;
      const bb = sd[q + 2] * (1 - m) + fill[2][li] * m;
      const rr = br * (1 - pa) + pr;
      const rg = bg * (1 - pa) + pg;
      const rb = bb * (1 - pa) + pb;
      od[q] = sd[q] + (rr - sd[q]) * S;
      od[q + 1] = sd[q + 1] + (rg - sd[q + 1]) * S;
      od[q + 2] = sd[q + 2] + (rb - sd[q + 2]) * S;
    }
  }
  if (p.sharp > 0) {
    for (let y = b.y0; y < b.y1; y++) {
      for (let x = b.x0; x < b.x1; x++) {
        const i = y * W + x;
        const m = mask[i] * p.sharp;
        if (m <= 0) continue;
        const q = i * 4;
        od[q] = od[q] * (1 - m) + sd[q] * m;
        od[q + 1] = od[q + 1] * (1 - m) + sd[q + 1] * m;
        od[q + 2] = od[q + 2] * (1 - m) + sd[q + 2] * m;
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 일반 블러 / 색 보정 / 망점 / 빛                                     */
/* ------------------------------------------------------------------ */

function splitRGB(src: RGBA): Float32Array[] {
  const n = src.width * src.height;
  const ch = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  const d = src.data;
  for (let i = 0; i < n; i++) {
    ch[0][i] = d[i * 4];
    ch[1][i] = d[i * 4 + 1];
    ch[2][i] = d[i * 4 + 2];
  }
  return ch;
}

function gaussian(src: RGBA, mask: Float32Array, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const H = src.height;
  const r = radiusToBox(p.blur);
  const ch = splitRGB(src).map((c) => blurChannel(c, W, H, r, r, 3));
  const o = out.data;
  for (let i = 0; i < W * H; i++) {
    const m = mask[i] * p.strength;
    if (m <= 0) continue;
    o[i * 4] = o[i * 4] * (1 - m) + ch[0][i] * m;
    o[i * 4 + 1] = o[i * 4 + 1] * (1 - m) + ch[1][i] * m;
    o[i * 4 + 2] = o[i * 4 + 2] * (1 - m) + ch[2][i] * m;
  }
  return out;
}

function colorAdjust(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const o = out.data;
  const hue = p.hue * RAD;
  const c = Math.cos(hue);
  const s = Math.sin(hue);
  const hm = [
    0.213 + c * 0.787 - s * 0.213, 0.715 - c * 0.715 - s * 0.715, 0.072 - c * 0.072 + s * 0.928,
    0.213 - c * 0.213 + s * 0.143, 0.715 + c * 0.285 + s * 0.14, 0.072 - c * 0.072 - s * 0.283,
    0.213 - c * 0.213 - s * 0.787, 0.715 - c * 0.715 + s * 0.715, 0.072 + c * 0.928 + s * 0.072,
  ];
  for (let y = b.y0; y < b.y1; y++) {
    for (let x = b.x0; x < b.x1; x++) {
      const i = y * W + x;
      const m = mask[i] * p.strength;
      if (m <= 0) continue;
      const q = i * 4;
      let r = o[q];
      let g = o[q + 1];
      let bl = o[q + 2];
      if (p.mode === 'gray') {
        r = g = bl = 0.299 * r + 0.587 * g + 0.114 * bl;
      } else if (p.mode === 'sepia') {
        const nr = 0.393 * r + 0.769 * g + 0.189 * bl;
        const ng = 0.349 * r + 0.686 * g + 0.168 * bl;
        const nb = 0.272 * r + 0.534 * g + 0.131 * bl;
        r = nr;
        g = ng;
        bl = nb;
      } else if (p.mode === 'invert') {
        r = 255 - r;
        g = 255 - g;
        bl = 255 - bl;
      }
      if (p.hue !== 0) {
        const nr = hm[0] * r + hm[1] * g + hm[2] * bl;
        const ng = hm[3] * r + hm[4] * g + hm[5] * bl;
        const nb = hm[6] * r + hm[7] * g + hm[8] * bl;
        r = nr;
        g = ng;
        bl = nb;
      }
      const l = 0.299 * r + 0.587 * g + 0.114 * bl;
      r = l + (r - l) * p.saturation;
      g = l + (g - l) * p.saturation;
      bl = l + (bl - l) * p.saturation;
      r = (r - 128) * p.contrast + 128 + p.brightness * 2.55;
      g = (g - 128) * p.contrast + 128 + p.brightness * 2.55;
      bl = (bl - 128) * p.contrast + 128 + p.brightness * 2.55;
      o[q] = o[q] * (1 - m) + clamp(r, 0, 255) * m;
      o[q + 1] = o[q + 1] * (1 - m) + clamp(g, 0, 255) * m;
      o[q + 2] = o[q + 2] * (1 - m) + clamp(bl, 0, 255) * m;
    }
  }
  return out;
}

function halftone(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const o = out.data;
  const [cr, cg, cb] = hexToRgb(p.color === '#ffffff' ? '#000000' : p.color);
  const cell = Math.max(2, p.dot);
  const th = p.dotAngle * RAD;
  const ct = Math.cos(th);
  const st = Math.sin(th);
  const ga = p.angle * RAD;
  const gx = Math.cos(ga);
  const gy = Math.sin(ga);
  const span = Math.max(1, Math.abs((b.x1 - b.x0) * gx) + Math.abs((b.y1 - b.y0) * gy));
  const stip = Math.max(1.5, cell / 2.6);
  for (let y = b.y0; y < b.y1; y++) {
    for (let x = b.x0; x < b.x1; x++) {
      const i = y * W + x;
      const m = mask[i] * p.strength;
      if (m <= 0) continue;
      const q = i * 4;
      let dark: number;
      if (p.toneSource === 'flat') dark = p.density;
      else if (p.toneSource === 'gradient') dark = p.density * clamp(((x - b.cx) * gx + (y - b.cy) * gy) / span + 0.5, 0, 1);
      else dark = 1 - (0.299 * o[q] + 0.587 * o[q + 1] + 0.114 * o[q + 2]) / 255;
      dark = clamp(dark, 0, 1);
      const u = ((x + 0.5) * ct + (y + 0.5) * st) / cell;
      const v = (-(x + 0.5) * st + (y + 0.5) * ct) / cell;
      let ink: number;
      if (p.tone === 'line') {
        ink = clamp((dark / 2 - Math.abs(v - Math.floor(v) - 0.5)) * cell + 0.5, 0, 1);
      } else if (p.tone === 'cross') {
        const k = dark * 0.62;
        const a = clamp((k / 2 - Math.abs(v - Math.floor(v) - 0.5)) * cell + 0.5, 0, 1);
        const c = clamp((k / 2 - Math.abs(u - Math.floor(u) - 0.5)) * cell + 0.5, 0, 1);
        ink = Math.max(a, c);
      } else if (p.tone === 'stipple') {
        ink = hash2(Math.floor(x / stip), Math.floor(y / stip), p.seed) < Math.pow(dark, 1.15) ? 1 : 0;
      } else {
        const d = Math.hypot(u - Math.floor(u) - 0.5, v - Math.floor(v) - 0.5);
        ink = clamp((Math.sqrt(dark) * 0.7071 - d) * cell + 0.5, 0, 1);
      }
      const nr = 255 + (cr - 255) * ink;
      const ng = 255 + (cg - 255) * ink;
      const nb = 255 + (cb - 255) * ink;
      o[q] = o[q] * (1 - m) + nr * m;
      o[q + 1] = o[q + 1] * (1 - m) + ng * m;
      o[q + 2] = o[q + 2] * (1 - m) + nb * m;
    }
  }
  return out;
}

function glow(src: RGBA, mask: Float32Array, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const H = src.height;
  const n = W * H;
  const d = src.data;
  const thr = clamp(p.threshold, 0, 254);
  const em = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  for (let i = 0; i < n; i++) {
    const m = mask[i];
    if (m <= 0) continue;
    const lum = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
    const k = clamp((lum - thr) / (255 - thr), 0, 1) * m;
    em[0][i] = d[i * 4] * k;
    em[1][i] = d[i * 4 + 1] * k;
    em[2][i] = d[i * 4 + 2] * k;
  }
  const r = radiusToBox(p.blur);
  const wide = em.map((c) => blurChannel(c, W, H, r, r, 3));
  const tight = em.map((c) => blurChannel(c, W, H, Math.max(1, Math.round(r / 3)), Math.max(1, Math.round(r / 3)), 2));
  const o = out.data;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) {
      const g = (wide[c][i] * 0.8 + tight[c][i] * 0.6) * p.strength * 1.6;
      const base = o[i * 4 + c];
      // 스크린 합성
      o[i * 4 + c] = 255 - ((255 - base) * (255 - clamp(g, 0, 255))) / 255;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 속도선 / 집중선: 선 레이어를 만들고 영역으로 잘라서 합성             */
/* ------------------------------------------------------------------ */

function drawTaperLine(layer: Float32Array, W: number, H: number, x0: number, y0: number, x1: number, y1: number, width: number, taper: 'both' | 'tip') {
  const vx = x1 - x0;
  const vy = y1 - y0;
  const len2 = vx * vx + vy * vy;
  if (len2 < 1) return;
  const minx = Math.max(0, Math.floor(Math.min(x0, x1) - width - 1));
  const maxx = Math.min(W - 1, Math.ceil(Math.max(x0, x1) + width + 1));
  const miny = Math.max(0, Math.floor(Math.min(y0, y1) - width - 1));
  const maxy = Math.min(H - 1, Math.ceil(Math.max(y0, y1) + width + 1));
  for (let y = miny; y <= maxy; y++) {
    for (let x = minx; x <= maxx; x++) {
      const px = x + 0.5 - x0;
      const py = y + 0.5 - y0;
      const t = clamp((px * vx + py * vy) / len2, 0, 1);
      const dist = Math.hypot(px - t * vx, py - t * vy);
      const wd = taper === 'both' ? width * Math.sin(Math.PI * t) : width * t;
      const cov = clamp(wd / 2 - dist + 0.5, 0, 1) * clamp(wd * 2, 0, 1);
      const idx = y * W + x;
      if (cov > layer[idx]) layer[idx] = cov;
    }
  }
}

function compositeLayer(out: RGBA, layer: Float32Array, region: Float32Array, color: string, strength: number) {
  const [cr, cg, cb] = hexToRgb(color);
  const o = out.data;
  for (let i = 0; i < layer.length; i++) {
    const a = layer[i] * region[i] * strength;
    if (a <= 0) continue;
    const q = i * 4;
    o[q] = o[q] * (1 - a) + cr * a;
    o[q + 1] = o[q + 1] * (1 - a) + cg * a;
    o[q + 2] = o[q + 2] * (1 - a) + cb * a;
  }
}

function speedLines(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const W = src.width;
  const H = src.height;
  const out = cloneRGBA(src);
  let layer: Float32Array = new Float32Array(W * H);
  const rand = mulberry32(p.seed);
  const base = p.angle * RAD;
  const half = Math.hypot(b.x1 - b.x0, b.y1 - b.y0) / 2 + p.spread;
  // 실제 속도선처럼 몇 개의 다발로 모인다: 다발 중심 주변에 촘촘하게, 일부는 흩어져서
  const bundles = Math.max(3, Math.round(p.lineCount / 9));
  const centers = Array.from({ length: bundles }, () => (rand() * 2 - 1) * half);
  for (let i = 0; i < p.lineCount; i++) {
    const a = base + (rand() - 0.5) * 0.045; // 선마다 ±1.3° 흔들림
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    const px = -dy;
    const py = dx;
    const u = rand() < 0.72 ? clamp(centers[Math.floor(rand() * bundles)] + (rand() + rand() - 1) * half * 0.16, -half, half) : (rand() * 2 - 1) * half;
    const len = p.lineLength * (0.3 + 0.7 * rand() * rand() + 0.25 * rand());
    const s0 = (rand() * 2 - 1) * half - len / 2;
    const x0 = b.cx + dx * s0 + px * u;
    const y0 = b.cy + dy * s0 + py * u;
    const w = p.lineWidth * (p.lineStyle === 'thick-thin' ? (i % 3 === 0 ? 1.9 : 0.55) : 0.55 + 0.9 * rand());
    // burst: 진행 방향 앞쪽이 굵고 뒤로 가늘게 끌리는 혜성 모양
    drawTaperLine(layer, W, H, x0, y0, x0 + dx * len, y0 + dy * len, w, p.lineStyle === 'burst' ? 'tip' : 'both');
  }
  if (p.soft > 0.4) {
    const r = radiusToBox(p.soft);
    layer = blurChannel(layer, W, H, r, r, 2);
  }
  let region: Float32Array = mask;
  if (p.avoidObject) {
    const r = radiusToBox(p.spread);
    const d = blurChannel(mask, W, H, r, r, 2);
    region = new Float32Array(W * H);
    for (let i = 0; i < region.length; i++) region[i] = clamp(d[i] * 3, 0, 1) * (1 - clamp(mask[i] * 1.5, 0, 1));
  }
  compositeLayer(out, layer, region, p.color, p.strength);
  return out;
}

function center(b: Bounds, p: EffectParams): [number, number] {
  return p.useCenter ? [p.centerX, p.centerY] : [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2];
}

function focusLines(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const W = src.width;
  const H = src.height;
  const out = cloneRGBA(src);
  const layer = new Float32Array(W * H);
  const rand = mulberry32(p.seed);
  const [cx, cy] = center(b, p);
  const R = Math.max(Math.hypot(b.x1 - cx, b.y1 - cy), Math.hypot(b.x0 - cx, b.y0 - cy), Math.hypot(b.x1 - cx, b.y0 - cy), Math.hypot(b.x0 - cx, b.y1 - cy));
  const n = Math.max(1, Math.round(p.lineCount));
  for (let i = 0; i < n; i++) {
    const ang = ((i + rand() * 0.8) / n) * Math.PI * 2;
    const r0 = p.innerRadius * R * (0.9 + 0.2 * rand());
    const r1 = R * (1.02 + 0.2 * rand());
    const cs = Math.cos(ang);
    const sn = Math.sin(ang);
    const wj = 0.5 + rand();
    if (p.lineStyle === 'burst') {
      // 바깥이 넓고 안쪽이 뾰족한 삼각형 (폭발 느낌)
      const half = (Math.PI / n) * (0.25 + 0.7 * rand()) ;
      const pts = [cx + cs * r0, cy + sn * r0, cx + Math.cos(ang - half) * r1, cy + Math.sin(ang - half) * r1, cx + Math.cos(ang + half) * r1, cy + Math.sin(ang + half) * r1];
      fillPoly(layer, W, H, pts, 'add');
    } else {
      const w = p.lineStyle === 'thick-thin' ? p.lineWidth * (i % 2 ? 0.45 : 1.9) * wj : p.lineWidth * wj;
      drawTaperLine(layer, W, H, cx + cs * r0, cy + sn * r0, cx + cs * r1, cy + sn * r1, w, 'tip');
    }
  }
  compositeLayer(out, layer, mask, p.color, p.strength);
  return out;
}

/* ------------------------------------------------------------------ */
/* 줌 블러 / 색수차 / 글리치 / 파동 : 선택 영역 안의 픽셀을 변형        */
/* ------------------------------------------------------------------ */

const smooth = (a: number, b: number, v: number) => {
  const t = clamp((v - a) / (b - a || 1), 0, 1);
  return t * t * (3 - 2 * t);
};

function zoomBlur(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const [cx, cy] = center(b, p);
  const R = Math.max(Math.hypot(b.x1 - cx, b.y1 - cy), Math.hypot(b.x0 - cx, b.y0 - cy), Math.hypot(b.x1 - cx, b.y0 - cy), Math.hypot(b.x0 - cx, b.y1 - cy), 1);
  const inner = p.innerRadius * R;
  const span = clamp(p.amount, 0, 1) * 0.45;
  const taps = 26;
  const o = out.data;
  for (let y = b.y0; y < b.y1; y++) {
    for (let x = b.x0; x < b.x1; x++) {
      const i = y * W + x;
      const m = mask[i] * p.strength;
      if (m <= 0) continue;
      const vx = x + 0.5 - cx;
      const vy = y + 0.5 - cy;
      const k = smooth(inner, inner + (R - inner) * 0.6 + 1, Math.hypot(vx, vy));
      if (k <= 0.001) continue;
      let r = 0;
      let g = 0;
      let bl = 0;
      for (let t = 0; t < taps; t++) {
        const sc = 1 - span * k * (t / (taps - 1));
        sampleImg(src, cx + vx * sc, cy + vy * sc);
        r += acc[0];
        g += acc[1];
        bl += acc[2];
      }
      const q = i * 4;
      const mm = m;
      o[q] = o[q] * (1 - mm) + (r / taps) * mm;
      o[q + 1] = o[q + 1] * (1 - mm) + (g / taps) * mm;
      o[q + 2] = o[q + 2] * (1 - mm) + (bl / taps) * mm;
    }
  }
  return out;
}

function chroma(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const dx = Math.cos(p.angle * RAD) * p.distance;
  const dy = Math.sin(p.angle * RAD) * p.distance;
  const o = out.data;
  for (let y = b.y0; y < b.y1; y++) {
    for (let x = b.x0; x < b.x1; x++) {
      const i = y * W + x;
      const m = mask[i] * p.strength;
      if (m <= 0) continue;
      sampleImg(src, x + 0.5 + dx, y + 0.5 + dy);
      const r = acc[0];
      sampleImg(src, x + 0.5 - dx, y + 0.5 - dy);
      const bl = acc[2];
      const q = i * 4;
      o[q] = o[q] * (1 - m) + r * m;
      o[q + 2] = o[q + 2] * (1 - m) + bl * m;
    }
  }
  return out;
}

function glitch(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const rand = mulberry32(p.seed);
  const n = Math.max(1, Math.round(p.count));
  const o = out.data;
  const split = Math.max(1, p.distance * 0.18);
  for (let k = 0; k < n; k++) {
    const y0 = Math.floor(b.y0 + rand() * (b.y1 - b.y0));
    const hh = Math.max(2, Math.floor(rand() * (b.y1 - b.y0) * 0.14 + 2));
    const sh = Math.round((rand() * 2 - 1) * p.distance);
    for (let y = y0; y < Math.min(b.y1, y0 + hh); y++) {
      for (let x = b.x0; x < b.x1; x++) {
        const i = y * W + x;
        const m = mask[i] * p.strength;
        if (m <= 0) continue;
        const sx = clamp(x - sh, 0, W - 1);
        const sxr = clamp(x - sh + Math.round(split), 0, W - 1);
        const sxb = clamp(x - sh - Math.round(split), 0, W - 1);
        const q = i * 4;
        o[q] = o[q] * (1 - m) + src.data[(y * W + sxr) * 4] * m;
        o[q + 1] = o[q + 1] * (1 - m) + src.data[(y * W + sx) * 4 + 1] * m;
        o[q + 2] = o[q + 2] * (1 - m) + src.data[(y * W + sxb) * 4 + 2] * m;
      }
    }
  }
  return out;
}

function wave(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const dx = Math.cos(p.angle * RAD);
  const dy = Math.sin(p.angle * RAD);
  const amp = p.distance;
  const per = Math.max(4, p.period);
  const o = out.data;
  for (let y = b.y0; y < b.y1; y++) {
    for (let x = b.x0; x < b.x1; x++) {
      const i = y * W + x;
      const m = mask[i] * p.strength;
      if (m <= 0) continue;
      const along = (x * dx + y * dy) / per;
      // 진행 방향에 수직으로 흔든다
      const d = Math.sin(along * Math.PI * 2 + p.seed) * amp;
      sampleImg(src, x + 0.5 - dy * d, y + 0.5 + dx * d);
      const q = i * 4;
      o[q] = o[q] * (1 - m) + acc[0] * m;
      o[q + 1] = o[q + 1] * (1 - m) + acc[1] * m;
      o[q + 2] = o[q + 2] * (1 - m) + acc[2] * m;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 음영 / 외곽선 / 그림자 / 노이즈 / 포스터 / 반짝임                     */
/* ------------------------------------------------------------------ */

function shade(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const dx = Math.cos(p.angle * RAD);
  const dy = Math.sin(p.angle * RAD);
  const corners = [
    b.x0 * dx + b.y0 * dy,
    b.x1 * dx + b.y0 * dy,
    b.x0 * dx + b.y1 * dy,
    b.x1 * dx + b.y1 * dy,
  ];
  const lo = Math.min(...corners);
  const hi = Math.max(...corners);
  const [cr, cg, cb] = hexToRgb(p.color);
  const o = out.data;
  const cover = clamp(p.amount, 0.05, 1);
  for (let y = b.y0; y < b.y1; y++) {
    for (let x = b.x0; x < b.x1; x++) {
      const i = y * W + x;
      const m = mask[i];
      if (m <= 0) continue;
      const t = (x * dx + y * dy - lo) / (hi - lo || 1); // 0 → 1 (방향 쪽이 어두움)
      const k = smooth(1 - cover, 1, t) * p.strength * m;
      if (k <= 0) continue;
      const q = i * 4;
      // 곱하기 합성
      o[q] = o[q] * (1 - k) + (o[q] * cr / 255) * k;
      o[q + 1] = o[q + 1] * (1 - k) + (o[q + 1] * cg / 255) * k;
      o[q + 2] = o[q + 2] * (1 - k) + (o[q + 2] * cb / 255) * k;
    }
  }
  return out;
}

/** 제곱 거리 변환(Felzenszwalb) — 안쪽(1) 픽셀까지의 거리. 안쪽은 0 */
function distanceOutside(inside: Uint8Array, w: number, h: number): Float32Array {
  const INF = 1e12;
  const f = new Float32Array(Math.max(w, h));
  const v = new Int32Array(Math.max(w, h));
  const z = new Float32Array(Math.max(w, h) + 1);
  const d = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) d[i] = inside[i] ? 0 : INF;
  const pass = (len: number, get: (i: number) => number, set: (i: number, val: number) => void) => {
    let k = 0;
    v[0] = 0;
    z[0] = -INF;
    z[1] = INF;
    for (let q = 1; q < len; q++) {
      let s: number;
      for (;;) {
        const vq = v[k];
        s = (get(q) + q * q - (get(vq) + vq * vq)) / (2 * q - 2 * vq);
        if (s <= z[k] && k > 0) k--;
        else break;
      }
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < len; q++) {
      while (z[k + 1] < q) k++;
      const vq = v[k];
      f[q] = (q - vq) * (q - vq) + get(vq);
    }
    for (let q = 0; q < len; q++) set(q, f[q]);
  };
  for (let x = 0; x < w; x++) pass(h, (i) => d[i * w + x], (i, val) => (d[i * w + x] = val));
  for (let y = 0; y < h; y++) pass(w, (i) => d[y * w + i], (i, val) => (d[y * w + i] = val));
  for (let i = 0; i < w * h; i++) d[i] = Math.sqrt(d[i]);
  return d;
}

function outline(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const H = src.height;
  const reach = Math.ceil(p.lineWidth + p.blur * 2 + 3);
  const x0 = Math.max(0, b.x0 - reach);
  const y0 = Math.max(0, b.y0 - reach);
  const x1 = Math.min(W, b.x1 + reach);
  const y1 = Math.min(H, b.y1 + reach);
  const w = x1 - x0;
  const h = y1 - y0;
  const inside = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) inside[y * w + x] = mask[(y0 + y) * W + x0 + x] > 0.5 ? 1 : 0;
  const d = distanceOutside(inside, w, h);
  const [cr, cg, cb] = hexToRgb(p.color);
  const o = out.data;
  const glowR = Math.max(0.01, p.blur / 2.2);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dist = d[y * w + x];
      if (dist <= 0) continue;
      const hardZone = dist <= p.lineWidth + 0.5;
      const hard = clamp(p.lineWidth + 0.5 - dist, 0, 1);
      const soft = p.blur > 0 ? Math.exp(-Math.max(0, dist - p.lineWidth) / glowR) * 0.75 : 0;
      const a = (hardZone ? hard : soft) * p.strength;
      if (a <= 0.003) continue;
      const q = ((y0 + y) * W + x0 + x) * 4;
      o[q] = o[q] * (1 - a) + cr * a;
      o[q + 1] = o[q + 1] * (1 - a) + cg * a;
      o[q + 2] = o[q + 2] * (1 - a) + cb * a;
    }
  }
  return out;
}

function dropShadow(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const H = src.height;
  const dx = Math.round(Math.cos(p.angle * RAD) * p.distance);
  const dy = Math.round(Math.sin(p.angle * RAD) * p.distance);
  const reach = Math.ceil(p.distance + p.blur * 2 + 4);
  const x0 = Math.max(0, b.x0 - reach);
  const y0 = Math.max(0, b.y0 - reach);
  const x1 = Math.min(W, b.x1 + reach);
  const y1 = Math.min(H, b.y1 + reach);
  const w = x1 - x0;
  const h = y1 - y0;
  let sh: Float32Array = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const sx = x0 + x - dx;
    const sy = y0 + y - dy;
    if (sx >= 0 && sy >= 0 && sx < W && sy < H) sh[y * w + x] = mask[sy * W + sx];
  }
  if (p.blur > 0.5) {
    const r = radiusToBox(p.blur);
    sh = blurChannel(sh, w, h, r, r, 3);
  }
  const [cr, cg, cb] = hexToRgb(p.color === '#ffffff' ? '#000000' : p.color);
  const o = out.data;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const gi = (y0 + y) * W + x0 + x;
    const a = sh[y * w + x] * (1 - clamp(mask[gi] * 1.0, 0, 1)) * p.strength;
    if (a <= 0.003) continue;
    const q = gi * 4;
    o[q] = o[q] * (1 - a) + (o[q] * cr / 255) * a;
    o[q + 1] = o[q + 1] * (1 - a) + (o[q + 1] * cg / 255) * a;
    o[q + 2] = o[q + 2] * (1 - a) + (o[q + 2] * cb / 255) * a;
  }
  return out;
}

function hash2(x: number, y: number, seed: number) {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function grain(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const cell = Math.max(1, Math.round(p.dot / 3));
  const amt = p.amount * 90;
  const o = out.data;
  for (let y = b.y0; y < b.y1; y++) {
    for (let x = b.x0; x < b.x1; x++) {
      const i = y * W + x;
      const m = mask[i] * p.strength;
      if (m <= 0) continue;
      const cx = Math.floor(x / cell);
      const cy = Math.floor(y / cell);
      const n0 = (hash2(cx, cy, p.seed) - 0.5) * 2 * amt * m;
      const q = i * 4;
      if (p.mono) {
        o[q] = clamp(o[q] + n0, 0, 255);
        o[q + 1] = clamp(o[q + 1] + n0, 0, 255);
        o[q + 2] = clamp(o[q + 2] + n0, 0, 255);
      } else {
        o[q] = clamp(o[q] + n0, 0, 255);
        o[q + 1] = clamp(o[q + 1] + (hash2(cx, cy, p.seed + 7) - 0.5) * 2 * amt * m, 0, 255);
        o[q + 2] = clamp(o[q + 2] + (hash2(cx, cy, p.seed + 13) - 0.5) * 2 * amt * m, 0, 255);
      }
    }
  }
  return out;
}

function poster(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const lv = Math.max(2, Math.round(p.levels));
  const step = 255 / (lv - 1);
  const o = out.data;
  for (let y = b.y0; y < b.y1; y++) {
    for (let x = b.x0; x < b.x1; x++) {
      const i = y * W + x;
      const m = mask[i] * p.strength;
      if (m <= 0) continue;
      const q = i * 4;
      for (let c = 0; c < 3; c++) {
        const v = Math.round(o[q + c] / step) * step;
        o[q + c] = o[q + c] * (1 - m) + v * m;
      }
    }
  }
  return out;
}

function sparkle(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const W = src.width;
  const H = src.height;
  const out = cloneRGBA(src);
  const layer = new Float32Array(W * H);
  const rand = mulberry32(p.seed);
  const n = Math.max(1, Math.round(p.count));
  const d = src.data;
  let placed = 0;
  for (let tries = 0; tries < 4000 && placed < n; tries++) {
    const x = Math.floor(b.x0 + rand() * (b.x1 - b.x0));
    const y = Math.floor(b.y0 + rand() * (b.y1 - b.y0));
    const i = y * W + x;
    if (mask[i] < 0.3) continue;
    const lum = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
    if (lum < p.threshold) continue;
    placed++;
    const size = p.lineLength * (0.45 + 0.7 * rand());
    const wd = Math.max(1.2, p.lineWidth * (0.7 + 0.6 * rand()));
    const rot = rand() * 0.4 - 0.2;
    for (const a of [0, Math.PI / 2]) {
      const ang = a + rot;
      drawTaperLine(layer, W, H, x - Math.cos(ang) * size / 2, y - Math.sin(ang) * size / 2, x + Math.cos(ang) * size / 2, y + Math.sin(ang) * size / 2, wd, 'both');
    }
    const small = size * 0.45;
    for (const a of [Math.PI / 4, -Math.PI / 4]) {
      const ang = a + rot;
      drawTaperLine(layer, W, H, x - Math.cos(ang) * small / 2, y - Math.sin(ang) * small / 2, x + Math.cos(ang) * small / 2, y + Math.sin(ang) * small / 2, wd * 0.7, 'both');
    }
    const gr = size * 0.16;
    for (let yy = Math.max(0, Math.floor(y - gr)); yy <= Math.min(H - 1, Math.ceil(y + gr)); yy++) {
      for (let xx = Math.max(0, Math.floor(x - gr)); xx <= Math.min(W - 1, Math.ceil(x + gr)); xx++) {
        const dd = Math.hypot(xx - x, yy - y) / gr;
        if (dd < 1) layer[yy * W + xx] = Math.max(layer[yy * W + xx], (1 - dd) * (1 - dd));
      }
    }
  }
  const region = new Float32Array(W * H).fill(1);
  compositeLayer(out, layer, region, p.color, p.strength);
  return out;
}

/* ------------------------------------------------------------------ */
/* 떨림 표시(부들부들): 윤곽 바깥에 구불구불한 떨림선(≀≀) 묶음을 그리고,       */
/* 물체 자체도 살짝 진동시킨다                                          */
/* ------------------------------------------------------------------ */

function tremble(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const W = src.width;
  const H = src.height;
  // 1) 몸 떨림: 작게, 빠르게 떨리는 잔상
  const jitter = clamp(p.amount, 0, 1);
  const out =
    jitter > 0.01
      ? shakeVibrate(src, mask, b, { ...p, style: 'random', distance: 1 + jitter * 7, count: 3, rotation: jitter * 0.8, amount: 0.25, sharp: 0.45, soft: 0.4, falloff: 0.3, tint: 0, strength: 1 })
      : cloneRGBA(src);

  // 2) 윤곽 위의 점과 바깥 방향(법선) 찾기
  const m = (x: number, y: number) => (x < 0 || y < 0 || x >= W || y >= H ? 0 : mask[y * W + x]);
  const pts: [number, number, number, number][] = [];
  const st = 3;
  for (let y = Math.max(1, b.y0); y < Math.min(H - 1, b.y1); y += 2) {
    for (let x = Math.max(1, b.x0); x < Math.min(W - 1, b.x1); x += 2) {
      const v = m(x, y);
      if (v < 0.35 || v > 0.65) continue;
      const gx = m(x + st, y) - m(x - st, y);
      const gy = m(x, y + st) - m(x, y - st);
      const gl = Math.hypot(gx, gy);
      if (gl < 0.05) continue;
      pts.push([x, y, -gx / gl, -gy / gl]); // 바깥 방향
    }
  }
  const layer = new Float32Array(W * H);
  if (pts.length) {
    const rand = mulberry32(p.seed);
    const n = Math.max(1, Math.round(p.count));
    const L = Math.max(4, p.lineLength);
    const minGap = Math.max(L * 1.6, Math.sqrt(((b.x1 - b.x0) * (b.y1 - b.y0)) / (n * 3)));
    const chosen: [number, number, number, number][] = [];
    for (let tries = 0; tries < n * 60 && chosen.length < n; tries++) {
      const c = pts[Math.floor(rand() * pts.length)];
      // 떨림 표시는 주로 몸 양옆(왼쪽·오른쪽 윤곽)에 붙는다. 위·아래 윤곽은 가끔만
      if (Math.abs(c[2]) < 0.55 && rand() < 0.85 && tries < n * 40) continue;
      if (chosen.some((q) => Math.hypot(q[0] - c[0], q[1] - c[1]) < minGap)) continue;
      chosen.push(c);
    }
    const groups = Math.max(1, Math.round(p.lineCount));
    const wd = Math.max(0.8, p.lineWidth);
    const shape = p.trembleMark ?? 'wave';
    /** 표시 모양: s ∈ [-1, 1] (곡선을 따라), 바깥 방향으로 얼마나 나가는지(곡선 길이 대비) */
    const profile = (s: number) => {
      const a = Math.abs(s);
      if (shape === 'arc') return 0.22 * (1 - s * s); // ) (
      if (shape === 'wave') return 0.075 * Math.sin(Math.PI * 2.5 * s); // ≀ 윤곽을 따라 구불구불한 떨림선
      // } { 중괄호: 양 끝은 안쪽으로 굽고 가운데는 바깥으로 뾰족
      return 0.1 * Math.exp(-((a / 0.13) ** 2)) - 0.09 * a ** 2.5 + 0.02;
    };
    /** 굵기: 양 끝은 가늘게, 중괄호는 뾰족한 가운데도 조금 가늘게 */
    const thick = (s: number) => {
      const a = Math.abs(s);
      const ends = Math.sin(Math.PI * (1 - a) * 0.5) ** 0.8;
      return shape === 'brace' ? 0.2 + 0.8 * ends * (0.7 + 0.3 * Math.min(1, a * 3)) : 0.25 + 0.75 * ends;
    };
    for (const [x, y, nx0, ny0] of chosen) {
      // 손으로 그린 듯 조금씩 기울인다
      const tilt = (rand() - 0.5) * 0.45;
      const nx = nx0 * Math.cos(tilt) - ny0 * Math.sin(tilt);
      const ny = nx0 * Math.sin(tilt) + ny0 * Math.cos(tilt);
      const tx = -ny;
      const ty = nx;
      const len0 = L * (0.8 + 0.45 * rand());
      const side = rand() < 0.5 ? -1 : 1;
      const slide = (rand() - 0.5) * L * 0.4;
      for (let g = 0; g < groups; g++) {
        const len = len0 * (1 - g * 0.12);
        const off = p.spread + g * (shape === 'wave' ? wd * 2.6 + len * 0.1 : wd * 2 + len * 0.3);
        const cxp = x + nx * off + tx * (slide + side * g * L * 0.06);
        const cyp = y + ny * off + ty * (slide + side * g * L * 0.06);
        const seg = 18;
        let px = 0;
        let py = 0;
        let pw = 0;
        for (let k = 0; k <= seg; k++) {
          const sp = (k / seg) * 2 - 1; // -1..1
          const along = (sp * len) / 2;
          const out_ = profile(sp) * len;
          const qx = cxp + tx * along + nx * out_;
          const qy = cyp + ty * along + ny * out_;
          const w = Math.max(0.6, wd * thick(sp));
          if (k > 0) drawVarStroke(layer, W, H, px, py, qx, qy, pw, w, 1, 1);
          px = qx;
          py = qy;
          pw = w;
        }
      }
    }
  }
  const region = new Float32Array(W * H);
  for (let i = 0; i < region.length; i++) region[i] = p.avoidObject ? 1 - mask[i] : 1;
  compositeLayer(out, layer, region, p.color, clamp(p.strength, 0, 1));
  return out;
}

/* ------------------------------------------------------------------ */
/* 휘두르기 궤적: 팔·무기를 휘두를 때의 초승달 모양 곡선                 */
/* ------------------------------------------------------------------ */

function drawVarStroke(layer: Float32Array, W: number, H: number, x0: number, y0: number, x1: number, y1: number, w0: number, w1: number, a0: number, a1: number) {
  const vx = x1 - x0;
  const vy = y1 - y0;
  const len2 = vx * vx + vy * vy;
  const wm = Math.max(w0, w1);
  const minx = Math.max(0, Math.floor(Math.min(x0, x1) - wm - 1));
  const maxx = Math.min(W - 1, Math.ceil(Math.max(x0, x1) + wm + 1));
  const miny = Math.max(0, Math.floor(Math.min(y0, y1) - wm - 1));
  const maxy = Math.min(H - 1, Math.ceil(Math.max(y0, y1) + wm + 1));
  for (let y = miny; y <= maxy; y++) {
    for (let x = minx; x <= maxx; x++) {
      const px = x + 0.5 - x0;
      const py = y + 0.5 - y0;
      const t = len2 < 1e-6 ? 0 : clamp((px * vx + py * vy) / len2, 0, 1);
      const dist = Math.hypot(px - t * vx, py - t * vy);
      const wd = w0 + (w1 - w0) * t;
      const cov = clamp(wd / 2 - dist + 0.5, 0, 1) * (a0 + (a1 - a0) * t);
      const idx = y * W + x;
      if (cov > layer[idx]) layer[idx] = cov;
    }
  }
}

function swoosh(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const W = src.width;
  const H = src.height;
  const out = cloneRGBA(src);
  let layer: Float32Array = new Float32Array(W * H);
  const rand = mulberry32(p.seed);
  const [ox, oy] = p.useCenter ? [p.centerX, p.centerY] : [b.cx, b.cy];
  const d = p.angle * RAD;
  const R = Math.max(20, p.distance);
  // 물체는 회전 중심(pivot)에서 R 떨어진 원을 따라 angle 방향으로 움직인다.
  // 궤적선은 물체가 지나간 자리의 "바깥 가장자리"를 따라 초승달 모양으로 이어진다.
  const halfW = (b.x1 - b.x0) / 2;
  const halfH = (b.y1 - b.y0) / 2;
  const sideExt = Math.abs(Math.sin(d)) * halfW + Math.abs(Math.cos(d)) * halfH; // 진행 방향과 수직인 반폭
  const pvx = ox + Math.cos(d + Math.PI / 2) * R;
  const pvy = oy + Math.sin(d + Math.PI / 2) * R;
  const head = d - Math.PI / 2;
  const n = Math.max(1, Math.round(p.count));
  const sweep = Math.min(215, Math.max(10, p.rotation)) * RAD;
  const gap = Math.max(2, p.lineWidth * 1.5);
  const SEG = 64;
  for (let k = 0; k < n; k++) {
    const r = R + sideExt * 0.92 + 6 + k * gap;
    const sw = sweep * (R / r) * (n === 1 ? 1 : 0.5 + 0.5 * rand());
    const ph = head + 0.06 * sweep * (R / r);
    const wMax = p.lineWidth * (n === 1 ? 1 : 0.6 + 0.5 * rand());
    let px = 0;
    let py = 0;
    let pw = 0;
    let pa = 0;
    for (let i = 0; i <= SEG; i++) {
      const t = i / SEG;
      const phi = ph - sw * (1 - t);
      const x = pvx + Math.cos(phi) * r;
      const y = pvy + Math.sin(phi) * r;
      // 가운데가 가장 굵고 양끝이 뾰족한 초승달 단면
      const w = wMax * Math.pow(Math.sin(Math.PI * Math.pow(t, 0.8)), 1.1);
      const a = 0.1 + 0.9 * Math.pow(Math.sin(Math.min(1, t * 1.05) * Math.PI * 0.5), 0.7);
      if (i) drawVarStroke(layer, W, H, px, py, x, y, pw, w, pa, a);
      px = x;
      py = y;
      pw = w;
      pa = a;
    }
  }
  if (p.soft > 0.4) {
    const rr = radiusToBox(p.soft);
    layer = blurChannel(layer, W, H, rr, rr, 2);
  }
  const region = new Float32Array(W * H);
  for (let i = 0; i < region.length; i++) region[i] = p.avoidObject ? 1 - clamp(mask[i] * 1.5, 0, 1) : 1;
  compositeLayer(out, layer, region, p.color, p.strength);
  return out;
}

/* ------------------------------------------------------------------ */
/* 소재: 가져온 PNG/JPG(톤·효과선·질감·스탬프)를 선택 영역에 붙인다      */
/* ------------------------------------------------------------------ */

function blendCh(b: number, s: number, mode: BlendMode): number {
  switch (mode) {
    case 'multiply':
      return (b * s) / 255;
    case 'screen':
      return 255 - ((255 - b) * (255 - s)) / 255;
    case 'overlay':
      return b < 128 ? (2 * b * s) / 255 : 255 - (2 * (255 - b) * (255 - s)) / 255;
    case 'soft-light': {
      const bb = b / 255;
      const ss = s / 255;
      const g = bb <= 0.25 ? ((16 * bb - 12) * bb + 4) * bb : Math.sqrt(bb);
      return (ss <= 0.5 ? bb - (1 - 2 * ss) * bb * (1 - bb) : bb + (2 * ss - 1) * (g - bb)) * 255;
    }
    case 'add':
      return Math.min(255, b + s);
    default:
      return s;
  }
}

const mipCache = new Map<string, RGBA>();

/** 작게 줄여 붙일 때 번쩍임(앨리어싱)을 막도록 정수 배율로 미리 평균낸 복사본 */
function mipFor(id: string, m: RGBA, factor: number): RGBA {
  if (factor <= 1) return m;
  const key = `${id}:${m.width}x${m.height}:${factor}`;
  const hit = mipCache.get(key);
  if (hit) return hit;
  const w = Math.max(1, Math.floor(m.width / factor));
  const h = Math.max(1, Math.floor(m.height / factor));
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0;
      let g = 0;
      let bl = 0;
      let a = 0;
      for (let j = 0; j < factor; j++) {
        for (let i = 0; i < factor; i++) {
          const q = ((y * factor + j) * m.width + (x * factor + i)) * 4;
          const al = m.data[q + 3];
          r += m.data[q] * al;
          g += m.data[q + 1] * al;
          bl += m.data[q + 2] * al;
          a += al;
        }
      }
      const o = (y * w + x) * 4;
      if (a > 0) {
        d[o] = r / a;
        d[o + 1] = g / a;
        d[o + 2] = bl / a;
      }
      d[o + 3] = a / (factor * factor);
    }
  }
  if (mipCache.size > 24) mipCache.clear();
  const res = { data: d, width: w, height: h };
  mipCache.set(key, res);
  return res;
}

const msamp = new Float32Array(4);

/** 소재 쌍선형 샘플 → msamp[r,g,b,a(0..1)] (알파 가중 평균) */
function sampleMaterial(m: RGBA, u: number, v: number, wrap: boolean) {
  const W = m.width;
  const H = m.height;
  const fx = u - 0.5;
  const fy = v - 0.5;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  let r = 0;
  let g = 0;
  let b = 0;
  let a = 0;
  for (let j = 0; j < 2; j++) {
    let yy = y0 + j;
    const wy = j ? ty : 1 - ty;
    if (wrap) yy = ((yy % H) + H) % H;
    else if (yy < 0 || yy >= H) continue;
    for (let i = 0; i < 2; i++) {
      let xx = x0 + i;
      const wgt = (i ? tx : 1 - tx) * wy;
      if (wrap) xx = ((xx % W) + W) % W;
      else if (xx < 0 || xx >= W) continue;
      const q = (yy * W + xx) * 4;
      const al = (m.data[q + 3] / 255) * wgt;
      r += m.data[q] * al;
      g += m.data[q + 1] * al;
      b += m.data[q + 2] * al;
      a += al;
    }
  }
  if (a > 0) {
    msamp[0] = r / a;
    msamp[1] = g / a;
    msamp[2] = b / a;
  } else {
    msamp[0] = msamp[1] = msamp[2] = 0;
  }
  msamp[3] = a;
}

function material(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const mat0 = getMaterial(p.materialId);
  if (!mat0) return src;
  const W = src.width;
  const H = src.height;
  const out = cloneRGBA(src);
  const o = out.data;
  let s = Math.max(0.02, p.matScale / 100);
  if (p.matFit === 'cover') s *= Math.max(W / mat0.width, H / mat0.height);
  const factor = s < 0.5 ? Math.min(16, Math.floor(1 / s)) : 1;
  const mat = mipFor(p.materialId, mat0, factor);
  const sEff = s * factor; // mip 한 칸이 factor 픽셀에 해당
  const [ox, oy] = p.useCenter ? [p.centerX, p.centerY] : p.matFit === 'cover' ? [W / 2, H / 2] : [b.cx, b.cy];
  const rad = (p.rotation * Math.PI) / 180;
  const cr = Math.cos(rad);
  const sr = Math.sin(rad);
  const wrap = p.matFit === 'tile';
  const [tr, tg, tb] = hexToRgb(p.color === '#ffffff' && p.matMode === 'ink' ? '#000000' : p.color);
  for (let y = b.y0; y < b.y1; y++) {
    for (let x = b.x0; x < b.x1; x++) {
      const i = y * W + x;
      const mk = mask[i] * p.strength;
      if (mk <= 0) continue;
      const dx = x + 0.5 - ox;
      const dy = y + 0.5 - oy;
      const rx = dx * cr + dy * sr;
      const ry = -dx * sr + dy * cr;
      let u = rx / sEff + mat.width / 2;
      const v = ry / sEff + mat.height / 2;
      if (p.matFlip) u = mat.width - u;
      if (!wrap && (u < -0.5 || v < -0.5 || u > mat.width + 0.5 || v > mat.height + 0.5)) continue;
      sampleMaterial(mat, u, v, wrap);
      let a = msamp[3];
      if (a <= 0.003) continue;
      let sr_ = msamp[0];
      let sg = msamp[1];
      let sb = msamp[2];
      if (p.matMode !== 'color') {
        const lum = (0.299 * sr_ + 0.587 * sg + 0.114 * sb) / 255;
        a *= p.matMode === 'ink' ? 1 - lum : lum;
        sr_ = tr;
        sg = tg;
        sb = tb;
      }
      const k = clamp(a * mk, 0, 1);
      if (k <= 0) continue;
      const q = i * 4;
      o[q] += (blendCh(o[q], sr_, p.matBlend) - o[q]) * k;
      o[q + 1] += (blendCh(o[q + 1], sg, p.matBlend) - o[q + 1]) * k;
      o[q + 2] += (blendCh(o[q + 2], sb, p.matBlend) - o[q + 2]) * k;
    }
  }
  return out;
}

/* ================================================================== */
/* 로맨스·성인 웹툰용 효과                                              */
/* ================================================================== */

/** 윤곽(마스크 경계) 위 점들과 바깥 방향 */
function edgePoints(mask: Float32Array, b: Bounds, W: number, H: number): [number, number, number, number][] {
  const m = (x: number, y: number) => (x < 0 || y < 0 || x >= W || y >= H ? 0 : mask[y * W + x]);
  const pts: [number, number, number, number][] = [];
  const st = 3;
  for (let y = Math.max(1, b.y0); y < Math.min(H - 1, b.y1); y += 2) {
    for (let x = Math.max(1, b.x0); x < Math.min(W - 1, b.x1); x += 2) {
      const v = m(x, y);
      if (v < 0.35 || v > 0.65) continue;
      const gx = m(x + st, y) - m(x - st, y);
      const gy = m(x, y + st) - m(x, y - st);
      const gl = Math.hypot(gx, gy);
      if (gl < 0.05) continue;
      pts.push([x, y, -gx / gl, -gy / gl]);
    }
  }
  return pts;
}

/** 마스크 안쪽(값 ≥ min)의 무작위 점 n개, 서로 minGap 이상 떨어지게 */
function scatterInside(mask: Float32Array, b: Bounds, W: number, n: number, rand: () => number, minGap: number, min = 0.5): [number, number][] {
  const pts: [number, number][] = [];
  const bw = b.x1 - b.x0;
  const bh = b.y1 - b.y0;
  if (bw <= 0 || bh <= 0) return pts;
  for (let tries = 0; tries < n * 80 && pts.length < n; tries++) {
    const x = b.x0 + rand() * bw;
    const y = b.y0 + rand() * bh;
    if (mask[Math.floor(y) * W + Math.floor(x)] < min) continue;
    const gap = tries > n * 40 ? minGap * 0.5 : minGap;
    if (pts.some(([px, py]) => Math.hypot(px - x, py - y) < gap)) continue;
    pts.push([x, y]);
  }
  return pts;
}

/** 모양 함수 inside(u,v)를 (cx,cy) 중심·각도·크기로 찍어 커버리지(0..1)를 layer 에 max 로 기록 (2×2 슈퍼샘플) */
function stampShape(layer: Float32Array, W: number, H: number, cx: number, cy: number, size: number, ang: number, ext: number, inside: (u: number, v: number) => boolean) {
  const c = Math.cos(ang);
  const s = Math.sin(ang);
  const r = size * ext;
  const x0 = Math.max(0, Math.floor(cx - r));
  const x1 = Math.min(W - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r));
  const y1 = Math.min(H - 1, Math.ceil(cy + r));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      let cov = 0;
      for (let sy = 0; sy < 2; sy++) {
        for (let sx = 0; sx < 2; sx++) {
          const dx = x + 0.25 + sx * 0.5 - cx;
          const dy = y + 0.25 + sy * 0.5 - cy;
          const u = (dx * c + dy * s) / size;
          const v = (-dx * s + dy * c) / size;
          if (inside(u, v)) cov += 0.25;
        }
      }
      const i = y * W + x;
      if (cov > layer[i]) layer[i] = cov;
    }
  }
}

/** 하트: u 오른쪽, v 아래. 크기 1 ≈ 폭 2.3 */
const heartIn = (u: number, v: number) => {
  const x = u * 1.15;
  const y = -v * 1.15 + 0.25;
  const a = x * x + y * y - 1;
  return a * a * a - x * x * y * y * y <= 0;
};

/** 물방울: 둥근 몸통(반지름 1, 원점) + 위(-v)로 뾰족한 꼭지 */
const DROP_T = 2.1;
const DROP_SIN = 1 / DROP_T;
const DROP_TAN = DROP_SIN / Math.sqrt(1 - DROP_SIN * DROP_SIN);
const dropIn = (u: number, v: number) => {
  if (u * u + v * v <= 1) return true;
  // 꼭지(-v 방향, 거리 DROP_T)에서 원에 접하는 두 직선 사이
  if (v > -DROP_SIN || v < -DROP_T) return false;
  return Math.abs(u) <= (DROP_T + v) * DROP_TAN;
};

/* ---------- 검열(모자이크·흐림·띠·빛) ---------- */
function censorFx(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const H = src.height;
  const o = out.data;
  const d = src.data;
  const S = clamp(p.strength, 0, 1);
  // 검열은 새어 나가면 안 되므로 경계를 단단하게: 마스크 값이 조금만 있어도 거의 다 덮는다
  const cover = (m: number) => clamp(m * 2.2, 0, 1) * S;
  if (p.censor === 'mosaic') {
    const sz = Math.max(2, Math.round(p.dot));
    const gx0 = Math.floor(b.x0 / sz) * sz;
    const gy0 = Math.floor(b.y0 / sz) * sz;
    for (let by = gy0; by < b.y1; by += sz) {
      for (let bx = gx0; bx < b.x1; bx += sz) {
        let r = 0;
        let g = 0;
        let bl = 0;
        let n = 0;
        let any = false;
        const ye = Math.min(H, by + sz);
        const xe = Math.min(W, bx + sz);
        for (let y = by; y < ye; y++) {
          for (let x = bx; x < xe; x++) {
            const i = y * W + x;
            if (mask[i] > 0) any = true;
            r += d[i * 4];
            g += d[i * 4 + 1];
            bl += d[i * 4 + 2];
            n++;
          }
        }
        if (!any || !n) continue;
        r /= n;
        g /= n;
        bl /= n;
        // 블록 단위로 덮는다(블록 안에 영역이 걸치면 블록 전체를 같은 정도로)
        let mmax = 0;
        for (let y = by; y < ye; y++) for (let x = bx; x < xe; x++) mmax = Math.max(mmax, mask[y * W + x]);
        const a = cover(mmax);
        for (let y = by; y < ye; y++) {
          for (let x = bx; x < xe; x++) {
            const q = (y * W + x) * 4;
            o[q] += (r - o[q]) * a;
            o[q + 1] += (g - o[q + 1]) * a;
            o[q + 2] += (bl - o[q + 2]) * a;
          }
        }
      }
    }
    return out;
  }
  if (p.censor === 'blur') {
    const pad = Math.ceil(p.blur * 2) + 2;
    const x0 = Math.max(0, b.x0 - pad);
    const y0 = Math.max(0, b.y0 - pad);
    const w = Math.min(W, b.x1 + pad) - x0;
    const h = Math.min(H, b.y1 + pad) - y0;
    if (w <= 0 || h <= 0) return out;
    const r = radiusToBox(Math.max(4, p.blur));
    for (let c = 0; c < 3; c++) {
      const ch = new Float32Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) ch[y * w + x] = d[((y0 + y) * W + x0 + x) * 4 + c];
      const bl = blurChannel(blurChannel(ch, w, h, r, r, 3), w, h, r, r, 2);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y0 + y) * W + x0 + x;
          const a = cover(mask[i]);
          if (a <= 0) continue;
          o[i * 4 + c] += (bl[y * w + x] - o[i * 4 + c]) * a;
        }
      }
    }
    return out;
  }
  const [cr, cg, cb] = hexToRgb(p.color);
  if (p.censor === 'bar') {
    for (let y = b.y0; y < b.y1; y++) {
      for (let x = b.x0; x < b.x1; x++) {
        const i = y * W + x;
        const a = cover(mask[i]);
        if (a <= 0) continue;
        o[i * 4] += (cr - o[i * 4]) * a;
        o[i * 4 + 1] += (cg - o[i * 4 + 1]) * a;
        o[i * 4 + 2] += (cb - o[i * 4 + 2]) * a;
      }
    }
    return out;
  }
  // light: 영역은 빛으로 완전히 덮고, 바깥으로 은은하게 번진다
  const pad = Math.ceil(p.blur * 2.5) + 2;
  const x0 = Math.max(0, b.x0 - pad);
  const y0 = Math.max(0, b.y0 - pad);
  const w = Math.min(W, b.x1 + pad) - x0;
  const h = Math.min(H, b.y1 + pad) - y0;
  if (w <= 0 || h <= 0) return out;
  const mm = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) mm[y * w + x] = mask[(y0 + y) * W + x0 + x];
  const rr = radiusToBox(Math.max(2, p.blur));
  const halo = blurChannel(mm, w, h, rr, rr, 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const li = y * w + x;
      const i = (y0 + y) * W + x0 + x;
      const a = clamp(Math.max(cover(mm[li]), halo[li] * 1.3 * S), 0, 1);
      if (a <= 0) continue;
      for (let c = 0; c < 3; c++) {
        const base = o[i * 4 + c];
        const col = c === 0 ? cr : c === 1 ? cg : cb;
        const scr = 255 - ((255 - base) * (255 - col)) / 255;
        // 안쪽은 빛 색 그대로, 가장자리는 스크린으로 부드럽게
        const tgt = scr + (col - scr) * clamp(cover(mm[li]), 0, 1);
        o[i * 4 + c] = base + (tgt - base) * a;
      }
    }
  }
  return out;
}

/* ---------- 홍조 ---------- */
function blushFx(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const H = src.height;
  const o = out.data;
  const [cr, cg, cb] = hexToRgb(p.color);
  const S = clamp(p.strength, 0, 1);
  const cx = (b.x0 + b.x1) / 2;
  const cy = (b.y0 + b.y1) / 2;
  const rx = Math.max(1, (b.x1 - b.x0) / 2);
  const ry = Math.max(1, (b.y1 - b.y0) / 2);
  const soft = clamp(p.amount, 0.05, 1);
  for (let y = b.y0; y < b.y1; y++) {
    for (let x = b.x0; x < b.x1; x++) {
      const i = y * W + x;
      const m = mask[i];
      if (m <= 0) continue;
      const r = Math.hypot((x + 0.5 - cx) / rx, (y + 0.5 - cy) / ry);
      const f = 1 - smooth(1 - soft, 1, r);
      const a = m * f * S * 0.8;
      if (a <= 0) continue;
      const q = i * 4;
      for (let c = 0; c < 3; c++) {
        const base = o[q + c];
        const col = c === 0 ? cr : c === 1 ? cg : cb;
        // 곱하기와 일반 섞기를 반반 → 피부색 위에서 자연스럽게 붉어짐
        const tgt = (base * col) / 255 * 0.55 + col * 0.45;
        o[q + c] = base + (tgt - base) * a;
      }
    }
  }
  // 사선 빗금 ///
  const n = Math.max(0, Math.round(p.lineCount));
  if (n > 0) {
    const layer = new Float32Array(W * H);
    const rand = mulberry32(p.seed);
    const ang = p.angle * RAD;
    const dx = Math.cos(ang);
    const dy = Math.sin(ang);
    const span = Math.min(rx, ry * 1.6) * 1.3;
    for (let k = 0; k < n; k++) {
      const t = n === 1 ? 0 : k / (n - 1) - 0.5;
      const ox = cx + span * t + (rand() - 0.5) * 2;
      const oy = cy + (rand() - 0.5) * ry * 0.15;
      const len = Math.max(4, p.lineLength) * (0.8 + 0.4 * rand()) * (1 - Math.abs(t) * 0.5);
      drawTaperLine(layer, W, H, ox - (dx * len) / 2, oy - (dy * len) / 2, ox + (dx * len) / 2, oy + (dy * len) / 2, Math.max(0.8, p.lineWidth), 'both');
    }
    const region = new Float32Array(W * H).fill(1);
    compositeLayer(out, layer, region, p.tintColor, S);
  }
  return out;
}

/* ---------- 땀·물방울·눈물 ---------- */
function drawWetDrop(o: Uint8ClampedArray, W: number, H: number, x: number, y: number, s: number, ang: number, S: number) {
  // 몸통 커버리지와 하이라이트를 각각 찍고 합성
  const body = new Map<number, number>();
  const r = s * 2.4;
  const x0 = Math.max(0, Math.floor(x - r));
  const x1 = Math.min(W - 1, Math.ceil(x + r));
  const y0 = Math.max(0, Math.floor(y - r));
  const y1 = Math.min(H - 1, Math.ceil(y + r));
  // ang = 꼭지 방향 → 로컬 좌표는 +90° 돌린 축
  const c = Math.cos(ang + Math.PI / 2);
  const sn = Math.sin(ang + Math.PI / 2);
  for (let yy = y0; yy <= y1; yy++) {
    for (let xx = x0; xx <= x1; xx++) {
      let cov = 0;
      for (let sy = 0; sy < 2; sy++)
        for (let sx = 0; sx < 2; sx++) {
          const dx = xx + 0.25 + sx * 0.5 - x;
          const dy = yy + 0.25 + sy * 0.5 - y;
          if (dropIn((dx * c + dy * sn) / s, (-dx * sn + dy * c) / s)) cov += 0.25;
        }
      if (cov > 0) body.set(yy * W + xx, cov);
    }
  }
  body.forEach((cov, i) => {
    const xx = i % W;
    const yy = (i / W) | 0;
    const dx = xx + 0.5 - x;
    const dy = yy + 0.5 - y;
    // 로컬 좌표(꼭지 방향 기준)
    const u = (dx * c + dy * sn) / s;
    const v = (-dx * sn + dy * c) / s;
    const q = i * 4;
    // 아래쪽 가장자리는 어둡게(그림자), 안쪽은 살짝 밝게
    const rim = clamp(Math.hypot(u, v) - 0.55, 0, 1) * clamp(v + 0.3, 0, 1);
    const hl = Math.max(0, 1 - Math.hypot((u + 0.35) / 0.28, (v + 0.3) / 0.38)) ** 0.8;
    for (let k = 0; k < 3; k++) {
      let val = o[q + k];
      val = val + (255 - val) * 0.18; // 물 안쪽 밝음
      val = val * (1 - rim * 0.55);
      val = val + (255 - val) * clamp(hl * 1.6, 0, 1);
      o[q + k] = o[q + k] + (val - o[q + k]) * cov * S;
    }
  });
}

function dropsFx(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const H = src.height;
  const o = out.data;
  const rand = mulberry32(p.seed);
  const n = Math.max(1, Math.round(p.count));
  const size = Math.max(2, p.dot);
  const S = clamp(p.strength, 0, 1);
  const tip = p.angle * RAD; // 꼭지 방향
  if (p.dropStyle === 'symbol') {
    // 만화 땀 기호: 윤곽 바깥에 큼직하게, 흰 바탕 + 외곽선 + 반짝
    const edges = edgePoints(mask, b, W, H);
    const pts: [number, number][] = [];
    const minGap = size * 3;
    for (let tries = 0; tries < n * 80 && pts.length < n && edges.length; tries++) {
      const [x, y, nx, ny] = edges[Math.floor(rand() * edges.length)];
      if (ny > 0.5) continue; // 아래쪽 윤곽(턱 밑·몸 아래)은 피한다
      const px = x + nx * (p.spread + size);
      const py = y + ny * (p.spread + size);
      if (pts.some(([a, c]) => Math.hypot(a - px, c - py) < minGap)) continue;
      pts.push([px, py]);
    }
    const fill = new Float32Array(W * H);
    const line = new Float32Array(W * H);
    const shine = new Float32Array(W * H);
    for (const [x, y] of pts) {
      const s = size * (0.7 + 0.5 * rand());
      const a = tip + (rand() - 0.5) * 0.5;
      const ow = Math.max(1.2, p.lineWidth) / s;
      stampShape(line, W, H, x, y, s * (1 + ow), a + Math.PI / 2, 2.4, dropIn);
      stampShape(fill, W, H, x, y, s, a + Math.PI / 2, 2.4, dropIn);
      stampShape(shine, W, H, x - s * 0.3, y - s * 0.1, s * 0.22, a, 2, (u, v) => u * u + (v * 0.55) ** 2 <= 1);
    }
    const region = new Float32Array(W * H).fill(1);
    compositeLayer(out, line, region, p.tintColor, S);
    compositeLayer(out, fill, region, p.color, S);
    compositeLayer(out, shine, region, '#ffffff', S);
    return out;
  }
  if (p.dropStyle === 'tear') {
    // 눈물: 영역 위쪽에서 시작해 아래(방향)로 흐르는 물방울 줄
    const pts = scatterInside(mask, b, W, n, rand, size * 3, 0.5);
    const flow = (p.angle + 180) * RAD; // 꼭지 반대 방향으로 흐른다
    const fx = Math.cos(flow);
    const fy = Math.sin(flow);
    for (const [x, y] of pts) {
      const len = Math.max(size * 2, p.lineLength) * (0.6 + 0.5 * rand());
      const steps = Math.max(3, Math.round(len / (size * 0.9)));
      for (let k = 0; k < steps; k++) {
        const t = k / (steps - 1);
        const wob = Math.sin(t * 5 + rand()) * size * 0.25;
        const px = x + fx * len * t - fy * wob;
        const py = y + fy * len * t + fx * wob;
        const s = size * (0.35 + 0.3 * t) * (k === steps - 1 ? 1.6 : 1);
        drawWetDrop(o, W, H, px, py, s, tip, S);
      }
    }
    return out;
  }
  // wet: 피부 위 물방울(땀방울) — 영역 안에 흩뿌린다
  const pts = scatterInside(mask, b, W, n, rand, size * 1.6, 0.6);
  for (const [x, y] of pts) {
    const s = size * (0.35 + 0.75 * rand() ** 1.6);
    drawWetDrop(o, W, H, x, y, s, tip + (rand() - 0.5) * 0.4, S);
  }
  return out;
}

/* ---------- 김·입김·열기 ---------- */
function steamFx(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const H = src.height;
  let layer: Float32Array = new Float32Array(W * H);
  const rand = mulberry32(p.seed);
  const n = Math.max(1, Math.round(p.count));
  const dir = p.angle * RAD;
  const dx = Math.cos(dir);
  const dy = Math.sin(dir);
  const nx = -dy;
  const ny = dx;
  const pts = scatterInside(mask, b, W, n, rand, Math.max(6, p.lineWidth * 1.5), 0.4);
  for (const [x, y] of pts) {
    const len = Math.max(10, p.lineLength) * (0.6 + 0.6 * rand());
    const amp = len * (0.08 + 0.1 * rand());
    const freq = 1.2 + rand() * 1.3;
    const ph = rand() * Math.PI * 2;
    const seg = 28;
    let px = x;
    let py = y;
    let pw = 0;
    let pa = 0;
    for (let k = 1; k <= seg; k++) {
      const t = k / seg;
      const lat = Math.sin(t * freq * Math.PI * 2 + ph) * amp * t;
      const qx = x + dx * len * t + nx * lat;
      const qy = y + dy * len * t + ny * lat;
      const w = Math.max(1, p.lineWidth) * (0.35 + t * 1.4);
      const a = Math.sin(Math.PI * Math.min(1, t * 1.15)) * 0.9;
      drawVarStroke(layer, W, H, px, py, qx, qy, pw || w * 0.6, w, pa, a);
      px = qx;
      py = qy;
      pw = w;
      pa = a;
    }
  }
  const r = radiusToBox(Math.max(1, p.soft));
  layer = blurChannel(layer, W, H, r, r, 3);
  for (let i = 0; i < layer.length; i++) layer[i] = Math.min(1, layer[i] * 1.5);
  const region = new Float32Array(W * H).fill(1);
  compositeLayer(out, layer, region, p.color, clamp(p.strength, 0, 1));
  return out;
}

/* ---------- 하트 ---------- */
function heartsFx(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const H = src.height;
  const rand = mulberry32(p.seed);
  const n = Math.max(1, Math.round(p.count));
  const size = Math.max(3, p.dot);
  const pts = scatterInside(mask, b, W, n, rand, size * 1.8, 0.3);
  const fill = new Float32Array(W * H);
  const line = new Float32Array(W * H);
  const shine = new Float32Array(W * H);
  for (const [x, y] of pts) {
    const s = size * (0.45 + 0.75 * rand());
    const a = (rand() - 0.5) * 0.7;
    const ow = Math.max(0, p.lineWidth) / s;
    if (ow > 0) stampShape(line, W, H, x, y, s * (1 + ow), a, 1.6, heartIn);
    stampShape(fill, W, H, x, y, s, a, 1.6, heartIn);
    stampShape(shine, W, H, x - Math.cos(a) * s * 0.45 + Math.sin(a) * s * 0.35, y - Math.sin(a) * s * 0.45 - Math.cos(a) * s * 0.35, s * 0.16, a - 0.6, 2, (u, v) => u * u + (v * 0.6) ** 2 <= 1);
  }
  const region = new Float32Array(W * H).fill(1);
  const S = clamp(p.strength, 0, 1);
  if (p.lineWidth > 0) compositeLayer(out, line, region, p.tintColor, S);
  compositeLayer(out, fill, region, p.color, S);
  compositeLayer(out, shine, region, '#ffffff', S * 0.85);
  return out;
}

/* ---------- 보케(빛망울) ---------- */
function bokehFx(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const H = src.height;
  const o = out.data;
  const rand = mulberry32(p.seed);
  const n = Math.max(1, Math.round(p.count));
  const size = Math.max(3, p.dot);
  const c1 = hexToRgb(p.color);
  const c2 = hexToRgb(p.tintColor);
  const S = clamp(p.strength, 0, 1);
  const soft = clamp(p.soft, 0, 20) + 1;
  for (let k = 0; k < n; k++) {
    const x = b.x0 + rand() * (b.x1 - b.x0);
    const y = b.y0 + rand() * (b.y1 - b.y0);
    if (mask[Math.floor(y) * W + Math.floor(x)] < 0.2) continue;
    const R = size * (0.4 + 0.9 * rand());
    const mix = rand();
    const col = [c1[0] + (c2[0] - c1[0]) * mix, c1[1] + (c2[1] - c1[1]) * mix, c1[2] + (c2[2] - c1[2]) * mix];
    const inten = (0.35 + 0.5 * rand()) * S;
    const x0 = Math.max(0, Math.floor(x - R - soft));
    const x1 = Math.min(W - 1, Math.ceil(x + R + soft));
    const y0 = Math.max(0, Math.floor(y - R - soft));
    const y1 = Math.min(H - 1, Math.ceil(y + R + soft));
    for (let yy = y0; yy <= y1; yy++) {
      for (let xx = x0; xx <= x1; xx++) {
        const i = yy * W + xx;
        const m = mask[i];
        if (m <= 0) continue;
        const d = Math.hypot(xx + 0.5 - x, yy + 0.5 - y);
        const edge = 1 - smooth(R - soft, R + soft * 0.5, d);
        if (edge <= 0) continue;
        const ring = 0.55 + 0.45 * (d / R) ** 4; // 가장자리가 조금 더 밝은 렌즈 망울
        const a = edge * ring * inten * m;
        const q = i * 4;
        for (let c = 0; c < 3; c++) {
          const base = o[q + c];
          const scr = 255 - ((255 - base) * (255 - col[c])) / 255;
          o[q + c] = base + (scr - base) * a;
        }
      }
    }
  }
  return out;
}

/* ---------- 비네팅 ---------- */
function vignetteFx(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const o = out.data;
  const [cr, cg, cb] = hexToRgb(p.color);
  const cx = (b.x0 + b.x1) / 2;
  const cy = (b.y0 + b.y1) / 2;
  const rx = Math.max(1, (b.x1 - b.x0) / 2);
  const ry = Math.max(1, (b.y1 - b.y0) / 2);
  const amt = clamp(p.amount, 0.02, 1);
  const S = clamp(p.strength, 0, 1);
  const light = 0.299 * cr + 0.587 * cg + 0.114 * cb > 150;
  for (let y = b.y0; y < b.y1; y++) {
    for (let x = b.x0; x < b.x1; x++) {
      const i = y * W + x;
      const m = mask[i];
      if (m <= 0) continue;
      const ux = Math.abs((x + 0.5 - cx) / rx);
      const uy = Math.abs((y + 0.5 - cy) / ry);
      const d = Math.pow(ux ** 3 + uy ** 3, 1 / 3);
      const a = smooth(1 - amt, 1.08, d) * m * S;
      if (a <= 0) continue;
      const q = i * 4;
      for (let c = 0; c < 3; c++) {
        const base = o[q + c];
        const col = c === 0 ? cr : c === 1 ? cg : cb;
        // 어두운 색은 곱하기, 밝은 색(분홍·흰 안개)은 스크린
        const tgt = light ? 255 - ((255 - base) * (255 - col)) / 255 : (base * col) / 255;
        o[q + c] = base + (tgt - base) * a;
      }
    }
  }
  return out;
}

/* ---------- 윤기·젖은 광택 ---------- */
function glossFx(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const H = src.height;
  const pad = Math.ceil(p.blur * 2) + 4;
  const x0 = Math.max(0, b.x0 - pad);
  const y0 = Math.max(0, b.y0 - pad);
  const w = Math.min(W, b.x1 + pad) - x0;
  const h = Math.min(H, b.y1 + pad) - y0;
  if (w <= 0 || h <= 0) return out;
  const d = src.data;
  const L = new Float32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const q = ((y0 + y) * W + x0 + x) * 4;
      L[y * w + x] = 0.299 * d[q] + 0.587 * d[q + 1] + 0.114 * d[q + 2];
    }
  const r = radiusToBox(Math.max(2, p.blur));
  const amt = clamp(p.amount, 0, 1);
  const thr = clamp(p.threshold, 0, 254);
  // 선(어두운 픽셀)은 주변 밝기 계산에서 빼야 선 옆에 흰 테가 생기지 않는다
  const wt = new Float32Array(w * h);
  const lw = new Float32Array(w * h);
  for (let i = 0; i < wt.length; i++) {
    wt[i] = smooth(thr * 0.45, thr * 0.8, L[i]);
    lw[i] = L[i] * wt[i];
  }
  const sw = blurChannel(wt, w, h, r, r, 3);
  const sl = blurChannel(lw, w, h, r, r, 3);
  const near = blurChannel(wt, w, h, 2, 2, 2); // 선에서 조금 떨어진 곳만
  let hi: Float32Array = new Float32Array(w * h);
  for (let i = 0; i < hi.length; i++) {
    const lb = sw[i] > 0.02 ? sl[i] / sw[i] : L[i];
    const local = (L[i] - lb) / (6 + (1 - amt) * 24); // 주변보다 밝게 튀어나온 곳
    const bright = clamp((L[i] - thr) / (255 - thr), 0, 1); // 원래 밝은 곳
    const clean = smooth(0.85, 1, near[i]);
    hi[i] = (clamp(local, 0, 1) * (0.35 + 0.65 * bright) + bright * bright * amt * 0.3) * clean;
  }
  hi = blurChannel(hi, w, h, 1, 1, 1);
  const o = out.data;
  const S = clamp(p.strength, 0, 1);
  const con = 1 + 0.22 * amt;
  const [cr, cg, cb] = hexToRgb(p.color);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y0 + y) * W + x0 + x;
      const m = mask[i];
      if (m <= 0) continue;
      const k = m * S;
      const sp = clamp(hi[y * w + x] ** 1.4 * 1.8, 0, 1) * k;
      const q = i * 4;
      for (let c = 0; c < 3; c++) {
        const base = o[q + c];
        // 젖은 피부: 대비를 조금 올리고(촉촉) 하이라이트를 스크린으로 얹는다
        let v = (base - 128) * con + 128;
        v = base + (v - base) * k;
        const col = c === 0 ? cr : c === 1 ? cg : cb;
        v = v + (255 - ((255 - v) * (255 - col)) / 255 - v) * sp;
        o[q + c] = v;
      }
    }
  }
  return out;
}

/* ---------- 소프트 포커스(뽀샤시·몽환) ---------- */
function softFocusFx(src: RGBA, mask: Float32Array, b: Bounds, p: EffectParams): RGBA {
  const out = cloneRGBA(src);
  const W = src.width;
  const H = src.height;
  const pad = Math.ceil(p.blur * 2) + 2;
  const x0 = Math.max(0, b.x0 - pad);
  const y0 = Math.max(0, b.y0 - pad);
  const w = Math.min(W, b.x1 + pad) - x0;
  const h = Math.min(H, b.y1 + pad) - y0;
  if (w <= 0 || h <= 0) return out;
  const d = src.data;
  const r = radiusToBox(Math.max(2, p.blur));
  const bl: Float32Array[] = [];
  for (let c = 0; c < 3; c++) {
    const ch = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) ch[y * w + x] = d[((y0 + y) * W + x0 + x) * 4 + c];
    bl.push(blurChannel(ch, w, h, r, r, 3));
  }
  const o = out.data;
  const amt = clamp(p.amount, 0, 1);
  const S = clamp(p.strength, 0, 1);
  const tint = clamp(p.tint, 0, 1);
  const tc = hexToRgb(p.tintColor);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y0 + y) * W + x0 + x;
      const m = mask[i] * S;
      if (m <= 0) continue;
      const q = i * 4;
      for (let c = 0; c < 3; c++) {
        const base = o[q + c];
        const bv = bl[c][y * w + x];
        const scr = 255 - ((255 - base) * (255 - bv)) / 255; // 빛이 번지는 오턴 효과
        let v = base + (scr - base) * amt * 0.55;
        v = v + ((v * 0.65 + bv * 0.35) - v) * amt * 0.6; // 살짝 뭉개서 피부가 부드럽게
        if (tint > 0) v = v + (255 - ((255 - v) * (255 - tc[c])) / 255 - v) * tint * 0.6;
        o[q + c] = base + (v - base) * m;
      }
    }
  }
  return out;
}

/** 효과 하나를 적용한 새 이미지를 반환. 입력(src)은 변경하지 않는다. */
export function applyEffect(src: RGBA, mask: Float32Array, b: Bounds, e: Effect): RGBA {
  const p = e.params;
  switch (e.type) {
    case 'shake':
      return shakeVibrate(src, mask, b, p);
    case 'afterimage':
      return ghosts(src, mask, b, p, 'trail');
    case 'motionblur':
      return motionBlur(src, mask, b, p);
    case 'blur':
      return gaussian(src, mask, p);
    case 'speedlines':
      return speedLines(src, mask, b, p);
    case 'focuslines':
      return focusLines(src, mask, b, p);
    case 'halftone':
      return halftone(src, mask, b, p);
    case 'glow':
      return glow(src, mask, p);
    case 'color':
      return colorAdjust(src, mask, b, p);
    case 'zoomblur':
      return zoomBlur(src, mask, b, p);
    case 'chroma':
      return chroma(src, mask, b, p);
    case 'glitch':
      return glitch(src, mask, b, p);
    case 'wave':
      return wave(src, mask, b, p);
    case 'shade':
      return shade(src, mask, b, p);
    case 'outline':
      return outline(src, mask, b, p);
    case 'shadow':
      return dropShadow(src, mask, b, p);
    case 'grain':
      return grain(src, mask, b, p);
    case 'poster':
      return poster(src, mask, b, p);
    case 'sparkle':
      return sparkle(src, mask, b, p);
    case 'swoosh':
      return swoosh(src, mask, b, p);
    case 'tremble':
      return tremble(src, mask, b, p);
    case 'censor':
      return censorFx(src, mask, b, p);
    case 'blush':
      return blushFx(src, mask, b, p);
    case 'drops':
      return dropsFx(src, mask, b, p);
    case 'steam':
      return steamFx(src, mask, b, p);
    case 'hearts':
      return heartsFx(src, mask, b, p);
    case 'bokeh':
      return bokehFx(src, mask, b, p);
    case 'vignette':
      return vignetteFx(src, mask, b, p);
    case 'gloss':
      return glossFx(src, mask, b, p);
    case 'softfocus':
      return softFocusFx(src, mask, b, p);
    case 'material':
      return material(src, mask, b, p);
    default:
      return src;
  }
}
