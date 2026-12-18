/**
 * 麻雀録 GAS 窓口
 *
 * スプレッドシートに紐づけ、ウェブアプリとして公開する。
 *   実行ユーザー：自分　／　アクセスできるユーザー：全員
 *
 * API（詳細は docs/02_データ設計.md の 4 章）
 *   GET  ?action=ping                         疎通確認（合言葉不要）
 *   POST { action: 'load', passcode, group_id? }            合言葉のグループのデータを全部返す
 *   POST { action: 'save', passcode, group_id?, records }   { シート名: [行, …] } を id で上書き／追記する
 *   POST { action: 'save_group', passcode, group }          グループの追加・名前と設定の変更（管理者だけ）
 *   POST { action: 'set_group_passcode', passcode, group_id, new_passcode }  グループの合言葉の設定（管理者だけ）
 *   group_id は管理者がどのグループを見るかの指定。メンバーの合言葉では無視する（合言葉のグループに決まる）
 *
 * 役割（段階4。docs/05_次の作業メモ「権限の分け方」）
 *   member … グループの合言葉。そのグループのデータだけ読み書きできる。ルールの変更、メンバーの削除、
 *             削除した対局・メンバーの復元、本家からの繰り越しの入力はできない
 *   admin  … 管理者の合言葉（施主専用。1 つだけ）。全グループを選んで読み書きでき、グループと合言葉も管理できる
 *
 * スプレッドシートのメニュー「麻雀録」
 *   シートを準備           … シートと見出しを作る（何度実行しても良い。足りない列だけ足す）
 *   合言葉を設定           … グループの合言葉を入れる。シートにはハッシュだけを保存する
 *   管理者の合言葉を設定   … 管理者の合言葉を入れる。スクリプトのプロパティにハッシュだけを保存する
 *   片付けの候補を書き出す … テストで入れた対局・メンバーを探して、シート「片付け候補」に書く（何も消さない）
 *   片付けの候補を削除     … 「片付け候補」で選んだ対局・メンバーを、関係する行ごと消す（元に戻せない）
 */

// ---------------------------------------------------------------------------
// シートの定義（docs/02_データ設計.md と揃える）
// 型：s＝文字列（シートの書式は「書式なしテキスト」）、n＝数値、b＝真偽
// ---------------------------------------------------------------------------

const TABLES = {
  // min_games：グループ共通の設定「率のランキングの規定半荘数」（空なら 10）
  // cutover_date：本家からの切替日（"2026-11-07"。空なら繰り越しを使わない）
  groups: [['id', 's'], ['name', 's'], ['passcode_hash', 's'], ['min_games', 'n'], ['cutover_date', 's']],
  members: [['id', 's'], ['name', 's'], ['aliases', 's']],
  group_members: [['id', 's'], ['group_id', 's'], ['member_id', 's']],
  rules: [
    ['id', 's'], ['name', 's'], ['group_id', 's'], ['players', 'n'],
    ['start_points', 'n'], ['return_points', 'n'], ['uma', 's'], ['uma_oka', 'b'],
    ['rounding', 's'], ['tie_break', 's'], ['note', 's'],
  ],
  sessions: [
    ['id', 's'], ['group_id', 's'], ['date', 's'], ['title', 's'],
    ['rule_name', 's'], ['rule_snapshot', 's'], ['rate', 'n'], ['chip_rate', 'n'],
    ['game_fee', 'n'], ['memo', 's'], ['created_by', 's'], ['event_id', 's'],
  ],
  participants: [
    ['id', 's'], ['session_id', 's'], ['member_id', 's'],
    ['col_order', 'n'], ['chips', 'n'], ['fee_share', 'n'],
  ],
  // table_label：2 卓以上を並行して回す日の卓の名札（"A"、"B"…）。空なら 1 卓（今までどおり）
  hanchans: [['id', 's'], ['session_id', 's'], ['seq', 'n'], ['input_mode', 's'], ['table_label', 's']],
  results: [
    ['id', 's'], ['hanchan_id', 's'], ['member_id', 's'], ['seat', 'n'],
    ['raw_score', 'n'], ['pt', 'n'], ['rank', 'n'],
  ],
  // 本家からの繰り越し（切替日時点の本家「全件集計」の値）。id は "グループ ID:メンバー ID"
  carryovers: [
    ['id', 's'], ['group_id', 's'], ['member_id', 's'],
    ['pt', 'n'], ['chips', 'n'], ['subtotal', 'n'], ['balance', 'n'], ['games', 'n'], ['days', 'n'],
  ],
};
const COMMON_COLUMNS = [['created_at', 's'], ['updated_at', 's'], ['deleted', 'b']];

// アプリから書き込めるシート（groups は合言葉を含むので書かせない）
const WRITABLE = ['members', 'group_members', 'rules', 'sessions', 'participants', 'hanchans', 'results', 'carryovers'];

function columnsOf_(name) {
  return TABLES[name].concat(COMMON_COLUMNS);
}

function typesOf_(name) {
  const types = {};
  columnsOf_(name).forEach(([col, type]) => { types[col] = type; });
  return types;
}

// ---------------------------------------------------------------------------
// ウェブアプリの入口
// ---------------------------------------------------------------------------

