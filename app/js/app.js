// 麻雀録 アプリの入口：画面の切り替え（#/… のハッシュで決める）と同期のきっかけづくり
import { Store } from './store.js';
import * as api from './api.js';
import { getConfig, setConfig, isConfigured, getKeys, setKeys, keyEntry, mergeKey, groupChoices, loadSiteConfig } from './config.js';
import { h } from './util.js';
import { sessionsView, sessionFormView, summaryView } from './views/sessions.js';
import { sessionView, hanchanView, chipsView, shareView } from './views/session.js';
import { membersView } from './views/members.js';
import { settingsView } from './views/settings.js';
import { rulesView, ruleEditView } from './views/rules.js';
import { homeView } from './views/home.js';
import { rankingView } from './views/ranking.js';
import { setupUpdates } from './update.js';
import { adminView, adminGroupView } from './views/admin.js';
import { carryListView, carryEditView } from './views/carry.js';
import { importView } from './views/import.js';

// sw.js の CACHE_VERSION と揃えて上げる
const APP_VERSION = '1.1.0';

const store = new Store({
  api,
  getConfig,
  choices: () => groupChoices(getKeys()),
  // 接続できたら、その合言葉で開けるグループと、表示中のグループを覚える
  remember: (config, res) => {
    setKeys(mergeKey(getKeys(), keyEntry(config.passcode, res)));
    setConfig({ groupId: res.group.id });
  },
});

const ctx = {
  store,
  version: APP_VERSION,
  go: (hash) => { location.hash = hash; },
  // フォームの保存後など、戻るでフォームに戻らないよう履歴を置き換える
  replace: (hash) => { location.replace(hash); },
  refresh: () => render(),
  switchGroup: (groupId) => switchGroup(groupId),
  notFound: () => ({
    title: '見つかりません',
    back: '#/sessions',
    live: true,
    body: h('p', { class: 'empty' }, '削除されたか、まだ同期されていません。'),
  }),
};

