/**
 * 효과마다 영역이 따로인지 확인 (Playwright + 실제 Chromium)
 *  마술봉으로 부위 A → 효과 X, 다시 마술봉으로 부위 B → 효과 Y
 *  → X 는 A 에만, Y 는 B 에만. 같은 영역이 모든 효과에 들어가면 안 된다.
 *   sh test/build-harness.sh && NODE_PATH=<글로벌 node_modules> node test/browser-region.test.js
 */
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');
const sharp = require('sharp');

const OUT = path.join(__dirname, 'out');
let failed = 0;
const check = (name, ok, info = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  — ' + info : ''}`);
  if (!ok) failed++;
};

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 }, acceptDownloads: true });
  await ctx.addInitScript(() => { delete window.showSaveFilePicker; });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  await page.goto('file://' + path.join(OUT, 'web', 'index.html'));
  await page.waitForSelector('.empty');

  // 왼쪽 원(얼굴)·오른쪽 원(손) 두 부위가 검은 선으로 둘러싸인 컷
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="700"><rect width="900" height="700" fill="#ffffff"/>
    <circle cx="250" cy="350" r="150" fill="#ffd9c0" stroke="#111" stroke-width="8"/>
    <circle cx="650" cy="350" r="150" fill="#f6c3b0" stroke="#111" stroke-width="8"/></svg>`;
  await page.setInputFiles('input[type=file][multiple][accept^="image/*"]', { name: 'c.png', mimeType: 'image/png', buffer: await sharp(Buffer.from(svg)).png().toBuffer() });
  await page.waitForSelector('.cutCanvas');
  await page.waitForTimeout(800);

  const clickCut = async (x, y) => {
    const box = await page.locator('.cutOverlay').first().boundingBox();
    await page.mouse.click(box.x + (x / 900) * box.width, box.y + (y / 700) * box.height);
    await page.waitForTimeout(250);
  };
  const addSingle = async (group, label) => {
    await page.click('.seg button:has-text("효과 하나씩")');
    await page.click(`.chips .chip:has-text("${group}")`);
    await page.locator(`.effItem:has-text("${label}")`).first().click();
    await page.waitForTimeout(500);
  };

  // 부위 A(왼쪽 원) → 홍조
  await page.click('.regionTool:has-text("마술봉")');
  await clickCut(250, 350);
  check('A 를 고르면 “새로 고른 영역” 안내', (await page.locator('[data-testid=region-hint]').innerText()).includes('새로 고른 영역'));
  await addSingle('로맨스·19', '홍조');

  // 부위 B(오른쪽 원) → 하트. 홍조가 선택돼 있어도 새 영역이 돼야 한다
  await clickCut(650, 350);
  check('B 를 고르면 홍조 영역이 아니라 새 영역', (await page.locator('[data-testid=region-hint]').innerText()).includes('새로 고른 영역'));
  await addSingle('로맨스·19', '하트');

  // 아무것도 안 고르고 비네팅 → 컷 전체, 다음에 고른 부위(A)로 바뀜
  await addSingle('로맨스·19', '비네팅');
  await clickCut(250, 350);

  // 영역 고치기: 하트를 골라 B 에 A 를 더한다
  await page.locator('.layerRow:has-text("하트")').click();
  await page.waitForTimeout(400);
  await page.click('[data-testid=region-tools] button:has-text("영역 고치기")');
  await clickCut(250, 350);
  await page.click('[data-testid=region-tools] button:has-text("영역 고치기 끝")');

  // 같은 영역에 효과 하나 더: 홍조 영역으로 땀
  await page.locator('.layerRow:has-text("홍조")').click();
  await page.waitForTimeout(400);
  await page.click('[data-testid=region-tools] button:has-text("같은 영역에 효과 하나 더")');
  await addSingle('로맨스·19', '땀·물방울');

  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('button:has-text("저장")')]);
  const file = path.join(OUT, 'region.wtoon');
  await dl.saveAs(file);
  const proj = JSON.parse(fs.readFileSync(file, 'utf8'));
  const effs = proj.cuts[0].effects;
  const by = (t) => effs.find((e) => e.type === t);
  const desc = (e) => (e ? e.mask.ops.map((o) => o.kind + (o.x != null ? `@${Math.round(o.x)}` : '')).join('+') : '없음');
  console.log('  영역:', effs.map((e) => `${e.type}=[${desc(e)}]`).join('  '));
  const ops = (t) => JSON.stringify(by(t)?.mask.ops ?? null);
  check('효과 4개', effs.length === 4, `${effs.length}`);
  check('홍조는 A 한 조각', by('blush')?.mask.ops.length === 1);
  check('하트는 B + (고치기로 더한) A = 두 조각', by('hearts')?.mask.ops.length === 2);
  check('홍조와 하트의 영역이 다르다', ops('blush') !== ops('hearts'));
  check('비네팅은 컷 전체가 아니라 나중에 고른 A 한 조각', by('vignette')?.mask.ops.length === 1 && by('vignette').mask.ops[0].kind !== 'rect');
  check('땀은 “같은 영역에 하나 더”로 홍조와 같은 영역', ops('drops') === ops('blush'));
  check('하트에 A 를 더해도 홍조 영역은 그대로', by('blush')?.mask.ops.length === 1);
  check('콘솔 오류 없음', errors.length === 0, errors.join(' | '));
  await browser.close();
  if (failed) {
    console.log(`\n실패 ${failed}건`);
    process.exit(1);
  }
  console.log('\n전부 통과');
})();