function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) || 'ping';
  if (action === 'ping') {
    return json_({
      ok: true,
      app: 'mjroku',
      // 紐づいたスプレッドシートを開けているかの確認を兼ねる
      spreadsheet: SpreadsheetApp.getActiveSpreadsheet().getName(),
      time: new Date().toISOString(),
    });
  }
  return json_({ ok: false, error: 'unknown action: ' + action });
}

// アプリは Content-Type: text/plain で JSON を送る
// （application/json だとブラウザが事前確認（CORS preflight）を送り、GAS が応答できないため）
function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents);
    const auth = authenticate_(req.passcode, req.group_id);
    if (!auth) {
      Utilities.sleep(1000); // 総当たりを遅くする
      return json_({ ok: false, error: 'bad_passcode' });
    }
    if (req.action === 'load') {
      return json_(Object.assign({ ok: true }, load_(auth)));
    }
    if (req.action === 'save') {
      return json_({ ok: true, saved: save_(auth, req.records || {}), server_time: new Date().toISOString() });
    }
    if (req.action === 'save_group' || req.action === 'set_group_passcode') {
      if (auth.role !== 'admin') return json_({ ok: false, error: 'forbidden' });
      const group = req.action === 'save_group'
        ? saveGroup_(req.group || {})
        : setGroupPasscode_(req.group_id, req.new_passcode);
      return json_({ ok: true, group: publicGroup_(group), groups: listGroups_() });
    }
    return json_({ ok: false, error: 'unknown action: ' + req.action });
  } catch (err) {
    return json_({ ok: false, error: String((err && err.message) || err) });
  }
}

function json_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ---------------------------------------------------------------------------
// 合言葉
// ---------------------------------------------------------------------------

// 合言葉はグループ ID と組み合わせてハッシュにする（同じ合言葉でもグループごとに別の値になる）
function hash_(groupId, passcode) {
  const bytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256, groupId + ':' + passcode, Utilities.Charset.UTF_8);
  return bytes.map((b) => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
}

// 管理者の合言葉のハッシュを置くスクリプトのプロパティ。
// ハッシュはグループ ID の代わりに 'admin' と組み合わせる（グループ ID は g_ で始まるので重ならない）
const ADMIN_HASH_KEY = 'admin_passcode_hash';

// 合言葉を照合し、{ group, role } を返す。一致しなければ null。
//   管理者の合言葉なら role 'admin'。group は groupId で選んだグループ（なければ「いつもの」か最初のグループ）
//   グループの合言葉なら role 'member'。group は合言葉のグループで、groupId は無視する
// 判定は必ず GAS で行い、アプリの表示に頼らない（docs/05_次の作業メモ「権限の分け方」）
function authenticate_(passcode, groupId) {
  const code = String(passcode || '').trim();
  if (!code) return null;
  const groups = readTable_('groups').rows.filter((g) => !g.deleted);
  const adminHash = PropertiesService.getScriptProperties().getProperty(ADMIN_HASH_KEY);
  if (adminHash && adminHash === hash_('admin', code)) {
    const group = groups.find((g) => g.id === groupId) || groups.find((g) => g.id === 'g_itsumo') || groups[0];
    return group ? { group: group, role: 'admin' } : null;
  }
  const group = groups.find((g) => g.passcode_hash && g.passcode_hash === hash_(g.id, code));
  return group ? { group: group, role: 'member' } : null;
}

// 権限の判定。保存する 1 行ごとに呼ぶ（sheet：シート名、row：保存後の行、existing：上書きされる既存の行）。
// 管理者は何でもできる。メンバーには次を許さない：
//   ・ルールの追加・編集・削除（対局ごとの丸め・ウマの調整は対局の rule_snapshot に入るので、ここには来ない）
//   ・メンバーの削除
//   ・削除した対局・メンバーの復元
//   ・本家からの繰り越しの入力
// 参加者・成績の行は、対局の編集で外した人を戻すときに削除を取り消すことがあるので、復元を止めない
function authorize_(auth, sheet, row, existing) {
  if (auth.role === 'admin') return true;
  if (sheet === 'rules' || sheet === 'carryovers') return false;
  const wasDeleted = Boolean(existing && existing.deleted);
  if (sheet === 'members' && row.deleted && !wasDeleted) return false;
  if ((sheet === 'sessions' || sheet === 'members') && wasDeleted && !row.deleted) return false;
  return true;
}

// アプリに返すグループの形（passcode_hash は返さず、合言葉が設定済みかだけを返す）
function publicGroup_(g) {
  return {
    id: g.id, name: g.name, min_games: g.min_games == null ? null : g.min_games,
    cutover_date: g.cutover_date || '', has_passcode: Boolean(g.passcode_hash),
  };
}

function listGroups_() {
  return readTable_('groups').rows.filter((g) => !g.deleted).map(publicGroup_);
}

// ---------------------------------------------------------------------------
// 読み込み：合言葉のグループ G に関係する行だけを返す
// ---------------------------------------------------------------------------

