// 画面の通し確認：幅 375px の iPhone で、どの画面も横にはみ出さないこと（はみ出すと iPhone は画面全体を縮めて見せ、文字が小さくなる）。
// 10 人の対局・半荘なしの対局・長い名前・2 卓の名札を入れ、文字の大きさ「標準」「大」と明るい・暗い画面のすべてで、
// 全部の画面を開いて確かめる（カレンダーの 1 日の金額は 7 列のマスに収めるため小さめのまま。押すと下に大きく出る）。あわせて、入力欄の文字が 16px 以上（iPhone の自動拡大を防ぐ）で、補足の文字が小さすぎないことも見る
const path = require('path');
const os = require('os');
const assert = require('assert/strict');
const puppeteer = require('puppeteer-core');
const { createGas, serveGas, serveStatic } = require('./mock-gas.cjs');

const PROJECT = path.resolve(__dirname, '../..');
const EDGE = process.env.MJROKU_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ADMIN = 'テスト管理者の合言葉';
const FAILURE = path.join(os.tmpdir(), 'mjroku-e2e-failure.png');
const SHOTS = process.env.MJROKU_SHOTS; // 指定すると各画面のスクショを残す
const step = (s) => console.log('▶', s);
// Windows では閉じたブラウザの一時フォルダを消せずに後から失敗することがある（確認の中身とは関係ない）
process.on('unhandledRejection', (e) => { if (e?.code !== 'EPERM') throw e; });

// 作り物の名前。長い名前（全角 8 文字）も混ぜる
const NAMES = ['ハル', 'ナツ', 'アキ', 'フユ', 'ミナミカゼサン', 'ヤマ', 'カワ', 'モリ', 'ソラ', 'とてもながいなまえ'];