// [ハッシュの形, 画面, 下のタブ]
const routes = [
  [/^#\/home$/, () => homeView(ctx), 'home'],
  [/^#\/ranking$/, () => rankingView(ctx), 'ranking'],
  [/^#\/sessions\/new$/, () => sessionFormView(ctx, null), 'sessions'],
  [/^#\/session\/([^/]+)\/edit$/, (m) => sessionFormView(ctx, m[1]), 'sessions'],
  [/^#\/session\/([^/]+)\/hanchan\/([^/]+)$/, (m) => hanchanView(ctx, m[1], m[2]), 'sessions'],
  [/^#\/session\/([^/]+)\/chips$/, (m) => chipsView(ctx, m[1]), 'sessions'],
  [/^#\/session\/([^/]+)\/share$/, (m) => shareView(ctx, m[1]), 'sessions'],
  [/^#\/summary$/, () => summaryView(ctx), 'sessions'],
  [/^#\/session\/([^/]+)$/, (m) => sessionView(ctx, m[1]), 'sessions'],
  [/^#\/members$/, () => membersView(ctx), 'members'],
  [/^#\/settings$/, () => settingsView(ctx), 'settings'],
  [/^#\/rules$/, () => rulesView(ctx), 'settings'],
  [/^#\/rule\/([^/]+)$/, (m) => ruleEditView(ctx, m[1]), 'settings'],
  [/^#\/admin$/, () => adminView(ctx), 'settings'],
  [/^#\/admin\/group\/([^/]+)$/, (m) => adminGroupView(ctx, m[1]), 'settings'],
  [/^#\/admin\/carry$/, () => carryListView(ctx), 'settings'],
  [/^#\/admin\/import$/, () => importView(ctx), 'settings'],
  [/^#\/admin\/carry\/([^/]+)$/, (m) => carryEditView(ctx, m[1]), 'settings'],
  [/^/, () => sessionsView(ctx), 'sessions'],
];

const main = document.getElementById('main');
const titleEl = document.getElementById('title');
const backEl = document.getElementById('back');
const syncEl = document.getElementById('sync-status');
const switchEl = document.getElementById('group-switch');

// 画面は { title, body, back?, live?, update? } を返す。
//   live   … データが変わったら作り直して良い画面（入力欄のない一覧など）
//   update … 作り直さずに一部だけ最新にする関数（入力中の内容を消さないため）
//   poll   … 開いている間、送信待ちがなくても 1 分ごとに読み直す画面（2 卓の日の対局画面）
let current = null;
let currentTab = 'sessions';

// onlyIfChanged：作り直した結果が今の画面と同じなら差し替えない（タップ中のボタンを消さないため）
function render({ onlyIfChanged = false } = {}) {
  const hash = location.hash || '#/sessions';
  for (const [pattern, view, tab] of routes) {
    const m = hash.match(pattern);
    if (!m) continue;
    const next = view(m);
    if (onlyIfChanged && current && next.body.outerHTML === current.body.outerHTML) break;
    current = next;
    main.replaceChildren(current.body);
    titleEl.textContent = current.title;
    backEl.hidden = !current.back;
    backEl.onclick = () => ctx.go(current.back);
    currentTab = tab;
    for (const a of document.querySelectorAll('.tabbar a')) a.classList.toggle('active', a.dataset.tab === tab);
    break;
  }
  renderSyncStatus();
}

function renderSyncStatus() {
  renderGroupSwitch();
  const pending = store.totalPending(); // 表示中でないグループの送信待ちも数える
  // 帯が緑なので、正常時は色を付けず、問題があるときだけ赤くする
  let text = '同期済';
  let cls = '';
  if (!isConfigured()) [text, cls] = ['未設定', 'ng'];
  else if (store.syncing) [text, cls] = ['同期中…', ''];
  else if (pending > 0) [text, cls] = [`送信待ち ${pending}`, store.error ? 'ng' : ''];
  else if (store.error) [text, cls] = ['同期エラー', 'ng'];
  syncEl.textContent = text;
  syncEl.className = `sync ${cls}`;
}

// 切り替えの一覧は、中身が変わったときだけ作り直す（選んでいる最中に閉じないように）
let switchShown = '';
function renderGroupSwitch() {
  const choices = groupChoices(getKeys());
  const active = getConfig().groupId;
  const shown = JSON.stringify([choices.map((c) => [c.groupId, c.name]), active]);
  if (shown === switchShown) return;
  switchShown = shown;
  switchEl.hidden = choices.length < 2;
  switchEl.replaceChildren(...choices.map((c) => h('option', { value: c.groupId, selected: c.groupId === active }, c.name)));
}

// 一覧の画面は切り替えた先のグループでそのまま見せる。
// 対局の中や入力中の画面は前のグループのものなので、そのタブの一覧に戻す
const KEEP_ON_SWITCH = /^#\/(home|ranking|sessions|summary|members|settings|rules|admin|admin\/carry)$/;

function switchGroup(groupId) {
  const choice = groupChoices(getKeys()).find((c) => c.groupId === groupId);
  const config = getConfig();
  if (!choice || (choice.passcode === config.passcode && groupId === config.groupId)) return Promise.resolve();
  setConfig({ passcode: choice.passcode, groupId });
  const done = store.switchTo(); // ここで 'data' が出て、live・update のある画面は最新になる
  if (!KEEP_ON_SWITCH.test(location.hash)) ctx.go(`#/${currentTab}`);
  else if (!current?.live && !current?.update) render();
  // 初めて開くグループは、読み込みが終わってから中身が出る
  return done.then(() => {
    if (KEEP_ON_SWITCH.test(location.hash) && !current?.live && !current?.update) render();
  });
}
switchEl.addEventListener('change', () => switchGroup(switchEl.value));

store.subscribe((kind) => {
  if (kind === 'data' && current?.live) {
    render({ onlyIfChanged: true });
  } else {
    current?.update?.();
    renderSyncStatus();
  }
});

window.addEventListener('hashchange', () => {
  render();
  window.scrollTo(0, 0);
});

// 入力中（キーボードが出ている間）は、下のタブと「更新」の帯を隠し、入力欄を見える範囲の真ん中に寄せる。
// iPhone ではキーボードが出ると、画面下に固定したタブ・帯がキーボードのすぐ上に来て、入力欄を覆うため
const isField = (el) => Boolean(el?.matches?.('main input:not([type=checkbox]):not([type=file]), main textarea'));
const centerField = () => {
  const el = document.activeElement;
  if (isField(el)) el.scrollIntoView({ block: 'center' });
};
document.addEventListener('focusin', (e) => {
  if (!isField(e.target)) return;
  document.body.classList.add('typing');
  setTimeout(centerField, 300); // キーボードが出きってから
});
document.addEventListener('focusout', () => {
  // 次の入力欄へ移るときは隠したまま（すぐ focusin が来る）
  setTimeout(() => {
    if (!isField(document.activeElement)) document.body.classList.remove('typing');
  }, 100);
});
// キーボードの高さが変わったとき（候補の段が出る・消えるなど）も寄せ直す
window.visualViewport?.addEventListener('resize', centerField);

// 同期のきっかけ：起動時、電波の復帰、アプリに戻ったとき、送信待ちがある間の定期再送、2 卓の日の対局画面の定期読み直し
window.addEventListener('online', () => store.sync());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') store.sync();
});
setInterval(() => {
  if (store.totalPending() > 0 || (current?.poll && document.visibilityState === 'visible')) store.sync();
}, 60000);

// 配布元が決めた接続先があれば先に読む（Cloudflare Pages の版。手元で動かすときは無いので、設定画面で URL を入れる）
await loadSiteConfig();
if (!isConfigured() && !location.hash) location.hash = '#/settings';
render();
store.sync();

// 新しい版の確認と「更新」の帯（Service Worker の登録もここで行う）
const updates = setupUpdates({
  version: APP_VERSION,
  banner: document.getElementById('update-banner'),
  text: document.getElementById('update-text'),
  button: document.getElementById('update-button'),
});
ctx.checkUpdate = updates.check;