function load_(auth) {
  const group = auth.group;
  const G = group.id;
  const t = {};
  const headers = {};
  WRITABLE.forEach((name) => {
    const table = readTableIfAny_(name);
    t[name] = table.rows;
    headers[name] = table.header;
  });

  const groupMembers = t.group_members.filter((r) => r.group_id === G);
  const memberIds = new Set(groupMembers.map((r) => r.member_id));
  const sessions = t.sessions.filter((r) => r.group_id === G);
  const sessionIds = new Set(sessions.map((r) => r.id));
  const hanchans = t.hanchans.filter((r) => sessionIds.has(r.session_id));
  const hanchanIds = new Set(hanchans.map((r) => r.id));

  return {
    group: publicGroup_(group),
    role: auth.role,
    // 管理者には切り替え先のグループの一覧を返す。メンバーには自分のグループしか見せない
    groups: auth.role === 'admin' ? listGroups_() : null,
    // シートが対応している機能。列がないまま保存すると値が黙って捨てられるので、アプリは true のときだけ卓の欄を出す
    features: { table_label: headers.hanchans.indexOf('table_label') >= 0 },
    data: {
      members: t.members.filter((r) => memberIds.has(r.id)),
      group_members: groupMembers,
      rules: t.rules.filter((r) => !r.group_id || r.group_id === G),
      sessions: sessions,
      participants: t.participants.filter((r) => sessionIds.has(r.session_id)),
      hanchans: hanchans,
      results: t.results.filter((r) => hanchanIds.has(r.hanchan_id)),
      carryovers: t.carryovers.filter((r) => r.group_id === G),
    },
    server_time: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// 保存：全行を検査してから書く（1 行でもグループ外があれば何も書かない）
// ---------------------------------------------------------------------------

function save_(auth, records) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000); // 同時に保存が来ても行が重ならないよう 1 件ずつ処理する
  try {
    const names = Object.keys(records);
    names.forEach((name) => {
      if (WRITABLE.indexOf(name) < 0) throw new Error('書き込めないシート: ' + name);
      if (!Array.isArray(records[name])) throw new Error('行の配列ではありません: ' + name);
    });

    const tables = {};
    WRITABLE.forEach((name) => { tables[name] = readTableIfAny_(name); });
    names.forEach((name) => {
      if (!tables[name].sheet) readTable_(name); // 書く先のシートがなければ「シートを準備」を促すエラーにする
    });

    // 一部の列だけ送られてくる（例：論理削除で id と deleted だけ）ことがあるので、
    // 既存の行に送られた値を重ねた「保存後の姿」で検査する
    const merged = {};
    names.forEach((name) => {
      merged[name] = records[name].map((row) => {
        if (!row || !row.id) throw new Error('id のない行: ' + name);
        return Object.assign({}, tables[name].byId[row.id] || {}, row);
      });
    });
    const belongs = ownership_(auth.group.id, tables, merged);

    // 保存後の行も、上書きされる既存の行も、どちらも G のものでなければならない。そのうえで権限を見る
    names.forEach((name) => {
      merged[name].forEach((row) => {
        if (!belongs(name, row)) throw new Error('グループ外のデータ: ' + name + ' ' + row.id);
        const existing = tables[name].byId[row.id];
        if (existing && !belongs(name, existing)) throw new Error('グループ外のデータ: ' + name + ' ' + row.id);
        if (!authorize_(auth, name, row, existing || null)) throw new Error('権限がありません: ' + name + ' ' + row.id);
      });
    });

    let count = 0;
    names.forEach((name) => {
      const rows = name === 'hanchans' ? assignSeq_(tables.hanchans, records.hanchans, merged.hanchans) : records[name];
      count += upsert_(tables[name], rows);
    });
    return count;
  } finally {
    lock.releaseLock();
  }
}

// 半荘の番号（seq）を決める。2 台以上の端末が別々の卓を同時に入れると、どちらも「今の最後 ＋ 1」を送ってくるため、
// 1 件ずつ処理される保存（LockService）の中で、対局ごとに重ならない番号にする。
//   ・新しい半荘：送られた番号が今の最後より大きければそのまま、そうでなければ最後 ＋ 1（＝届いた順に後ろへ付く）。
//     1 回の送信に複数あれば番号の小さい順に付けるので、圏外でまとめて入れた半荘も端末で入れた順のままになる
//   ・既にある半荘：番号を変えない。端末は自分が付けた古い番号を持ったまま再送・編集してくることがあるため
// merged は rows に既存の行を重ねたもの（並びは rows と同じ）。削除済みの半荘の番号も使い回さない
function assignSeq_(table, rows, merged) {
  const last = {};
  table.rows.forEach((r) => { last[r.session_id] = Math.max(last[r.session_id] || 0, Number(r.seq) || 0); });
  const assigned = {};
  merged.filter((r) => !table.byId[r.id])
    .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0))
    .forEach((r) => {
      if (assigned[r.id]) return;
      const max = last[r.session_id] || 0;
      assigned[r.id] = Number(r.seq) > max ? Number(r.seq) : max + 1;
      last[r.session_id] = assigned[r.id];
    });
  return rows.map((row) => {
    const existing = table.byId[row.id];
    return Object.assign({}, row, { seq: existing ? existing.seq : assigned[row.id] });
  });
}

