// 端末のデータ置き場と同期。
//
// 考え方
//   server … 最後に GAS から読み込んだデータ（シートと同じ形の行を id で引ける形にしたもの）
//   outbox … 端末で変更して、まだ GAS に届いていない行（送信待ち）
//   画面に見せるのは server に outbox を重ねたもの。電波がなくても入力した内容がすぐ見える。
//
// 同期の順番：outbox を save で送る → 成功した行を outbox から外す → load で server を最新にする。
// 失敗したら outbox はそのまま残し、次の機会（電波の復帰、アプリを開き直したとき、一定間隔）に再送する。
//
// server と outbox はグループごとに分けて端末に置く。グループを切り替えても入力が混ざらず、
// 表示中でないグループの送信待ちも、同期のたびにそのグループの合言葉で送る。

// 率のランキングの規定半荘数の初期値（グループの設定が空のとき）
export const DEFAULT_MIN_GAMES = 10;

export const SHEETS = ['members', 'group_members', 'rules', 'sessions', 'participants', 'hanchans', 'results', 'carryovers'];

export function emptyTables() {
  return Object.fromEntries(SHEETS.map((s) => [s, {}]));
}

// GAS の load の data（シートごとの行の配列）を、シートごとに id → 行 の形にする
export function indexRows(data) {
  const out = emptyTables();
  for (const sheet of SHEETS) {
    for (const row of data[sheet] || []) out[sheet][row.id] = row;
  }
  return out;
}

// server に outbox を重ねた表を作る（元のオブジェクトは変えない）
export function overlay(server, outbox) {
  const out = emptyTables();
  for (const sheet of SHEETS) {
    out[sheet] = { ...server[sheet] };
    for (const [id, row] of Object.entries(outbox[sheet] || {})) {
      out[sheet][id] = { ...(out[sheet][id] || {}), ...row };
    }
  }
  return out;
}

// outbox に行を積む。同じ id がまだ送られていなければ、変更を重ねて 1 行にまとめる
export function addToOutbox(outbox, sheet, row) {
  outbox[sheet] = outbox[sheet] || {};
  outbox[sheet][row.id] = { ...(outbox[sheet][row.id] || {}), ...row };
}

export function countOutbox(outbox) {
  return SHEETS.reduce((n, s) => n + Object.keys(outbox[s] || {}).length, 0);
}

// シートにもう無い行への送信待ちを外し、外した件数を返す（outbox を書き換える）。server は load したばかりのもの。
//   ・端末で新しく作った行でない（created_at がない＝既存の行への変更）のに、シートに無い行
//     … シート側で行ごと消された行への変更。送っても GAS が受け付けない
//   ・親（参加者・半荘 → 対局、成績 → 半荘）がシートにも送信待ちにも無い行
// これらが残ると、送信のたびに GAS に断られ、ほかの変更も届かなくなる
export function pruneOrphans(server, outbox) {
  let removed = 0;
  const drop = (sheet, id) => { delete outbox[sheet][id]; removed += 1; };
  const has = (sheet, id) => Boolean(server[sheet]?.[id] || outbox[sheet]?.[id]);
  for (const sheet of SHEETS) {
    for (const [id, row] of Object.entries(outbox[sheet] || {})) {
      if (!row.created_at && !server[sheet]?.[id]) drop(sheet, id);
    }
  }
  const parentOf = { participants: ['sessions', 'session_id'], hanchans: ['sessions', 'session_id'], results: ['hanchans', 'hanchan_id'] };
  for (const sheet of ['participants', 'hanchans', 'results']) {
    const [parent, key] = parentOf[sheet];
    for (const [id, row] of Object.entries(outbox[sheet] || {})) {
      const parentId = row[key] ?? server[sheet]?.[id]?.[key];
      if (parentId && !has(parent, parentId)) drop(sheet, id);
    }
  }
  return removed;
}

// 送信に成功した行を outbox から外す。
// 送信中にさらに変更された行（updated_at が送ったものと違う）は、次回また送るため残す
export function removeSent(outbox, sent) {
  for (const sheet of SHEETS) {
    for (const [id, row] of Object.entries(sent[sheet] || {})) {
      const now = outbox[sheet]?.[id];
      if (now && now.updated_at === row.updated_at) delete outbox[sheet][id];
    }
  }
}

// 1 回の save で送る行の上限。過去対局の取り込みのように数百行になるとき、GAS の処理が
// 通信の打ち切り（api.js の 20 秒）を越えないよう分けて送る
export const SAVE_CHUNK_ROWS = 200;

