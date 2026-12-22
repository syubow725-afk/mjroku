// 画面の通し確認：点数の簡易ロック。
//   1. 新しい半荘の「保存」で、4 人の名前・点数・卓を確認の画面に出す。「戻る」なら何も書かず入力も残る。「確定する」で保存する
//   2. 保存済みの半荘は見るだけ（入力欄・卓・方式・抜け番・削除が押せない）。「修正する」を押すと直せる・消せる
//   3. 直して保存したら、また見るだけに戻る。素点入力の確認には素点と pt・着順を出す
const path = require('path');
const os = require('os');
const assert = require('assert/strict');
const puppeteer = require('puppeteer-core');
const { createGas, serveGas, serveStatic, readSheet } = require('./mock-gas.cjs');

const PROJECT = path.resolve(__dirname, '../..');
const EDGE = process.env.MJROKU_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ADMIN = 'テスト管理者の合言葉';
const FAILURE = path.join(os.tmpdir(), 'mjroku-e2e-failure.png');
const SID = 's_lock';
const step = (s) => console.log('▶', s);
process.on('unhandledRejection', (e) => { if (e?.code !== 'EPERM') throw e; });

(async () => {
  const gas = createGas(path.join(PROJECT, 'gas/Code.gs'));
  gas.ctx.setupSheets();
  gas.prompts.push(ADMIN); gas.ctx.setAdminPasscode();
  const post = (body) => JSON.parse(gas.ctx.doPost({ postData: { contents: JSON.stringify({ ...body, passcode: ADMIN }) } }).body);
  const M = [...'ABCDEFGH'].map((c) => `${c}さん`);
  assert.equal(post({ action: 'save', records: {
    members: M.map((name, i) => ({ id: `m_${i}`, name })),
    group_members: M.map((_, i) => ({ id: `g_itsumo:m_${i}`, group_id: 'g_itsumo', member_id: `m_${i}` })),
    sessions: [{ id: SID, group_id: 'g_itsumo', date: '2026-12-26', rate: 50, chip_rate: 200, game_fee: 0 }],
    participants: M.map((_, i) => ({ id: `${SID}:m_${i}`, session_id: SID, member_id: `m_${i}`, col_order: i, chips: 0 })),
  } }).ok, true);

  const gs = await serveGas(gas, 8790);
  const app = await serveStatic(path.join(PROJECT, 'app'), 8791);
  const browser = await puppeteer.launch({ executablePath: EDGE, headless: true });
  const page = await browser.newPage();
  await page.setViewport({ width: 375, height: 812, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const errors = [];
  const dialogs = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => { dialogs.push(d.message()); d.accept(); });
  const waitText = (sel, part) => page.waitForFunction((s, p) => document.querySelector(s)?.textContent.includes(p), { timeout: 10000 }, sel, part);
  const synced = () => waitText('#sync-status', '同期済');
  const click = (text) => page.$$eval('button', (bs, t) => bs.find((b) => b.textContent.trim() === t && b.offsetParent).click(), text);
  const visible = (text) => page.$$eval('button', (bs, t) => bs.some((b) => b.textContent.trim() === t && b.offsetParent), text);
  const open = async (hash) => {
    await page.evaluate((x) => { location.hash = x; }, hash);
    await page.waitForFunction((x) => location.hash === x && document.querySelector('.entry input'), {}, hash);
  };
  const fill = (values) => page.$$eval('.entry-wrap:not(.off) input:not([hidden])', (els, v) => els.forEach((e, i) => {
    e.value = v[i]; e.dispatchEvent(new Event('input'));
  }), values);
  const hanchans = () => readSheet(gas, 'hanchans').filter((x) => x.session_id === SID && !x.deleted);
  try {
    step('管理者で接続');
    await page.goto('http://localhost:8791/');
    await page.waitForFunction(() => location.hash === '#/settings' && document.querySelector('input[type=url]'));
    await page.type('input[type=text]', '入力係');
    await page.type('input[type=url]', 'http://localhost:8790/exec');
    await page.type('input[type=password]', ADMIN);
    await page.$eval('button::-p-text(保存して接続)', (b) => b.click());
    await waitText('.result', 'に接続しました');

    step('1. 新しい半荘：「保存」で確認の画面が出る。「戻る」では何も書かない');
    await open(`#/session/${SID}/hanchan/new`);
    await page.$$eval('.table-choice .chip', (bs) => bs.find((b) => b.textContent === 'A').click());
    await fill(['+45', '12', '-18', '-39']);
    await click('保存');
    await page.waitForSelector('.confirm-sheet');
    const sheet = await page.$eval('.confirm-sheet', (e) => e.innerText.replace(/\s+/g, ' '));
    for (const part of ['1 回目を保存します', '卓 A 卓', 'Aさん +45', 'Bさん +12', 'Cさん -18', 'Dさん -39']) assert.ok(sheet.includes(part), `${part}｜${sheet}`);
    await click('戻る');
    assert.equal(await page.$('.confirm-sheet'), null);
    assert.equal(await page.$eval('.entry input', (e) => e.value), '+45', '入力は残る');
    assert.equal(hanchans().length, 0, '戻るでは書かない');

    step('   「確定する」で保存する');
    await click('保存');
    await page.waitForSelector('.confirm-sheet');
    await click('確定する');
    await page.waitForFunction((s) => location.hash === `#/session/${s}`, {}, SID);
    await synced();
    assert.equal(hanchans().length, 1);

    step('2. 保存済みの半荘は見るだけ。入力欄も卓も削除も押せない');
    const id = hanchans()[0].id;
    await open(`#/session/${SID}/hanchan/${id}`);
    const lockedState = await page.evaluate(() => ({
      fieldset: document.querySelector('fieldset.hanchan-form').disabled,
      inputs: [...document.querySelectorAll('.hanchan-form input')].every((e) => e.matches(':disabled')),
      buttons: [...document.querySelectorAll('.hanchan-form button')].every((e) => e.matches(':disabled')),
      note: document.querySelector('.lock-note').offsetParent !== null,
    }));
    assert.deepEqual(lockedState, { fieldset: true, inputs: true, buttons: true, note: true });
    assert.equal(await visible('保存'), false);
    assert.equal(await visible('この半荘を削除'), false);
    assert.equal(await visible('修正する'), true);
    assert.equal(await page.$eval('.entry input', (e) => e.value), '+45', '点数は読める');

    step('   「修正する」で直せる。保存すると、また見るだけに戻る');
    await click('修正する');
    assert.equal(await page.$eval('fieldset.hanchan-form', (f) => f.disabled), false);
    assert.equal(await visible('この半荘を削除'), true);
    await fill(['+50', '7', '-18', '-39']);
    await click('保存');
    await page.waitForFunction((s) => location.hash === `#/session/${s}`, {}, SID);
    await synced();
    assert.equal(readSheet(gas, 'results').find((r) => r.id === `${id}:m_0`).pt, 50);
    await open(`#/session/${SID}/hanchan/${id}`);
    assert.equal(await page.$eval('fieldset.hanchan-form', (f) => f.disabled), true, 'また見るだけ');

    step('   削除も「修正する」の後だけ');
    await click('修正する');
    await click('この半荘を削除');
    await page.waitForFunction((s) => location.hash === `#/session/${s}`, {}, SID);
    await synced();
    assert.equal(hanchans().length, 0);
    assert.ok(dialogs.some((d) => d.includes('1 回目を削除しますか')));

    step('3. 素点入力の確認には、素点と pt・着順を出す');
    await open(`#/session/${SID}/hanchan/new`);
    await click('素点入力');
    await fill(['400', '326', '245', '29']);
    await click('保存');
    await page.waitForSelector('.confirm-sheet');
    const scoreSheet = await page.$eval('.confirm-sheet', (e) => e.innerText.replace(/\s+/g, ' '));
    assert.ok(scoreSheet.includes('40,000 点 →'), scoreSheet);
    assert.ok(/1着/.test(scoreSheet) && /4着/.test(scoreSheet), scoreSheet);
    await click('戻る');

    assert.deepEqual(errors, []);
    console.log('lock OK');
  } catch (err) {
    console.error('FAILED', err.message, `（画面：${FAILURE}）`);
    await page.screenshot({ path: FAILURE, fullPage: true }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close(); gs.close(); app.close();
  }
})();