// 行がグループ G に属するかを判定する関数を返す。
// 対局 → 参加者・半荘 → 成績 と親をたどって判定する。親は既存の行と今回送られた行の両方から探す
// （新しい対局を参加者・半荘と一緒に送ってきたときのため）。
function ownership_(G, tables, records) {
  const incoming = (name) => records[name] || [];
  const all = (name) => tables[name].rows.concat(incoming(name));

  const sessionIds = new Set(all('sessions').filter((r) => r.group_id === G).map((r) => r.id));
  const hanchanIds = new Set(all('hanchans').filter((r) => sessionIds.has(r.session_id)).map((r) => r.id));
  const memberIds = new Set(all('group_members').filter((r) => r.group_id === G).map((r) => r.member_id));

  return function (name, row) {
    switch (name) {
      case 'sessions':
      case 'group_members':
        return row.group_id === G;
      case 'rules':
        // 全グループ共通（group_id が空）か、このグループ限定のルール
        return !row.group_id || row.group_id === G;
      case 'participants':
      case 'hanchans':
        return sessionIds.has(row.session_id);
      case 'results':
        return hanchanIds.has(row.hanchan_id);
      case 'members':
        return memberIds.has(row.id);
      case 'carryovers':
        return row.group_id === G && memberIds.has(row.member_id);
      default:
        return false;
    }
  };
}

// ---------------------------------------------------------------------------
// シートの読み書き
// ---------------------------------------------------------------------------

function ss_() {
  return SpreadsheetApp.getActiveSpreadsheet();
}

// シートを読み、見出しの名前で列を対応づけた行オブジェクトにする。
// 列の並びは見出しで判断するので、施主がシート上で列を入れ替えても壊れない。
function readTable_(name) {
  const sheet = ss_().getSheetByName(name);
  if (!sheet) throw new Error('シート「' + name + '」がありません（メニュー「麻雀録 → シートを準備」を実行）');
  const values = sheet.getDataRange().getValues();
  const header = (values[0] || []).map(String);
  const types = typesOf_(name);
  const rows = [];
  const byId = {};
  const rowNumberById = {};
  const rawById = {};
  for (let r = 1; r < values.length; r++) {
    const obj = {};
    header.forEach((col, c) => {
      if (types[col]) obj[col] = fromCell_(values[r][c], types[col]);
    });
    if (!obj.id) continue; // 空行
    rows.push(obj);
    byId[obj.id] = obj;
    rowNumberById[obj.id] = r + 1;
    rawById[obj.id] = values[r];
  }
  return { name, sheet, header, types, rows, byId, rowNumberById, rawById };
}

// シートがまだなければ空の表を返す（新しい版で足したシートを、「シートを準備」の前でも読めるように）
function readTableIfAny_(name) {
  if (ss_().getSheetByName(name)) return readTable_(name);
  return { name, sheet: null, header: [], types: typesOf_(name), rows: [], byId: {}, rowNumberById: {}, rawById: {} };
}

function fromCell_(v, type) {
  if (type === 'n') return v === '' || v === null ? null : Number(v);
  if (type === 'b') return v === true || String(v).toUpperCase() === 'TRUE';
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  return v === null ? '' : String(v);
}

function toCell_(v, type) {
  if (type === 'n') {
    if (v === null || v === undefined || v === '') return '';
    const n = Number(v);
    if (!isFinite(n)) throw new Error('数値ではありません: ' + v);
    return n;
  }
  if (type === 'b') return v === true;
  const s = v === null || v === undefined ? '' : String(v);
  // "=" で始まる文字列は数式として実行されてしまうため、先頭に ' を付けて文字として保存する
  return s.charAt(0) === '=' ? "'" + s : s;
}

// rows を id で上書き／追記する。送られてこなかった列は既存の値を残す。
// シートに施主が手で足した列（定義にない列）も消さずに残す。
function upsert_(table, rows) {
  const now = new Date().toISOString();
  const { sheet, header, types } = table;

  // 同じ id が 1 回の送信に複数あれば最後のものを使う
  const latest = {};
  rows.forEach((row) => { latest[row.id] = row; });

  const appends = [];
  Object.keys(latest).forEach((id) => {
    const row = latest[id];
    const existing = table.byId[id];
    const merged = Object.assign({}, existing || {}, row);
    merged.created_at = (existing && existing.created_at) || row.created_at || now;
    merged.updated_at = row.updated_at || now;
    merged.deleted = merged.deleted === true;

    const raw = table.rawById[id];
    const cells = header.map((col, c) => (types[col] ? toCell_(merged[col], types[col]) : (raw ? raw[c] : '')));
    if (existing) {
      sheet.getRange(table.rowNumberById[id], 1, 1, header.length).setValues([cells]);
    } else {
      appends.push(cells);
    }
  });

  if (appends.length) {
    const start = sheet.getLastRow() + 1;
    const needed = start + appends.length - 1 - sheet.getMaxRows();
    if (needed > 0) sheet.insertRowsAfter(sheet.getMaxRows(), needed);
    // 書式を先に「書式なしテキスト」にしてから値を入れる（日付や ID が勝手に変換されないように）
    header.forEach((col, c) => {
      if (types[col] === 's') sheet.getRange(start, c + 1, appends.length, 1).setNumberFormat('@');
    });
    sheet.getRange(start, 1, appends.length, header.length).setValues(appends);
  }
  return Object.keys(latest).length;
}

// ---------------------------------------------------------------------------
// スプレッドシートのメニュー
// ---------------------------------------------------------------------------

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('麻雀録')
    .addItem('シートを準備', 'setupSheets')
    .addItem('合言葉を設定', 'setPasscode')
    .addItem('管理者の合言葉を設定', 'setAdminPasscode')
    .addSeparator()
    .addItem('片付けの候補を書き出す', 'listCleanup')
    .addItem('片付けの候補を削除', 'deleteCleanup')
    .addToUi();
}