(async () => {
  const gas = createGas(path.join(PROJECT, 'gas/Code.gs'));
  gas.ctx.setupSheets();
  gas.prompts.push(ADMIN); gas.ctx.setAdminPasscode();
  const post = (body) => JSON.parse(gas.ctx.doPost({ postData: { contents: JSON.stringify({ ...body, passcode: ADMIN }) } }).body);
  const people = (sid, n) => NAMES.slice(0, n).map((_, i) => ({ id: `${sid}:m_${i}`, session_id: sid, member_id: `m_${i}`, col_order: i, chips: [3, -2, 0, 5, -4, 1, -3, 0, 2, -2][i] }));
  const plays = [['A', [0, 1, 2, 3], [45, 12, -18, -39]], ['B', [4, 5, 6, 7], [52, 8, -21, -39]], ['A', [0, 1, 8, 9], [-28.5, 36, 9.5, -17]], ['B', [4, 5, 6, 9], [-12, 41, 3, -32]]];
  const hanchans = (sid, list) => list.map(([table, who], k) => ({ id: `${sid}_h${k}`, session_id: sid, seq: k + 1, input_mode: 'pt', table_label: table || '' }));
  const results = (sid, list) => list.flatMap(([, who, pts], k) => who.map((m, i) => ({ id: `${sid}_h${k}:m_${m}`, hanchan_id: `${sid}_h${k}`, member_id: `m_${m}`, pt: pts[i], rank: [...pts].sort((a, b) => b - a).indexOf(pts[i]) + 1 })));
  const small = [[null, [0, 1, 2, 3], [45, 12, -18, -39]], [null, [0, 1, 2, 4], [-28, 36, 9, -17]]];
  const res = post({ action: 'save', records: {
    members: NAMES.map((name, i) => ({ id: `m_${i}`, name })),
    group_members: NAMES.map((_, i) => ({ id: `g_itsumo:m_${i}`, group_id: 'g_itsumo', member_id: `m_${i}` })),
    sessions: [
      { id: 's_ten', group_id: 'g_itsumo', date: '2026-12-26', title: '忘年会（2 卓・抜け番あり・長いタイトル）', rate: 50, chip_rate: 200, game_fee: 12340 },
      { id: 's_five', group_id: 'g_itsumo', date: '2026-12-19', title: '', rate: 50, chip_rate: 200, game_fee: 4450 },
      { id: 's_empty', group_id: 'g_itsumo', date: '2026-12-12', title: '', rate: 50, chip_rate: 200, game_fee: 10000 },
    ],
    participants: [...people('s_ten', 10), ...people('s_five', 5), ...people('s_empty', 10)],
    hanchans: [...hanchans('s_ten', plays), ...hanchans('s_five', small)],
    results: [...results('s_ten', plays), ...results('s_five', small)],
  } });
  assert.equal(res.ok, true, JSON.stringify(res));

  const routes = ['#/sessions', '#/summary', '#/home', '#/ranking', '#/members', '#/settings', '#/rules', '#/rule/r_standard',
    '#/admin', '#/admin/group/g_itsumo', '#/admin/carry', '#/admin/carry/m_4', '#/admin/import', '#/sessions/new',
    '#/session/s_ten', '#/session/s_ten/edit', '#/session/s_ten/hanchan/new', '#/session/s_ten/hanchan/s_ten_h2',
    '#/session/s_ten/chips', '#/session/s_ten/share', '#/session/s_five', '#/session/s_five/hanchan/new', '#/session/s_empty'];

  const gs = await serveGas(gas, 8790);
  const app = await serveStatic(path.join(PROJECT, 'app'), 8791);
  const browser = await puppeteer.launch({ executablePath: EDGE, headless: true });
  const page = await browser.newPage();
  await page.setViewport({ width: 375, height: 812, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  const problems = [];
  try {
    step('管理者で接続');
    await page.goto('http://localhost:8791/');
    await page.waitForFunction(() => location.hash === '#/settings' && document.querySelector('input[type=url]'));
    await page.type('input[type=text]', '入力係');
    await page.type('input[type=url]', 'http://localhost:8790/exec');
    await page.type('input[type=password]', ADMIN);
    await page.$eval('button::-p-text(保存して接続)', (b) => b.click());
    await page.waitForFunction(() => document.querySelector('.result')?.textContent.includes('に接続しました'));
    await page.waitForFunction(() => document.querySelector('#sync-status')?.textContent.includes('同期済'));

    // 文字の大きさの設定（「大」がある版だけ。localStorage に覚える）
    const sizes = await page.evaluate(() => (document.querySelector('[data-font-size]') ? ['standard', 'large'] : ['standard']));
    for (const dark of [false, true]) {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }]);
      for (const size of sizes) {
        step(`${dark ? '暗い' : '明るい'}画面・文字「${size === 'large' ? '大' : '標準'}」で ${routes.length} 画面`);
        await page.evaluate((s) => { localStorage.setItem('mjroku.fontSize', s); }, size);
        await page.reload();
        await page.waitForSelector('main');
        for (const hash of routes) {
          await page.evaluate((x) => { location.hash = x; }, hash);
          await page.waitForFunction((x) => location.hash === x && document.querySelector('main')?.children.length, {}, hash);
          await new Promise((r) => setTimeout(r, hash.endsWith('/share') ? 600 : 120));
          const r = await page.evaluate(() => {
            const vw = document.documentElement.clientWidth;
            // 横にスクロールしてよいのは表の枠（.table-wrap）の中だけ
            const wide = [...document.querySelectorAll('body *')]
              .filter((e) => !e.closest('.table-wrap') && e.getClientRects().length && e.getBoundingClientRect().right > vw + 1)
              .map((e) => `${e.tagName.toLowerCase()}.${String(e.className).split(' ')[0]}`);
            const px = (e) => parseFloat(getComputedStyle(e).fontSize);
            const smallInputs = [...document.querySelectorAll('input:not([type=checkbox]):not([type=file]), select, textarea')]
              .filter((e) => e.getClientRects().length && px(e) < 16).length;
            const tinyText = [...document.querySelectorAll('main *')]
              .filter((e) => e.childNodes.length && [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && e.getClientRects().length && !e.closest('svg, .cal-value') && px(e) < 13)
              .map((e) => `${String(e.className).split(' ')[0] || e.tagName.toLowerCase()}:${px(e).toFixed(1)}`);
            // 7 人以上の合計の表は、横にスクロールせずに全部の列が見えること（横長の表 .score だけはスクロールしてよい）
            const sumWide = [...document.querySelectorAll('.h-sum')].some((t) => t.closest('.table-wrap').scrollWidth > t.closest('.table-wrap').clientWidth + 1);
            if (sumWide) wide.push('table.h-sum（合計の表が横にスクロールする）');
            return { pageWide: document.documentElement.scrollWidth > vw, wide: [...new Set(wide)].slice(0, 5), smallInputs, tinyText: [...new Set(tinyText)].slice(0, 5) };
          });
          const where = `${dark ? '暗' : '明'}・${size}・${hash}`;
          if (r.pageWide || r.wide.length) problems.push(`${where}：横にはみ出す ${r.wide.join(' ')}`);
          if (r.smallInputs) problems.push(`${where}：16px 未満の入力欄 ${r.smallInputs} 個`);
          if (r.tinyText.length && sizes.length > 1) problems.push(`${where}：13px 未満の文字 ${r.tinyText.join(' ')}`);
          if (SHOTS && !dark) await page.screenshot({ path: path.join(SHOTS, `${size}-${hash.replace(/[#/]/g, '_')}.png`), fullPage: true });
        }
      }
    }
    assert.deepEqual(problems, []);
    assert.deepEqual(errors, []);
    console.log('layout OK');
  } catch (err) {
    console.error('FAILED', err.message.slice(0, 3000), `（画面：${FAILURE}）`);
    await page.screenshot({ path: FAILURE, fullPage: true }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close(); gs.close(); app.close();
  }
})();