// 送信待ちを、save 1 回分ずつに分ける。[{ records（GAS に送る形）, sent（送信待ちと同じ形） }]
// 所属 → メンバー → 対局 → 参加者・半荘 → 成績 の順に並べるので、親の行が子より前の回に届く
// （GAS は、同じ回か保存済みの親を見てグループを確かめる。メンバーと繰り越しは所属を見る）
const SEND_ORDER = ['group_members', 'members', 'rules', 'sessions', 'participants', 'hanchans', 'results', 'carryovers'];

export function outboxChunks(outbox, size = SAVE_CHUNK_ROWS) {
  const chunks = [];
  let current = null;
  for (const sheet of SEND_ORDER) {
    for (const row of Object.values(outbox[sheet] || {})) {
      if (!current || current.count >= size) {
        current = { records: {}, sent: emptyTables(), count: 0 };
        chunks.push(current);
      }
      (current.records[sheet] = current.records[sheet] || []).push(row);
      current.sent[sheet][row.id] = row;
      current.count += 1;
    }
  }
  return chunks.map(({ records, sent }) => ({ records, sent }));
}

const clone = (v) => JSON.parse(JSON.stringify(v));

// グループごとの置き場。キーは 'mjroku.store.' ＋グループ ID（初めての接続でグループがまだ分からない間は空）。
// 中身は { server, outbox, group, role, groups, lastSync }
const SLOT_PREFIX = 'mjroku.store.';
const LEGACY_KEY = 'mjroku.store'; // v0.6.0 までの置き場（グループは 1 つだけだった）

function emptySlot() {
  return { server: emptyTables(), outbox: emptyTables(), group: null, role: 'member', groups: null, features: {}, lastSync: null };
}

function defaultStorage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

export class Store {
  // api：{ load(config), save(config, records) }、getConfig：() => 設定（gasUrl, passcode, groupId）
  // choices：() => 端末の合言葉で開けるグループの一覧（config.js の groupChoices の形）。表示中でないグループの送信待ちを送るのに使う
  // remember：(config, res) => void。接続できたとき、合言葉で開けるグループと表示中のグループを覚えておく
  // storage：localStorage（テストでは差し替える）
  constructor({ api, getConfig, choices = () => [], remember = () => {}, storage = defaultStorage() }) {
    this.api = api;
    this.getConfig = getConfig;
    this.choices = choices;
    this.remember = remember;
    this.storage = storage;
    this.slotId = '';       // 表示中のグループ（置き場のキー）
    this.server = emptyTables();
    this.outbox = emptyTables();
    this.group = null;      // { id, name, min_games, has_passcode }
    this.role = 'member';   // 'member'／'admin'（GAS が合言葉から決める。表示の切り替えにだけ使い、権限の判定は GAS が行う）
    this.groups = null;     // 管理者のときだけ、全グループの一覧
    this.features = {};     // GAS（シート）が対応している機能。古い GAS は返さないので空になる
    this.lastSync = null;   // 最後に load できた時刻
    this.syncing = false;
    this.error = null;
    this.notice = null;     // 同期で起きたことの知らせ（シートで消えた行への送信待ちを外した、など）
    this.otherPending = 0;  // 表示中でないグループの送信待ちの件数
    this.otherErrors = {};  // 表示中でないグループの送信待ちを送れなかった理由（グループ ID → 文言）
    this.seq = 0;           // グループを切り替えるたびに増やす。切り替え前に始めた同期の結果を捨てるため
    this.listeners = new Set();
    this.view = null;       // server ＋ outbox のキャッシュ
    this.restore();
  }

  readSlot(id) {
    try {
      const saved = JSON.parse(this.storage?.getItem(SLOT_PREFIX + id) || 'null');
      if (!saved) return null;
      return { ...emptySlot(), ...saved, server: { ...emptyTables(), ...saved.server }, outbox: { ...emptyTables(), ...saved.outbox } };
    } catch { return null; } // 読めなければ空から始める（GAS から読み直せる）
  }

  writeSlot(id, slot) {
    try {
      this.storage?.setItem(SLOT_PREFIX + id, JSON.stringify(slot));
    } catch { /* 容量不足などで保存できなくても画面上のデータは生きている */ }
  }

  removeSlot(id) {
    try { this.storage?.removeItem(SLOT_PREFIX + id); } catch { /* 消せなくても害はない */ }
  }

  useSlot(slot) {
    ({ server: this.server, outbox: this.outbox, group: this.group, role: this.role, groups: this.groups, features: this.features, lastSync: this.lastSync } = slot);
    this.view = null;
  }

  // v0.6.0 までの置き場を、そのグループの置き場に移す。移した先のグループ ID を返す
  migrateLegacy() {
    try {
      const raw = this.storage?.getItem(LEGACY_KEY);
      if (!raw) return null;
      const id = JSON.parse(raw).group?.id || '';
      if (!this.storage.getItem(SLOT_PREFIX + id)) this.storage.setItem(SLOT_PREFIX + id, raw);
      this.storage.removeItem(LEGACY_KEY);
      return id;
    } catch { return null; }
  }