// シートと見出しを作る。既にあれば足りない列だけ末尾に足す（既存の列とデータには触らない）
function setupSheets() {
  const ss = ss_();
  Object.keys(TABLES).forEach((name) => {
    const sheet = ss.getSheetByName(name) || ss.insertSheet(name);
    const lastCol = sheet.getLastColumn();
    const header = lastCol ? sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(String) : [];
    columnsOf_(name).forEach(([col]) => { if (header.indexOf(col) < 0) header.push(col); });

    if (header.length > sheet.getMaxColumns()) {
      sheet.insertColumnsAfter(sheet.getMaxColumns(), header.length - sheet.getMaxColumns());
    }
    sheet.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight('bold');
    sheet.setFrozenRows(1);

    const types = typesOf_(name);
    const bodyRows = sheet.getMaxRows() - 1;
    if (bodyRows > 0) {
      header.forEach((col, c) => {
        if (types[col] === 's') sheet.getRange(2, c + 1, bodyRows, 1).setNumberFormat('@');
      });
    }
  });

  // 最初からある空のシートを消す
  ['シート1', 'Sheet1'].forEach((n) => {
    const s = ss.getSheetByName(n);
    if (s && s.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(s);
  });

  // 初期データ：グループ「いつもの」と「いつものルール」
  const groups = readTable_('groups');
  if (!groups.byId.g_itsumo) upsert_(groups, [{ id: 'g_itsumo', name: 'いつもの', passcode_hash: '' }]);
  const rules = readTable_('rules');
  if (!rules.byId.r_standard) {
    upsert_(rules, [{
      id: 'r_standard', name: 'いつものルール', group_id: '', players: 4,
      start_points: 25000, return_points: 30000, uma: '20,10,-10,-20', uma_oka: true,
      rounding: 'round4', tie_break: 'seat', note: '標準。オカ +20 はトップ',
    }]);
  }

  const done = runMigrations_();
  SpreadsheetApp.getUi().alert('シートを準備しました。' + (done.length ? '\n\n' + done.join('\n') : ''));
}

// ---------------------------------------------------------------------------
// 一度だけ行うデータの移行
// 済んだものはスクリプトのプロパティに記録し、「シートを準備」を何度実行しても 2 回目以降は何もしない
// （施主があとで手で値を変えても、上書きしないため）
// ---------------------------------------------------------------------------

const MIGRATIONS = [
  ['2026-10-31_rules_uma_oka', function () {
    const rules = readTable_('rules');
    const col = rules.header.indexOf('uma_oka');
    const changes = [];
    rules.rows.forEach((r) => {
      const change = {};
      // 段階2で足した uma_oka 列。既存の行は空欄なので「あり」にする
      if (col >= 0 && rules.rawById[r.id][col] === '') change.uma_oka = true;
      // 仕様変更（2026-10-31）：「いつものルール」の端数処理は四捨五入
      if (r.id === 'r_standard' && r.rounding !== 'round4') change.rounding = 'round4';
      if (Object.keys(change).length) changes.push(Object.assign({ id: r.id }, change));
    });
    if (changes.length) upsert_(rules, changes);
    return '「いつものルール」を「四捨五入・ウマオカあり」にしました。';
  }],
  // 公式ルールのプリセット（2026-10-31 施主確認済み）。全グループ共通。
  // 同じ id か同じ名前のルールが既にあれば入れない（施主が先に作っていた場合に重ねない）
  ['2026-10-31_presets_mj_mleague', function () {
    const presets = [
      {
        id: 'r_mj_net', name: 'MJ（ネット）', group_id: '', players: 4,
        start_points: 25000, return_points: 30000, uma: '20,10,-10,-20', uma_oka: true,
        rounding: 'none', tie_break: 'seat',
        note: 'セガNET麻雀 MJ の四麻ルール（プレイヤーズサイト）。小数第 1 位まで、同点は起家に近い方が上',
      },
      {
        id: 'r_mleague', name: 'Mリーグ', group_id: '', players: 4,
        start_points: 25000, return_points: 30000, uma: '30,10,-10,-30', uma_oka: true,
        rounding: 'none', tie_break: 'split',
        note: '順位点 +50／+10／−10／−30（オカ込み）。同点は順位点を等分し、端数は起家に近い方',
      },
    ];
    const rules = readTable_('rules');
    const names = rules.rows.filter((r) => !r.deleted).map((r) => r.name);
    const adding = presets.filter((p) => !rules.byId[p.id] && names.indexOf(p.name) < 0);
    if (adding.length) upsert_(rules, adding);
    return adding.length
      ? 'ルール「' + adding.map((p) => p.name).join('」「') + '」を全グループ共通で入れました。'
      : 'ルール「MJ（ネット）」「Mリーグ」は既にあるので入れませんでした。';
  }],
];

// 未実行の移行を順に行い、行ったものの説明を返す
function runMigrations_() {
  const props = PropertiesService.getScriptProperties();
  const done = [];
  MIGRATIONS.forEach(([key, fn]) => {
    if (props.getProperty('migration:' + key)) return;
    done.push(fn());
    props.setProperty('migration:' + key, new Date().toISOString());
  });
  return done;
}

// 合言葉を設定する。シートには SHA-256 のハッシュだけを保存し、平文はどこにも残さない
function setPasscode() {
  const ui = SpreadsheetApp.getUi();
  const groups = readTable_('groups');
  const active = groups.rows.filter((g) => !g.deleted);
  if (!active.length) {
    ui.alert('グループがありません。先に「シートを準備」を実行してください。');
    return;
  }

  let group = active[0];
  if (active.length > 1) {
    const list = active.map((g) => g.id + '（' + g.name + '）').join('\n');
    const r1 = ui.prompt('合言葉を設定', '対象のグループ ID を入力してください。\n' + list, ui.ButtonSet.OK_CANCEL);
    if (r1.getSelectedButton() !== ui.Button.OK) return;
    group = active.find((g) => g.id === r1.getResponseText().trim());
    if (!group) {
      ui.alert('そのグループ ID は見つかりません。');
      return;
    }
  }

  const r2 = ui.prompt('合言葉を設定', '「' + group.name + '」の新しい合言葉（4 文字以上）', ui.ButtonSet.OK_CANCEL);
  if (r2.getSelectedButton() !== ui.Button.OK) return;
  const passcode = r2.getResponseText().trim();
  if (passcode.length < 4) {
    ui.alert('4 文字以上にしてください。');
    return;
  }
  const clash = passcodeClash_(passcode, group.id, false);
  if (clash) {
    ui.alert(clash);
    return;
  }

  upsert_(groups, [{ id: group.id, passcode_hash: hash_(group.id, passcode) }]);
  ui.alert('「' + group.name + '」の合言葉を設定しました。前の合言葉はもう使えません。');
}

// 合言葉がほかと重なっていれば理由を返す。重ならなければ null。
// 重なると、どのグループの人か（管理者か）を判別できなくなるため
//   exceptGroupId … 合言葉を変えようとしているグループ（そのグループの前の合言葉とは重なって良い）
//   forAdmin      … 管理者の合言葉を変えようとしているとき true
function passcodeClash_(passcode, exceptGroupId, forAdmin) {
  const groups = readTable_('groups').rows.filter((g) => !g.deleted);
  if (groups.some((g) => g.id !== exceptGroupId && g.passcode_hash && g.passcode_hash === hash_(g.id, passcode))) {
    return '他のグループと同じ合言葉は使えません。';
  }
  const adminHash = PropertiesService.getScriptProperties().getProperty(ADMIN_HASH_KEY);
  if (!forAdmin && adminHash && adminHash === hash_('admin', passcode)) return '管理者の合言葉と同じものは使えません。';
  return null;
}

// 管理者の合言葉を設定する（施主専用。スプレッドシートのメニューからだけ設定できる）。
// スクリプトのプロパティにハッシュだけを保存し、平文はどこにも残さない
function setAdminPasscode() {
  const ui = SpreadsheetApp.getUi();
  const r = ui.prompt('管理者の合言葉を設定',
    '管理者（施主専用）の合言葉（8 文字以上）。グループの合言葉とは別のものにしてください。', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  const passcode = r.getResponseText().trim();
  if (passcode.length < 8) {
    ui.alert('8 文字以上にしてください。');
    return;
  }
  const clash = passcodeClash_(passcode, null, true);
  if (clash) {
    ui.alert(clash);
    return;
  }
  PropertiesService.getScriptProperties().setProperty(ADMIN_HASH_KEY, hash_('admin', passcode));
  ui.alert('管理者の合言葉を設定しました。前の管理者の合言葉はもう使えません。');
}

// ---------------------------------------------------------------------------
// グループの管理（管理者だけ。doPost で役割を確かめてから呼ぶ）
// ---------------------------------------------------------------------------

// グループの追加（id なし）と、名前・設定の変更（id あり）。保存後のグループの行を返す
//   group … { id?, name, min_games? }。min_games が空なら規定値（アプリ側で 10）
function saveGroup_(group) {
  const name = String(group.name || '').trim();
  if (!name) throw new Error('グループの名前がありません');
  const raw = group.min_games;
  const minGames = raw === '' || raw === undefined || raw === null ? null : Number(raw);
  if (minGames !== null && !(Number.isInteger(minGames) && minGames >= 0)) {
    throw new Error('規定半荘数は 0 以上の整数にしてください');
  }
  // 切替日は送られてきたときだけ変える（空にすると繰り越しを使わない）
  const hasCutover = group.cutover_date !== undefined;
  const cutover = hasCutover ? String(group.cutover_date || '').trim() : '';
  if (cutover && !/^\d{4}-\d{2}-\d{2}$/.test(cutover)) throw new Error('切替日は 2026-11-07 の形にしてください');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const groups = readTable_('groups');
    // 段階4で足した列。シートが古いままだと黙って捨てられるので、先に知らせる
    if (groups.header.indexOf('min_games') < 0) throw new Error('groups シートに min_games 列がありません（メニュー「麻雀録 → シートを準備」を実行）');
    if (hasCutover && groups.header.indexOf('cutover_date') < 0) throw new Error('groups シートに cutover_date 列がありません（メニュー「麻雀録 → シートを準備」を実行）');
    if (group.id && (!groups.byId[group.id] || groups.byId[group.id].deleted)) throw new Error('グループがありません: ' + group.id);
    const id = group.id || newGroupId_();
    if (groups.rows.some((g) => !g.deleted && g.id !== id && g.name === name)) throw new Error('同じ名前のグループがあります: ' + name);
    const row = { id: id, name: name, min_games: minGames };
    if (hasCutover) row.cutover_date = cutover;
    upsert_(groups, [row]);
    return readTable_('groups').byId[id];
  } finally {
    lock.releaseLock();
  }
}

// グループの合言葉を設定する。メニューの「合言葉を設定」と同じ決まり（4 文字以上、ほかと重ならない）
function setGroupPasscode_(groupId, newPasscode) {
  const passcode = String(newPasscode || '').trim();
  if (passcode.length < 4) throw new Error('合言葉は 4 文字以上にしてください');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const groups = readTable_('groups');
    const group = groups.byId[groupId];
    if (!group || group.deleted) throw new Error('グループがありません: ' + groupId);
    const clash = passcodeClash_(passcode, groupId, false);
    if (clash) throw new Error(clash);
    upsert_(groups, [{ id: groupId, passcode_hash: hash_(groupId, passcode) }]);
    return readTable_('groups').byId[groupId];
  } finally {
    lock.releaseLock();
  }
}

