// 画面の通し確認：卓の名札と対局者の初期値（2 卓を抜け番ありで回す日）。
//   1. シートに table_label 列がない間は、10 人の対局でも卓の欄を出さない（今までどおり入れられる）
//   2. 列ができたら、8 人以上の対局だけに卓の欄が出る。A 卓と B 卓を交互に入れても、それぞれの前回の 4 人になる
//   3. 入力済みの半荘は名札だけを付け替えられる。4 人の対局には何も出ない
const path = require('path');
const os = require('os');
const assert = require('assert/strict');
const puppeteer = require('puppeteer-core');
const { createGas, serveGas, serveStatic, readSheet } = require('./mock-gas.cjs');

const PROJECT = path.resolve(__dirname, '../..');
const EDGE = process.env.MJROKU_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ADMIN = 'テスト管理者の合言葉';
const FAILURE = path.join(os.tmpdir(), 'mjroku-e2e-failure.png');
const step = (s) => console.log('▶', s);

(async () => {
  const gas = createGas(path.join(PROJECT, 'gas/Code.gs'));
  gas.ctx.setupSheets();
  gas.prompts.push(ADMIN); gas.ctx.setAdminPasscode();
  // 「シートを準備」の前の本番と同じ形にする：hanchans から table_label の見出しを外す
  const sheet = gas.ss.getSheetByName('hanchans');
  const header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  sheet.set(1, header.indexOf('table_label') + 1, '');

  const post = (body) => JSON.parse(gas.ctx.doPost({ postData: { contents: JSON.stringify({ ...body, passcode: ADMIN }) } }).body);
  const M = [...'ABCDEFGHIJ'].map((c) => `${c}さん`);
  const seedSession = (id, n, date) => ({
    sessions: [{ id, group_id: 'g_itsumo', date, rate: 50, chip_rate: 200, game_fee: 0 }],
    participants: M.slice(0, n).map((_, i) => ({ id: `${id}:m_${i}`, session_id: id, member_id: `m_${i}`, col_order: i, chips: 0 })),
  });
  const ten = seedSession('s_ten', 10, '2026-12-26');
  const small = seedSession('s_four', 4, '2026-12-25');
  const res = post({ action: 'save', records: {
    members: M.map((name, i) => ({ id: `m_${i}`, name })),
    group_members: M.map((_, i) => ({ id: `g_itsumo:m_${i}`, group_id: 'g_itsumo', member_id: `m_${i}` })),
    sessions: [...ten.sessions, ...small.sessions], participants: [...ten.participants, ...small.participants],
  } });
  assert.equal(res.ok, true, JSON.stringify(res));

  const gs = await serveGas(gas, 8790);
  const app = await serveStatic(path.join(PROJECT, 'app'), 8791);
  const browser = await puppeteer.launch({ executablePath: EDGE, headless: true });
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  const waitText = (sel, part) => page.waitForFunction((s, p) => document.querySelector(s)?.textContent.includes(p), { timeout: 10000 }, sel, part);
  const synced = () => waitText('#sync-status', '同期済');
  const open = async (hash, sel) => {
    await page.evaluate((x) => { location.hash = x; }, hash);
    await page.waitForFunction((x) => location.hash === x, {}, hash);
    await page.waitForSelector(sel);
  };
  const openNew = (sid) => open(`#/session/${sid}/hanchan/new`, '.entry input');
  const hasTables = () => page.$eval('main', (m) => Boolean(m.querySelector('.table-choice')));
  const chooseTable = (label) => page.$$eval('.table-choice .chip', (bs, l) => bs.find((b) => b.textContent === l).click(), label);
  const chosen = () => page.$eval('.table-choice .chip.on', (b) => b.textContent);
  const playing = () => page.$$eval('.entry-wrap:not(.off) .entry-name', (els) => els.map((e) => e.textContent[0]).join(''));
  // 対局する人を want（'ABCD' など）にそろえ、その順に pt を入れて保存する
  const enter = async (sid, want, pts) => {
    await page.$$eval('.entry-wrap', (rows, w) => rows.forEach((r) => {
      const on = !r.classList.contains('off');
      if (on !== w.includes(r.querySelector('.entry-name').textContent[0])) [...r.querySelectorAll('button')].find((b) => /^(対局|抜け)$/.test(b.textContent)).click();
    }), want);
    await page.$$eval('.entry-wrap', (rows, w, p) => rows.forEach((r) => {
      const i = w.indexOf(r.querySelector('.entry-name').textContent[0]);
      if (i < 0) return;
      const el = r.querySelector('input:not([hidden])');
      el.value = String(p[i]);
      el.dispatchEvent(new Event('input'));
    }), want, pts);
    await page.$$eval('button', (bs) => bs.find((b) => b.textContent.trim() === '保存').click());
    await page.waitForSelector('.confirm-sheet'); await page.$eval('.confirm-sheet button.block:not(.secondary)', (b) => b.click()); // 確定する
    await page.waitForFunction((s) => location.hash === `#/session/${s}`, { timeout: 10000 }, sid);
    await synced();
  };
  const labels = () => readSheet(gas, 'hanchans').filter((x) => x.session_id === 's_ten' && !x.deleted).sort((a, b) => a.seq - b.seq).map((x) => x.table_label || '');
  try {
    step('管理者で接続');
    await page.goto('http://localhost:8791/');
    await page.waitForFunction(() => location.hash === '#/settings' && document.querySelector('input[type=url]'));
    await page.type('input[type=text]', '入力係');
    await page.type('input[type=url]', 'http://localhost:8790/exec');
    await page.type('input[type=password]', ADMIN);
    await page.$eval('button::-p-text(保存して接続)', (b) => b.click());
    await waitText('.result', 'に接続しました');

    step('1. シートに列がない間：10 人でも卓の欄は出ず、今までどおり入る');
    await openNew('s_ten');
    assert.equal(await hasTables(), false);
    assert.equal(await playing(), 'ABCD');
    await enter('s_ten', 'ABCE', [50, 10, -20, -40]);

    step('2. 「シートを準備」の後：卓の欄が出る。入力済みの半荘は名札なしのまま');
    gas.ctx.setupSheets();
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForFunction(() => Object.keys(localStorage).some((k) => k.startsWith('mjroku.store.') && JSON.parse(localStorage.getItem(k)).features?.table_label), { timeout: 10000 });
    await synced();
    assert.equal(await page.$('.table-tag'), null);
    await openNew('s_ten');
    assert.equal(await chosen(), 'なし');
    assert.equal(await playing(), 'ABCE', '選ばなければ今までと同じ、直前の 4 人');

    step('   A 卓は直前の 4 人、B 卓は A 卓で打っていない人から始まる');
    await chooseTable('A');
    assert.equal(await playing(), 'ABCE');
    await waitText('.table-choice', 'A 卓の 1 回目');
    await enter('s_ten', 'ABCD', [30, 20, -10, -40]);
    await openNew('s_ten');
    assert.equal(await chosen(), 'A', 'この端末で前に選んだ卓を覚えている');
    await chooseTable('B');
    assert.equal(await playing(), 'EFGH');
    await enter('s_ten', 'EFGH', [40, 5, -15, -30]);

    step('   交互に入れても、それぞれの卓の前回の 4 人になる');
    await openNew('s_ten');
    assert.deepEqual([await chosen(), await playing()], ['B', 'EFGH']);
    await chooseTable('A');
    assert.equal(await playing(), 'ABCD');
    await waitText('.table-choice', 'A 卓の 2 回目。同じ卓の前回の 4 人');
    await enter('s_ten', 'ABCI', [10, 20, 30, -60]);
    await openNew('s_ten');
    await chooseTable('B');
    assert.equal(await playing(), 'EFGH');
    await chooseTable('A');
    assert.equal(await playing(), 'ABCI');
    await chooseTable('＋');
    assert.deepEqual([await chosen(), await playing()], ['C', 'DJ'], '3 卓目は A・B で打っていない人だけ');
    assert.deepEqual(labels(), ['', 'A', 'B', 'A']);

    step('3. 入力済みの半荘の名札だけを付け替える（成績は変わらない）');
    const hs = readSheet(gas, 'hanchans').filter((x) => x.session_id === 's_ten').sort((a, b) => a.seq - b.seq);
    const before = JSON.stringify(readSheet(gas, 'results').map((r) => [r.id, r.pt, r.rank, r.deleted]));
    await open(`#/session/s_ten/hanchan/${hs[3].id}`, '.table-choice');
    assert.equal(await chosen(), 'A');
    assert.equal(await page.$eval('fieldset.hanchan-form', (f) => f.disabled), true, '保存済みの半荘は見るだけ');
    await page.$$eval('main button', (bs) => bs.find((b) => b.textContent.trim() === '修正する').click());
    await chooseTable('B');
    assert.equal(await playing(), 'ABCI', '編集では対局者を入れ替えない');
    await page.$$eval('button', (bs) => bs.find((b) => b.textContent.trim() === '保存').click());
    await page.waitForFunction(() => location.hash === '#/session/s_ten');
    await synced();
    assert.deepEqual(labels(), ['', 'A', 'B', 'B']);
    assert.equal(JSON.stringify(readSheet(gas, 'results').map((r) => [r.id, r.pt, r.rank, r.deleted])), before);
    // 10 人の対局は半荘ごとのカードで見せる（番号の横に名札）
    assert.deepEqual(await page.$$eval('.h-card .h-no', (ns) => ns.map((x) => x.textContent)), ['1', '2A', '3B', '4B']);

    step('   4 人の対局には卓の欄も名札も出ない');
    await openNew('s_four');
    assert.equal(await hasTables(), false);
    await enter('s_four', 'ABCD', [50, 10, -20, -40]);
    assert.equal(await page.$('.table-tag'), null);

    if (process.env.MJROKU_SHOTS) {
      await openNew('s_ten');
      await page.screenshot({ path: path.join(process.env.MJROKU_SHOTS, 'tables-input.png') });
    }
    assert.deepEqual(errors, []);
    console.log('tables OK');
  } catch (err) {
    console.error('FAILED', err.message, `（画面：${FAILURE}）`);
    await page.screenshot({ path: FAILURE, fullPage: true }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close(); gs.close(); app.close();
  }
})();