  restore() {
    const legacy = this.migrateLegacy();
    this.slotId = this.getConfig().groupId || legacy || '';
    this.useSlot(this.readSlot(this.slotId) || emptySlot());
    this.refreshOtherPending();
  }

  persist() {
    this.writeSlot(this.slotId, {
      server: this.server, outbox: this.outbox, group: this.group, role: this.role, groups: this.groups, features: this.features, lastSync: this.lastSync,
    });
  }

  // 設定の passcode・groupId を切り替えたあとに呼ぶ。そのグループの置き場に入れ替えて同期する
  switchTo() {
    this.persist();
    this.seq += 1;
    this.slotId = this.getConfig().groupId || '';
    this.useSlot(this.readSlot(this.slotId) || emptySlot());
    this.loadedJson = null;
    this.error = null;
    this.refreshOtherPending();
    this.emit('data');
    return this.sync();
  }

  // 表示中でないグループのメンバー（端末に置いてある分）。過去対局の取り込みで、同じ人を同じメンバーにするのに使う
  otherGroupMembers() {
    return this.choices()
      .filter((c) => c.groupId !== this.slotId)
      .flatMap((c) => {
        const slot = this.readSlot(c.groupId);
        return slot ? Object.values(overlay(slot.server, slot.outbox).members) : [];
      });
  }