// グループの ID：g_ ＋ 英小文字・数字 10 桁（アプリの newId と同じ形）
function newGroupId_() {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = 'g_';
  for (let i = 0; i < 10; i++) id += chars.charAt(Math.floor(Math.random() * chars.length));
  return id;
}

// ---------------------------------------------------------------------------
// テストデータの片付け（メニュー。2026-11-01、本家からの取り込みの前に 1 回だけ使う）
//   1.「片付けの候補を書き出す」… 日付と名前で候補を探し、シート「片付け候補」に書く。何も消さない
//   2. 施主が「片付け候補」を見て、残すものの「消す」のチェックを外す
//   3.「片付けの候補を削除」… チェックの付いた対局・メンバーを、関係する行ごと物理的に消す
// 対局を消すときは、その参加者・半荘・成績も消す。メンバーを消すときは、その所属と繰り越しも消す。
// 候補外の対局に出ているメンバーは消さない（成績が壊れるため）。アプリの論理削除と違い元に戻せないので、
// 先にスプレッドシートを丸ごとコピーしてバックアップを取ること
// ---------------------------------------------------------------------------

const CLEANUP_SHEET = '片付け候補';

function cleanupTables_() {
  const t = {};
  ['groups'].concat(WRITABLE).forEach((name) => { t[name] = readTableIfAny_(name); });
  return t;
}

