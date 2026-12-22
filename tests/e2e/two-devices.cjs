// 画面の通し確認：2 台の端末で A 卓・B 卓を分けて入れる日（10 人・途中参加・途中退出・圏外）。
//   1. 2 台が同時に入力画面を開いて保存しても、番号が重ならず、どちらの端末でも同じ順に見える
//   2. B 卓の端末が圏外の間に A 卓が進んでも、戻ったら B 卓の分が入れた順のまま後ろに付く
//   3. 途中から来た 2 人を対局の途中で足せる。計・収支は打った半荘だけで決まる
//   4. ゲーム代：個人の負担額が総額を超えると保存できない。総額 0 にすると全員 0 になる
const path = require('path');
const os = require('os');
const assert = require('assert/strict');
const puppeteer = require('puppeteer-core');
const { createGas, serveGas, serveStatic, readSheet } = require('./mock-gas.cjs');

const PROJECT = path.resolve(__dirname, '../..');
const EDGE = process.env.MJROKU_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ADMIN = 'テスト管理者の合言葉';
const MEMBER = 'テストの合言葉';
const FAILURE = path.join(os.tmpdir(), 'mjroku-e2e-failure.png');
const step = (s) => console.log('▶', s);
const SID = 's_two';

(async () => {
  const gas = createGas(path.join(PROJECT, 'gas/Code.gs'));
  gas.ctx.setupSheets();
  gas.prompts.push(ADMIN); gas.ctx.setAdminPasscode();
  gas.prompts.push(MEMBER); gas.ctx.setPasscode();
  const post = (body) => JSON.parse(gas.ctx.doPost({ postData: { contents: JSON.stringify({ ...body, passcode: ADMIN }) } }).body);
  const M = [...'ABCDEFGHIJ'].map((c) => `${c}さん`);
  // 最初にいるのは 8 人。I・J は後から来る
  assert.equal(post({ action: 'save', records: {
    members: M.map((name, i) => ({ id: `m_${i}`, name })),
    group_members: M.map((_, i) => ({ id: `g_itsumo:m_${i}`, group_id: 'g_itsumo', member_id: `m_${i}` })),
    sessions: [{ id: SID, group_id: 'g_itsumo', date: '2026-12-26', rate: 50, chip_rate: 200, game_fee: 10000 }],
    participants: M.slice(0, 8).map((_, i) => ({ id: `${SID}:m_${i}`, session_id: SID, member_id: `m_${i}`, col_order: i, chips: 0 })),
  } }).ok, true);

  const gs = await serveGas(gas, 8790);
  const app = await serveStatic(path.join(PROJECT, 'app'), 8791);
  const browser = await puppeteer.launch({ executablePath: EDGE, headless: true });
  const errors = [];

  // 端末 1 台分。保存データは端末ごとに別（ブラウザのコンテキストを分ける）
  async function device(name) {
    const page = await (await browser.createBrowserContext()).newPage();
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
    const dialogs = [];
    page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
    page.on('dialog', (d) => { dialogs.push(d.message()); d.accept(); });
    const waitText = (sel, part) => page.waitForFunction((s, p) => document.querySelector(s)?.textContent.includes(p), { timeout: 10000 }, sel, part);
    const open = async (hash, sel) => {
      await page.evaluate((x) => { location.hash = x; }, hash);
      await page.waitForFunction((x) => location.hash === x, {}, hash);
      await page.waitForSelector(sel);
    };
    const click = (text) => page.$$eval('main button', (bs, t) => bs.find((b) => b.textContent.trim() === t).click(), text);
    const d = {
      page, dialogs, waitText, open, click,
      synced: () => waitText('#sync-status', '同期済'),
      sync: async () => { // 電波の復帰と同じきっかけで読み直す
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await waitText('#sync-status', '同期済');
      },
      offline: (on) => page.setOfflineMode(on),
      openTable: async (label) => {
        await open(`#/session/${SID}/hanchan/new`, '.table-choice');
        await page.$$eval('.table-choice .chip', (bs, l) => bs.find((b) => b.textContent === l).click(), label);
      },
      playing: () => page.$$eval('.entry-wrap:not(.off) .entry-name', (els) => els.map((e) => e.textContent[0]).join('')),
      fill: async (want, pts) => {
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
      },
      // 新しい半荘は確認の画面で「確定する」を押す。チップ・ゲーム代の保存には確認の画面がない（confirm: false）
      save: async ({ confirm = true } = {}) => {
        await click('保存');
        if (!confirm) return page.waitForFunction((s) => location.hash === `#/session/${s}`, { timeout: 10000 }, SID);
        await page.waitForSelector('.confirm-sheet');
        await page.$eval('.confirm-sheet button.block:not(.secondary)', (b) => b.click()); // 確定する
        await page.waitForFunction((s) => location.hash === `#/session/${s}`, { timeout: 10000 }, SID);
      },
      // 10 人の対局は半荘ごとのカード（番号＋名札）と、全員の合計の表（半荘・計・チップ・収支。ゲーム代は行の data-fee）
      rows: () => page.$$eval('.h-card .h-no', (ns) => ns.map((x) => x.textContent)),
      foot: (label) => page.$$eval('.h-sum tbody tr', (trs, l) => trs.map((tr) => (l === 'ゲーム代' ? -Number(tr.dataset.fee)
        : Number(tr.querySelectorAll('td')[{ 計: 1, チップ: 2, 収支: 3 }[l]].textContent.replace(/[,+]/g, '')))), label),
    };
    await page.goto('http://localhost:8791/');
    await page.waitForFunction(() => location.hash === '#/settings' && document.querySelector('input[type=url]'));
    await page.type('input[type=text]', name);
    await page.type('input[type=url]', 'http://localhost:8790/exec');
    await page.type('input[type=password]', MEMBER);
    await page.$eval('button::-p-text(保存して接続)', (b) => b.click());
    await waitText('.result', 'に接続しました');
    return d;
  }
  const seqs = () => readSheet(gas, 'hanchans').filter((x) => !x.deleted).map((x) => x.seq).sort((a, b) => a - b);

  let one;
  let two;
  try {
    step('1. 2 台が同時に入力画面を開き、A 卓・B 卓をそれぞれ保存する');
    [one, two] = await Promise.all([device('端末 1'), device('端末 2')]);
    await one.openTable('A');
    await two.openTable('B'); // どちらの端末も、まだ半荘がないと思っている
    await one.fill('ABCD', [50, 10, -20, -40]);
    await two.fill('EFGH', [40, 20, -10, -50]);
    await one.save(); await one.synced();
    await two.save(); await two.synced();
    assert.deepEqual(seqs(), [1, 2], '番号が重ならない');
    await one.sync();
    assert.deepEqual(await one.rows(), ['1A', '2B']);
    assert.deepEqual(await two.rows(), ['1A', '2B'], 'どちらの端末でも同じ順');

    step('2. 端末 2 が圏外の間に、端末 1 が 2 回進む → 端末 2 の分は入れた順のまま後ろに付く');
    await two.offline(true);
    await two.openTable('B');
    assert.equal(await two.playing(), 'EFGH');
    await two.fill('EFGH', [30, 10, -10, -30]); await two.save();
    await two.openTable('B');
    await two.fill('EFGH', [25, 15, -5, -35]); await two.save();
    for (const pts of [[-30, 45, 5, -20], [15, 5, 20, -40]]) {
      await one.openTable('A');
      assert.equal(await one.playing(), 'ABCD', 'B 卓が間に入っても A 卓の 4 人のまま');
      await one.fill('ABCD', pts); await one.save(); await one.synced();
    }
    await two.offline(false);
    await two.sync();
    await one.sync();
    assert.deepEqual(seqs(), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(await one.rows(), ['1A', '2B', '3A', '4A', '5B', '6B']);
    assert.deepEqual(await two.rows(), await one.rows());
    const b = readSheet(gas, 'hanchans').filter((x) => x.table_label === 'B').sort((x, y) => x.seq - y.seq);
    assert.deepEqual(b.map((x) => readSheet(gas, 'results').find((r) => r.id === `${x.id}:m_4`).pt), [40, 30, 25], '同じ卓の中の順は入れた順');

    step('3. 途中から I・J が来る（対局情報で足す）。A・B は帰り、C・D が I・J と打つ');
    await one.open(`#/session/${SID}/edit`, '.picker .chip');
    for (const name of ['Iさん', 'Jさん']) await one.page.$$eval('.picker .chip', (bs, n) => bs.find((x) => x.textContent === n).click(), name);
    await one.click('保存');
    await one.page.waitForFunction((s) => location.hash === `#/session/${s}`, {}, SID);
    await one.synced();
    await one.openTable('A');
    await one.fill('CDIJ', [60, -5, -15, -40]); await one.save(); await one.synced();
    await two.sync();
    const want = { A: 35, B: 60, C: 65, D: -105, E: 95, F: 45, G: -25, H: -115, I: -15, J: -40 };
    for (const d of [one, two]) {
      assert.deepEqual(await d.foot('計'), Object.values(want));
      assert.deepEqual(await d.foot('収支'), Object.values(want).map((pt) => pt * 50 - 1000), 'ゲーム代 10,000 は 10 人で均等割り');
    }
    await one.openTable('A');
    assert.equal(await one.playing(), 'CDIJ', '次の A 卓は入れ替わった後の 4 人');

    step('4. 個人の負担額が総額を超えると保存できない');
    const feeInputs = () => one.page.$$('main .card:nth-of-type(2) input');
    const setFee = async (i, v) => (await feeInputs())[i].evaluate((e, x) => { e.value = x; e.dispatchEvent(new Event('input')); }, v);
    await one.open(`#/session/${SID}/chips`, '.entry input');
    await setFee(0, '12000');
    await one.click('保存');
    await one.page.waitForFunction(() => [...document.querySelectorAll('.total-line.ng')].some((e) => e.textContent.includes('12,000P が、総額 10,000P を超えています')));
    assert.ok(one.dialogs.at(-1).includes('超えています'), one.dialogs.at(-1));
    assert.equal(await one.page.evaluate(() => location.hash), `#/session/${SID}/chips`, '保存せずに画面に残る');
    await setFee(0, '500'); // 1 人だけ 500 にして保存（これはできる）
    await one.save({ confirm: false }); await one.synced();
    assert.equal((await one.foot('ゲーム代'))[0], -500);

    step('   500 を残したまま総額を 0 にするのも止める。消してからなら 0 にできて、全員 0 になる');
    const setTotal = async (v) => {
      await one.open(`#/session/${SID}/edit`, '.grid3 input');
      await (await one.page.$$('.grid3 input'))[2].evaluate((e, x) => { e.value = x; }, v);
      await one.click('保存');
    };
    await setTotal('0');
    assert.ok(one.dialogs.at(-1).includes('500P が、総額 0P を超えています'), one.dialogs.at(-1));
    await one.open(`#/session/${SID}/chips`, '.entry input');
    await setFee(0, '');
    await one.save({ confirm: false }); await one.synced();
    await setTotal('0');
    await one.page.waitForFunction((s) => location.hash === `#/session/${s}`, {}, SID);
    await one.synced();
    assert.ok((await one.foot('ゲーム代')).every((v) => v === 0));
    assert.deepEqual(await one.foot('収支'), Object.values(want).map((pt) => pt * 50));

    assert.deepEqual(errors, []);
    console.log('two-devices OK');
  } catch (err) {
    console.error('FAILED', err.message, `（画面：${FAILURE}）`);
    await one?.page.screenshot({ path: FAILURE, fullPage: true }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close(); gs.close(); app.close();
  }
})();