  // 合言葉を外したとき、もう開けないグループの置き場を消す（送信待ちがないことは呼ぶ側で確かめる）
  forgetGroups(ids) {
    for (const id of ids) if (id !== this.slotId) this.removeSlot(id);
    this.refreshOtherPending();
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // kind：'data'＝表示するデータが変わった、'status'＝同期の状況だけが変わった
  emit(kind) {
    if (kind === 'data') this.view = null;
    for (const fn of this.listeners) fn(kind);
  }

  tables() {
    if (!this.view) this.view = overlay(this.server, this.outbox);
    return this.view;
  }

  get(sheet, id) {
    return this.tables()[sheet][id] || null;
  }

  // 論理削除されていない行。filter で絞り込める
  list(sheet, filter = () => true) {
    return Object.values(this.tables()[sheet]).filter((r) => !r.deleted && filter(r));
  }

  get isAdmin() {
    return this.role === 'admin';
  }

  // グループ共通の設定「率のランキングの規定半荘数」。未設定なら 10
  get minGames() {
    const n = this.group?.min_games;
    return Number.isInteger(n) && n >= 0 ? n : DEFAULT_MIN_GAMES;
  }

  // グループの管理（管理者だけ）の結果を反映する。res：save_group／set_group_passcode の応答
  applyGroups(res) {
    this.groups = res.groups;
    if (this.group && res.group.id === this.group.id) this.group = res.group;
    this.persist();
    // 足したグループに切り替えられるよう、合言葉で開けるグループも書き直す
    if (this.group) this.remember(this.getConfig(), { role: this.role, group: this.group, groups: this.groups });
    this.emit('data');
  }

  // 表示中のグループの送信待ち
  pendingCount() {
    return countOutbox(this.outbox);
  }

  // 全グループの送信待ち
  totalPending() {
    return this.pendingCount() + this.otherPending;
  }

  pendingFor(groupId) {
    if (groupId === this.slotId) return this.pendingCount();
    return countOutbox(this.readSlot(groupId)?.outbox || {});
  }

  refreshOtherPending() {
    this.otherPending = this.choices()
      .filter((c) => c.groupId !== this.slotId)
      .reduce((n, c) => n + this.pendingFor(c.groupId), 0);
  }

  // 変更を書く。changes：{ シート名: [行（id 必須。変える列だけでも良い）, …] }
  write(changes) {
    const now = new Date().toISOString();
    for (const [sheet, rows] of Object.entries(changes)) {
      for (const row of rows) {
        const isNew = !this.get(sheet, row.id);
        addToOutbox(this.outbox, sheet, {
          ...(isNew ? { created_at: now, deleted: false } : {}),
          ...row,
          updated_at: now,
        });
      }
    }
    this.persist();
    this.emit('data');
    this.sync();
  }

  // 表示中のグループの送信待ちを捨てる（GAS が受け付けない行が詰まったときの最終手段）
  discardOutbox() {
    this.outbox = emptyTables();
    this.persist();
    this.emit('data');
  }

  // 同期する。同期中に呼ばれたら、今の同期が終わってからもう一度行う。
  // 戻り値の Promise は、その追加の同期まで終わってから解決する
  sync() {
    if (this.syncPromise) {
      this.again = true;
    } else {
      this.syncPromise = this.syncLoop().finally(() => { this.syncPromise = null; });
    }
    return this.syncPromise;
  }

  async syncLoop() {
    do {
      this.again = false;
      await this.syncOnce();
    } while (this.again);
  }

  // 送信に成功した行を、そのグループの置き場の送信待ちから外す。
  // 送っている間にグループを切り替えていたら、置き場は localStorage の方にある
  markSent(groupId, sent) {
    // 届いた行は server 側にも重ねておく（続く load が失敗しても画面から消えないように）
    if (groupId === this.slotId) {
      this.server = overlay(this.server, sent);
      removeSent(this.outbox, sent);
      this.view = null;
      this.persist();
      return;
    }
    const slot = this.readSlot(groupId);
    if (!slot) return;
    slot.server = overlay(slot.server, sent);
    removeSent(slot.outbox, sent);
    this.writeSlot(groupId, slot);
  }

  // 表示中でないグループの送信待ちを、そのグループを開く合言葉で送る。
  // 1 つのグループで失敗しても、ほかのグループと表示中のグループの同期は止めない
  async flushOthers(config) {
    for (const c of this.choices()) {
      if (c.groupId === this.slotId) continue;
      const slot = this.readSlot(c.groupId);
      if (!slot || countOutbox(slot.outbox) === 0) continue;
      try {
        for (const chunk of outboxChunks(clone(slot.outbox))) {
          await this.api.save({ ...config, passcode: c.passcode, groupId: c.groupId }, chunk.records);
          this.markSent(c.groupId, chunk.sent);
        }
        delete this.otherErrors[c.groupId];
      } catch (err) {
        this.otherErrors[c.groupId] = err.message;
      }
    }
    this.refreshOtherPending();
  }

  // load で分かったグループが今の置き場と違う（初めての接続で、まだグループが分からなかったとき）。
  // そのグループの置き場に移る。そちらに送信待ちが残っていれば引き継いで、続けて送る
  adopt(groupId) {
    const stored = this.readSlot(groupId);
    if (this.slotId === '') this.removeSlot('');
    this.slotId = groupId;
    if (stored && countOutbox(stored.outbox) > 0) {
      this.outbox = overlay(stored.outbox, this.outbox);
      this.again = true;
    }
  }

  async syncOnce() {
    const config = this.getConfig();
    if (!config.gasUrl || !config.passcode) return;
    const seq = this.seq;
    const slotId = this.slotId;
    this.syncing = true;
    this.emit('status');
    let changed = false;
    try {
      await this.flushOthers(config);
      // 途中でグループを切り替えたら、ここでやめる（切り替えた先は switchTo が続けて同期する）
      if (seq !== this.seq) return;
      // 分けて送り、届いた回の分から送信待ちを外す（途中で切れても、届いた分は送り直さない）。
      // 電波がないときはここでやめる。GAS が断ったときは、シートの今の中身を読み込みには進む
      // （断られたまま読み込まないと、シートで消した行が端末に残り続けるため）
      let saveError = null;
      try {
        for (const chunk of outboxChunks(clone(this.outbox))) {
          await this.api.save(config, chunk.records);
          this.markSent(slotId, chunk.sent);
          if (seq !== this.seq) return;
        }
      } catch (err) {
        if (err.network || seq !== this.seq) throw err;
        saveError = err;
      }
      const res = await this.api.load(config);
      if (seq !== this.seq) return; // 前のグループのデータなので捨てる
      if (res.group.id !== this.slotId) this.adopt(res.group.id);
      // 中身が前回と同じなら画面を作り直さない（タップ中のボタンを消さないため）
      const json = JSON.stringify([res.group, res.role, res.groups, res.features, res.data]);
      changed = json !== this.loadedJson;
      this.loadedJson = json;
      // 端末の中身はシートの今の中身に置き換える（シートで行ごと消した行は、ここで端末からも消える）。
      // 残すのは送信待ちだけで、そのうちシートにもう無い行への変更は外す
      this.server = indexRows(res.data);
      const pruned = pruneOrphans(this.server, this.outbox);
      if (pruned) {
        this.notice = `シートで消えた行への変更 ${pruned} 件を、送信待ちから外しました`;
        changed = true;
        if (this.pendingCount() > 0) this.again = true; // 残りの送信待ちを送り直す
      }
      this.group = res.group;
      this.role = res.role === 'admin' ? 'admin' : 'member';
      this.groups = res.groups || null;
      this.features = res.features || {};
      this.lastSync = new Date().toISOString();
      this.error = saveError && !pruned ? `送れない変更があります：${saveError.message}` : null;
      this.persist();
      this.remember(config, res);
    } catch (err) {
      if (seq === this.seq) this.error = err.message;
    } finally {
      this.syncing = false;
      this.emit(changed ? 'data' : 'status');
    }
  }
}