// 対局・メンバーから、一緒に消す行を集める。{ シート名: Set(id) }
function cleanupTargets_(t, sessionIds, memberIds) {
  const out = {};
  WRITABLE.forEach((name) => { out[name] = new Set(); });
  sessionIds.forEach((id) => out.sessions.add(id));
  t.participants.rows.filter((r) => out.sessions.has(r.session_id)).forEach((r) => out.participants.add(r.id));
  t.hanchans.rows.filter((r) => out.sessions.has(r.session_id)).forEach((r) => out.hanchans.add(r.id));
  t.results.rows.filter((r) => out.hanchans.has(r.hanchan_id)).forEach((r) => out.results.add(r.id));
  memberIds.forEach((id) => out.members.add(id));
  t.group_members.rows.filter((r) => out.members.has(r.member_id)).forEach((r) => out.group_members.add(r.id));
  t.carryovers.rows.filter((r) => out.members.has(r.member_id)).forEach((r) => out.carryovers.add(r.id));
  return out;
}

// 消す対局のほかに、そのメンバーが出ている対局の日付（あれば、そのメンバーは消さない）
function otherAppearances_(t, memberId, sessionIds) {
  const hanchanSession = {};
  t.hanchans.rows.forEach((h) => { hanchanSession[h.id] = h.session_id; });
  const ids = t.participants.rows.filter((p) => p.member_id === memberId).map((p) => p.session_id)
    .concat(t.results.rows.filter((r) => r.member_id === memberId).map((r) => hanchanSession[r.hanchan_id]))
    .filter((id) => !sessionIds.has(id));
  const dates = {};
  ids.forEach((id) => { dates[t.sessions.byId[id] ? t.sessions.byId[id].date : '?'] = true; });
  return Object.keys(dates).sort();
}

function countText_(targets) {
  return WRITABLE.filter((n) => targets[n].size).map((n) => n + ' ' + targets[n].size + ' 行').join('、') || 'なし';
}

