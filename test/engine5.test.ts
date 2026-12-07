/**
 * 로맨스·성인 웹툰 효과(홍조·땀·김·하트·보케·비네팅·윤기·뽀샤시·검열) + 흔들림·부들부들 검증
 */
import { createEffect } from '../src/lib/effectMeta';
import { renderEffects } from '../src/lib/render';
import { PRESETS, buildPreset } from '../src/lib/presets';
import type { EffectParams, EffectType, MaskDef } from '../src/lib/types';
import { W, H, check, failures, makeScene, lasso, save, diffCount, withMask } from './scene';

/** 얼굴(왼쪽 원) 위의 타원 — 볼 자리 */
const cheek: MaskDef = { feather: 3, ops: [{ kind: 'ellipse', mode: 'add', x: 140, y: 280, w: 120, h: 50 }] };
/** 얼굴 둘레 */
const face: MaskDef = { feather: 3, ops: [{ kind: 'ellipse', mode: 'add', x: 90, y: 170, w: 220, h: 220 }] };

function fx(type: EffectType, mask: MaskDef, params: Partial<EffectParams> = {}) {
  const e = withMask(createEffect(type), mask);
  return { ...e, params: { ...e.params, ...params } };
}

async function main() {
  const base = makeScene();

  /* ---- 바뀌어야 할 곳은 바뀌고, 먼 곳(오른쪽 끝)은 그대로 ---- */
  const cases: [string, ReturnType<typeof fx>][] = [
    ['blush', fx('blush', cheek)],
    ['drops-symbol', fx('drops', face)],
    ['drops-wet', fx('drops', face, { dropStyle: 'wet', count: 12, dot: 8 })],
    ['drops-tear', fx('drops', cheek, { dropStyle: 'tear', count: 1 })],
    ['steam', fx('steam', cheek)],
    ['hearts', fx('hearts', face)],
    ['bokeh', fx('bokeh', face)],
    ['vignette', fx('vignette', face)],
    ['gloss', fx('gloss', face)],
    ['softfocus', fx('softfocus', face)],
    ['censor-mosaic', fx('censor', cheek)],
    ['censor-blur', fx('censor', cheek, { censor: 'blur' })],
    ['censor-bar', fx('censor', cheek, { censor: 'bar', color: '#000000' })],
    ['censor-light', fx('censor', cheek, { censor: 'light' })],
  ];
  for (const [name, e] of cases) {
    const t0 = Date.now();
    const out = renderEffects(base, [e]);
    const ms = Date.now() - t0;
    await save(out, `r-${name}.png`);
    const near = diffCount(base, out, 0, 0, 420, H);
    const far = diffCount(base, out, 700, 0, W, H);
    check(`${name}: 선택 주변이 바뀜`, near > 150, `${near}px · ${ms}ms`);
    check(`${name}: 먼 곳은 그대로`, far === 0, `${far}px`);
  }

  /* ---- 검열은 새면 안 된다 ---- */
  const bar = renderEffects(base, [fx('censor', cheek, { censor: 'bar', color: '#000000' })]);
  let leak = 0;
  for (let y = 290; y < 320; y++) for (let x = 160; x < 240; x++) if (bar.data[(y * W + x) * 4] > 3) leak++;
  check('검은 띠: 영역 안쪽은 빈틈없이 덮임', leak === 0, `${leak}px`);
  const mos = renderEffects(base, [fx('censor', face, { dot: 20 })]);
  // 눈(검은 점)이 모자이크 칸 평균으로 사라져야 한다
  const eye = (img: typeof mos) => img.data[(260 * W + 165) * 4];
  check('모자이크: 눈 같은 작은 디테일이 사라짐', eye(base) < 40 && eye(mos) > 120, `${eye(base)} → ${eye(mos)}`);
  let uniform = true;
  const q0 = (200 * W + 200) * 4;
  for (let y = 200; y < 220; y++) for (let x = 200; x < 220; x++) if (mos.data[(y * W + x) * 4] !== mos.data[q0]) uniform = false;
  check('모자이크: 한 칸 안은 한 가지 색', uniform);

  /* ---- 흔들림: 원본 자리가 비치고(반투명) 바깥에 잔상이 생긴다 ---- */
  const shake = renderEffects(base, [withMask(createEffect('shake'))]);
  await save(shake, 'r-shake.png');
  const bottle = (img: typeof shake) => img.data[(250 * W + 470) * 4 + 2]; // 병 왼쪽 가장자리 근처 → 흔들리면 배경과 섞임
  check('흔들림: 물체 가장자리가 반투명하게 섞임', Math.abs(bottle(shake) - bottle(base)) > 20, `${bottle(base)} → ${bottle(shake)}`);

  /* ---- 부들부들 ---- */
  const tr = renderEffects(base, [fx('tremble', face)]);
  check('부들부들: 얼굴 둘레에 떨림 표시', diffCount(base, tr, 60, 140, 340, 420) > 200);

  /* ---- 새 프리셋은 모두 화면을 바꾼다 ---- */
  for (const p of PRESETS.filter((x) => x.category === '로맨스·19' || x.category === '검열')) {
    const out = renderEffects(base, buildPreset(p, face));
    const n = diffCount(base, out, 0, 0, W, H);
    check(`프리셋 “${p.label}”: ${p.layers.length}겹 적용`, n > 200, `${n}px`);
    await save(out, `rp-${p.id}.png`);
  }

  void lasso;
  if (failures()) {
    console.log(`\n실패 ${failures()}건`);
    process.exit(1);
  }
  console.log('\n전부 통과');
}
main();
