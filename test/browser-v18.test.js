/**
 * v1.8 편의 기능 브라우저 테스트 (Playwright + 실제 Chromium)
 *  - 화면을 굴리면 보고 있는 컷이 자동으로 선택된다
 *  - PageDown/PageUp, 오른쪽 아래 ▲▼ 로 컷 이동
 *  - 효과 찾기(검색), 최근 사용, 로맨스·19 / 검열 프리셋, 모든 컷에 붙여넣기
 *   sh test/build-harness.sh && NODE_PATH=<글로벌 node_modules> node test/browser-v18.test.js
 */
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');
const sharp = require('sharp');

const OUT = path.join(__dirname, 'out');
const SHOTS = path.join(OUT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (name, ok, info = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  — ' + info : ''}`);
  if (!ok) failed++;
};

async function cutPng(i) {
  const colors = ['#f4c7d6', '#c7e3f4', '#d9f4c7', '#f4e7c7', '#e0c7f4', '#c7f4ec'];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1100"><rect width="900" height="1100" fill="${colors[i % colors.length]}"/><circle cx="450" cy="500" r="220" fill="#ffd9c0" stroke="#333" stroke-width="6"/><text x="450" y="1000" font-size="120" text-anchor="middle" fill="#333">CUT ${i}</text></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.goto('file://' + path.join(OUT, 'web', 'index.html'));
  await page.waitForSelector('.empty');

  const files = [];
  for (let i = 0; i < 6; i++) files.push({ name: `cut${i}.png`, mimeType: 'image/png', buffer: await cutPng(i) });
  await page.setInputFiles('input[type=file][multiple][accept^="image/*"]', files);
  await page.waitForFunction(() => document.querySelectorAll('.cutCanvas').length === 6, null, { timeout: 20000 });
  await page.waitForTimeout(1600); // 넣은 뒤 마지막 컷으로 굴러가는 동안은 자동 선택을 잠깐 멈춘다

  const navText = async () => (await page.locator('[data-testid=cut-nav]').innerText()).replace(/\s+/g, ' ');
  check('컷 이동 표시가 보인다', (await navText()).includes('총 6컷'), await navText());

  // 맨 위로 굴리면 0번 컷이 선택된다
  await page.evaluate(() => document.querySelector('.stageScroll').scrollTo({ top: 0 }));
  await page.waitForTimeout(300);
  check('맨 위로 굴리면 컷 0 선택', (await navText()).includes('컷 0 '), await navText());

  // 3번 컷 근처로 굴리면 컷 3
  await page.evaluate(() => {
    const el = document.querySelector('.stageScroll');
    const c = document.querySelectorAll('.cut')[3];
    const zoomed = c.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
    el.scrollTo({ top: zoomed - 20 });
  });
  await page.waitForTimeout(300);
  check('컷 3으로 굴리면 컷 3 자동 선택', (await navText()).includes('컷 3 '), await navText());
  await page.click('.tabs button:has-text("컷")');
  check('컷 탭에서도 3번 행이 선택돼 있다', (await page.locator('.cutRow').nth(3).getAttribute('class')).includes('layerSel'));
  await page.click('.tabs button:has-text("효과")');

  // 맨 아래까지 굴리면 마지막 컷
  await page.evaluate(() => { const el = document.querySelector('.stageScroll'); el.scrollTo({ top: el.scrollHeight }); });
  await page.waitForTimeout(300);
  check('맨 아래로 굴리면 마지막 컷(5)', (await navText()).includes('컷 5 '), await navText());

  // PageUp / ▲ ▼
  await page.locator('.stageScroll').click({ position: { x: 20, y: 20 } }).catch(() => {});
  await page.keyboard.press('PageUp');
  await page.waitForTimeout(150);
  check('PageUp → 컷 4', (await navText()).includes('컷 4 '), await navText());
  await page.keyboard.press('Home');
  await page.waitForTimeout(1500);
  check('Home → 컷 0 (굴러가는 동안 다른 컷으로 바뀌지 않음)', (await navText()).includes('컷 0 '), await navText());
  await page.click('.cutNav button[title^="다음 컷"]');
  await page.waitForTimeout(1500);
  check('▼ 버튼 → 컷 1', (await navText()).includes('컷 1 '), await navText());

  // 효과 찾기
  await page.fill('[data-testid=fx-search]', '모자이크');
  const presetHits = await page.locator('.presetCard').allInnerTexts();
  check('검색 “모자이크” → 모자이크 프리셋이 나온다', presetHits.some((t) => t.includes('모자이크')), presetHits.length + '개');
  check('검색 결과에 검열 효과(하나씩)도 나온다', (await page.locator('.effItem:has-text("검열")').count()) >= 1);
  await page.locator('.presetCard:has-text("모자이크")').first().click();
  await page.waitForTimeout(500);
  check('검색 결과를 누르면 효과가 들어간다', (await page.locator('.layerRow:has-text("모자이크")').count()) === 1);
  await page.fill('[data-testid=fx-search]', '');
  check('최근 사용에 “모자이크”가 생긴다', (await page.locator('[data-testid=fx-recent]').innerText()).includes('모자이크'));

  // 로맨스·19 프리셋 분류가 기본
  const chips = await page.locator('.chips .chip.on').allInnerTexts();
  check('프리셋 기본 분류는 로맨스·19', chips.includes('로맨스·19'), chips.join(','));
  await page.locator('.presetCard:has-text("부끄러움")').click();
  await page.waitForTimeout(800);
  check('“부끄러움” 프리셋 3겹이 들어간다', (await page.locator('.layerRow').count()) === 4, `${await page.locator('.layerRow').count()}개`);

  // 효과 하나씩 → 로맨스·19 그룹에 새 효과 9종
  await page.click('.seg button:has-text("효과 하나씩")');
  await page.click('.chips .chip:has-text("로맨스·19")');
  const items = await page.locator('.effItem b').allInnerTexts();
  for (const name of ['홍조', '하트', '땀·물방울', '김·입김', '윤기', '소프트 포커스', '빛망울', '비네팅']) check(`효과 목록에 ${name}`, items.some((t) => t.includes(name)));
  await page.click('.seg button:has-text("원클릭 프리셋")');

  // 복사 → 모든 컷에 붙여넣기
  await page.locator('.layerRow').first().locator('button[aria-label="효과 복사"]').click();
  await page.waitForTimeout(900); // 세부 조절로 부드럽게 내려가는 스크롤이 끝나길 기다린다
  await page.click('.clipBar button:has-text("모든 컷에")');
  // (테스트 페이지는 워커 없이 화면 스레드에서 그려서 안내가 늦게 뜰 수 있다 → 결과로 확인)
  await page.waitForTimeout(1500);
  await page.click('.tabs button:has-text("컷")');
  const rowText = await page.locator('.cutRow').nth(4).innerText();
  const srcRow = await page.locator('.cutRow').nth(1).innerText();
  check('복사해 온 컷(1)에는 다시 붙지 않음', /효과\s*4/.test(srcRow), srcRow.replace(/\s+/g, ' '));
  check("다른 컷에도 효과 3겹이 생김", /효과\s*3/.test(rowText), rowText.replace(/\s+/g, ' '));
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(300);
  check('Ctrl+Z 한 번에 전부 되돌림', !/효과\s*3/.test(await page.locator(".cutRow").nth(4).innerText()));
  await page.click('.tabs button:has-text("효과")');

  await page.screenshot({ path: path.join(SHOTS, 'v18-panel.png') });
  check('콘솔 오류 없음', errors.length === 0, errors.join(' | '));
  await browser.close();
  if (failed) {
    console.log(`\n실패 ${failed}건`);
    process.exit(1);
  }
  console.log('\n전부 통과');
})();