function listCleanup() {
  const ui = SpreadsheetApp.getUi();
  const ask = (text, fallback) => {
    const r = ui.prompt('片付けの候補', text + '\n空欄なら：' + fallback, ui.ButtonSet.OK_CANCEL);
    if (r.getSelectedButton() !== ui.Button.OK) return null;
    const v = r.getResponseText().trim() || fallback;
    return v.split(/[,、\s]+/).map((x) => x.trim()).filter(Boolean);
  };
  const dates = ask('消す対局の日付（YYYY-MM-DD、カンマ区切り）', '2026-10-29,2026-10-31');
  if (!dates) return;
  const names = ask('消すメンバーの名前（カンマ区切り。完全一致）', '木村,あ,い,う,え,お');
  if (!names) return;

  const t = cleanupTables_();
  const memberName = (id) => (t.members.byId[id] ? t.members.byId[id].name : id);
  const groupName = (id) => (t.groups.byId[id] ? t.groups.byId[id].name : id);
  const sessions = t.sessions.rows.filter((s) => dates.indexOf(s.date) >= 0);
  const sessionIds = new Set(sessions.map((s) => s.id));
  const rows = [['消す', 'シート', 'id', '内容']];

  sessions.forEach((s) => {
    const people = t.participants.rows.filter((p) => p.session_id === s.id && !p.deleted)
      .sort((a, b) => a.col_order - b.col_order).map((p) => memberName(p.member_id));
    const hanchans = t.hanchans.rows.filter((h) => h.session_id === s.id && !h.deleted).length;
    rows.push([true, 'sessions', s.id, [s.date, groupName(s.group_id), s.title || '（対局名なし）',
      '参加：' + people.join('・'), hanchans + ' 半荘', '作成：' + (s.created_by || '—'),
      s.deleted ? 'アプリで削除済み' : ''].filter(Boolean).join('／')]);
  });

  const notFound = [];
  let memberCount = 0;
  names.forEach((name) => {
    const found = t.members.rows.filter((m) => m.name === name);
    if (!found.length) notFound.push(name);
    found.forEach((m) => {
      memberCount += 1;
      const others = otherAppearances_(t, m.id, sessionIds);
      const groups = t.group_members.rows.filter((g) => g.member_id === m.id).map((g) => groupName(g.group_id));
      rows.push([others.length === 0, 'members', m.id, [m.name, '所属：' + (groups.join('・') || 'なし'),
        others.length ? '消さない：候補外の対局（' + others.join('・') + '）に出ている' : '候補の対局にだけ出ている（または出ていない）',
        m.deleted ? 'アプリで削除済み' : ''].filter(Boolean).join('／')]);
    });
  });

  const ss = ss_();
  const old = ss.getSheetByName(CLEANUP_SHEET);
  if (old) ss.deleteSheet(old);
  const sheet = ss.insertSheet(CLEANUP_SHEET);
  sheet.getRange(1, 1, rows.length, 4).setValues(rows);
  if (rows.length > 1) sheet.getRange(2, 1, rows.length - 1, 1).insertCheckboxes();
  sheet.setFrozenRows(1);

  const targets = cleanupTargets_(t, sessionIds, rows.slice(1).filter((r) => r[1] === 'members' && r[0]).map((r) => r[2]));
  ui.alert('片付けの候補',
    '対局 ' + sessions.length + ' 件、メンバー ' + memberCount + ' 人をシート「' + CLEANUP_SHEET + '」に書きました。\n'
    + 'チェックのとおりに消すと消える行：' + countText_(targets) + '\n'
    + (notFound.length ? '見つからなかった名前：' + notFound.join('、') + '\n' : '')
    + 'まだ何も消していません。残すもののチェックを外してから「片付けの候補を削除」を実行してください。',
    ui.ButtonSet.OK);
}

function deleteCleanup() {
  const ui = SpreadsheetApp.getUi();
  const sheet = ss_().getSheetByName(CLEANUP_SHEET);
  if (!sheet) {
    ui.alert('先に「片付けの候補を書き出す」を実行してください。');
    return;
  }
  const lock = LockService.getScriptLock();
  lock.waitLock(20000); // アプリからの保存と重ならないように
  try {
    const t = cleanupTables_();
    const picked = sheet.getDataRange().getValues().slice(1).filter((r) => r[0] === true);
    const sessionIds = new Set(picked.filter((r) => r[1] === 'sessions').map((r) => String(r[2])));
    // 書き出した後で別の対局に出るようになったメンバーや、チェックを外した対局に出ているメンバーは消さない
    const skipped = [];
    const memberIds = picked.filter((r) => r[1] === 'members').map((r) => String(r[2])).filter((id) => {
      const ok = otherAppearances_(t, id, sessionIds).length === 0;
      if (!ok) skipped.push(t.members.byId[id] ? t.members.byId[id].name : id);
      return ok;
    });
    const targets = cleanupTargets_(t, sessionIds, memberIds);
    const total = WRITABLE.reduce((n, name) => n + targets[name].size, 0);
    if (!total) {
      ui.alert('消すものがありません。');
      return;
    }
    const answer = ui.alert('片付けの候補を削除',
      '次の行をスプレッドシートから消します。元に戻せません（バックアップのコピーは取りましたか）。\n' + countText_(targets)
      + (skipped.length ? '\nほかの対局に出ているので消さないメンバー：' + skipped.join('、') : ''),
      ui.ButtonSet.OK_CANCEL);
    if (answer !== ui.Button.OK) return;

    WRITABLE.forEach((name) => {
      const table = t[name];
      if (!table.sheet) return;
      // 下の行から消す（上から消すと、後の行番号がずれる）
      Array.from(targets[name]).map((id) => table.rowNumberById[id]).filter(Boolean)
        .sort((a, b) => b - a).forEach((row) => table.sheet.deleteRow(row));
    });
    ss_().deleteSheet(sheet);
    ui.alert('片付けの候補を削除', '消しました：' + countText_(targets) + '\nアプリは次の同期で反映されます。', ui.ButtonSet.OK);
  } finally {
    lock.releaseLock();
  }
}
