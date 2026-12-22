// 画面の通し確認（v1.0.3）：施主の報告（2026-11-21）の手順をそのままたどる。
//   1. 西川卓ルールを「ウマ・オカなし」で作り、その対局に素点 200／1,200／30,000／68,600 を入れる（−25／−24／+5／+44）
//   2. ルール画面で「ウマ・オカあり＝なし（オカだけ）」に直す → シートの行に 30,000 返し・オカありで残ること
//   3. 対局情報を開く：対局のルールは古いまま。知らせの「合わせる」→ 保存で −30／−29／0／+59 になること
//   4. 新しく作る対局は、最初から −30／−29／0／+59 になること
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
const SCORES = ['2', '12', '300', '686']; // 100 点単位：200／1,200／30,000／68,600

(async () => {
  const gas = createGas(path.join(PROJECT, 'gas/Code.gs'));
  gas.ctx.setupSheets();
  gas.prompts.push(ADMIN); gas.ctx.setAdminPasscode();
  const post = (body) => JSON.parse(gas.ctx.doPost({ postData: { contents: JSON.stringify({ ...body, passcode: ADMIN }) } }).body);
  const M = ['Aさん', 'Bさん', 'Cさん', 'Dさん'];
  assert.equal(post({ action: 'save', records: {
    members: M.map((name, i) => ({ id: `m_${i}`, name })),
    group_members: M.map((_, i) => ({ id: `g_itsumo:m_${i}`, group_id: 'g_itsumo', member_id: `m_${i}` })),
  } }).ok, true);
  const gs = await serveGas(gas, 8790);
  const app = await serveStatic(path.join(PROJECT, 'app'), 8791);
  const browser = await puppeteer.launch({ executablePath: EDGE, headless: true });
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  const waitText = (sel, part) => page.waitForFunction((s, p) => document.querySelector(s)?.textContent.includes(p), { timeout: 10000 }, sel, part);
  const synced = () => page.waitForFunction(() => document.querySelector('#sync-status')?.textContent.includes('同期済'), { timeout: 10000 });
  const setValue = (el, v) => el.evaluate((e, val) => { e.value = val; e.dispatchEvent(new Event('input')); e.dispatchEvent(new Event('change')); }, v);
  const selectIn = (opt) => page.evaluateHandle((o) => [...document.querySelectorAll('.rule-options select')].find((s) => s.querySelector(`option[value=${o}]`)), opt);
  const umaCheck = () => page.evaluateHandle(() => [...document.querySelectorAll('.rule-options label')].find((l) => l.textContent.includes('ウマ・オカあり')).querySelector('input'));
  const ptsOf = (sessionId) => {
    const h = readSheet(gas, 'hanchans').find((x) => x.session_id === sessionId && !x.deleted);
    return readSheet(gas, 'results').filter((r) => r.hanchan_id === h.id && !r.deleted).sort((a, b) => a.seat - b.seat).map((r) => r.pt);
  };
  // 対局を作り、素点で 1 半荘入れる。作った対局の id を返す
  const newSessionWithScores = async () => {
    await page.goto('http://localhost:8791/#/sessions');
    await page.goto('http://localhost:8791/#/sessions/new');
    await page.waitForSelector('.rule-settings select');
    for (const name of M) await page.$$eval('button.chip', (els, n) => els.find((e) => e.textContent.trim() === n)?.click(), name);
    await page.$eval('button::-p-text(作成して入力へ)', (b) => b.click());
    await page.waitForFunction(() => /^#\/session\/s_[a-z0-9]+/.test(location.hash), { timeout: 10000 });
    const sid = (await page.evaluate(() => location.hash)).split('/')[2];
    await page.goto(`http://localhost:8791/#/session/${sid}/hanchan/new`);
    await page.waitForSelector('.entry input');
    await page.$eval('button::-p-text(素点入力)', (b) => b.click());
    const all = await page.$$('.entry input');
    const visible = [];
    for (const el of all) if (await el.evaluate((e) => e.offsetParent !== null)) visible.push(el);
    for (let i = 0; i < 4; i++) await setValue(visible[i], SCORES[i]);
    await page.$$eval('button', (bs) => bs.find((b) => b.textContent.trim() === '保存').click());
    await page.waitForSelector('.confirm-sheet'); await page.$eval('.confirm-sheet button.block:not(.secondary)', (b) => b.click()); // 確定する
    await page.waitForFunction((s) => location.hash === `#/session/${s}`, { timeout: 10000 }, sid);
    await synced();
    return sid;
  };
  try {
    step('管理者で接続');
    await page.goto('http://localhost:8791/');
    await page.waitForFunction(() => location.hash === '#/settings' && document.querySelector('input[type=url]'));
    await page.type('input[type=text]', '入力係');
    await page.type('input[type=url]', 'http://localhost:8790/exec');
    await page.type('input[type=password]', ADMIN);
    await page.$eval('button::-p-text(保存して接続)', (b) => b.click());
    await waitText('.result', 'に接続しました');

    step('1. 西川卓ルールを「ウマ・オカなし」で作り（このグループだけ）、その対局に素点を入れる → −25／−24／+5／+44');
    await page.goto('http://localhost:8791/#/rule/new');
    await page.waitForSelector('.rule-options');
    await page.type('input[type=text]', '西川卓ルール');
    await page.evaluate(() => { const s = [...document.querySelectorAll('main select')].find((x) => x.querySelector('option[value=g_itsumo]')); s.value = 'g_itsumo'; s.dispatchEvent(new Event('change')); });
    await setValue(await selectIn('round5'), 'round5');
    await (await umaCheck()).evaluate((e) => { e.checked = false; e.dispatchEvent(new Event('change')); });
    await waitText('.rule-line', '25,000 持ち・ウマオカなし・五捨六入');
    await page.$eval('button.block::-p-text(保存)', (b) => b.click());
    await page.waitForFunction(() => location.hash === '#/rules');
    await synced();
    const oldSession = await newSessionWithScores();
    assert.deepEqual(ptsOf(oldSession), [-25, -24, 5, 44]);

    step('2. ルール画面で「ウマ・オカあり＝なし（オカだけ）」に直す → シートに 30,000 返し・オカありで残る');
    const rule = readSheet(gas, 'rules').find((r) => r.name === '西川卓ルール');
    await page.goto(`http://localhost:8791/#/rule/${rule.id}`);
    await page.waitForSelector('.rule-options');
    await (await umaCheck()).evaluate((e) => { e.checked = true; e.dispatchEvent(new Event('change')); });
    await setValue(await selectIn('none'), 'none');
    await waitText('.rule-line', '25,000 持ち 30,000 返し・ウマなし・五捨六入');
    await page.$eval('button.block::-p-text(保存)', (b) => b.click());
    await page.waitForFunction(() => location.hash === '#/rules');
    await synced();
    const saved = readSheet(gas, 'rules').find((r) => r.id === rule.id);
    assert.deepEqual([saved.start_points, saved.return_points, saved.uma_oka, saved.uma, saved.rounding, saved.group_id],
      [25000, 30000, true, '0,0,0,0', 'round5', 'g_itsumo'], JSON.stringify(saved));

    step('3. 前の対局の対局情報：古いままだと知らせる →「合わせる」→ 保存で −30／−29／0／+59');
    await page.goto(`http://localhost:8791/#/session/${oldSession}/edit`);
    await page.waitForSelector('.rule-settings select');
    await waitText('.rule-line', 'ウマオカなし'); // 開いた時点は対局に保存したルール（v1.0.1 の施主の画面と同じ）
    await waitText('.rule-stale', '今の「西川卓ルール」（25,000 持ち 30,000 返し・ウマなし・五捨六入）と違います');
    await page.$eval('button::-p-text(今の「西川卓ルール」に合わせる)', (b) => b.click());
    await waitText('.rule-line', '25,000 持ち 30,000 返し・ウマなし・五捨六入');
    await page.$$eval('button', (bs) => bs.find((b) => b.textContent.trim() === '保存').click());
    await page.waitForFunction((s) => location.hash === `#/session/${s}`, { timeout: 10000 }, oldSession);
    await synced();
    assert.deepEqual(ptsOf(oldSession), [-30, -29, 0, 59]);

    step('4. 新しく作る対局は、最初から 30,000 返し → −30／−29／0／+59');
    const newSession = await newSessionWithScores();
    assert.deepEqual(ptsOf(newSession), [-30, -29, 0, 59]);

    assert.deepEqual(errors, []);
    console.log('rule-edit-flow OK');
  } catch (err) {
    console.error('FAILED', err.message, `（画面：${FAILURE}）`);
    await page.screenshot({ path: FAILURE, fullPage: true }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close(); gs.close(); app.close();
  }
})();
