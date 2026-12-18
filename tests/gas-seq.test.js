import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { indexRows } from '../app/js/store.js';
import { hanchanChanges, sessionHanchans } from '../app/js/model.js';

// 半荘の番号（seq）を GAS が重ならないように付けること。gas/Code.gs を偽の GAS で動かして確かめる（ブラウザは使わない）

const { createGas } = createRequire(import.meta.url)('./e2e/mock-gas.cjs');
const ADMIN = 'テスト管理者の合言葉';

function setup() {
  const gas = createGas(fileURLToPath(new URL('../gas/Code.gs', import.meta.url)));
  gas.ctx.setupSheets();
  gas.prompts.push(ADMIN);
  gas.ctx.setAdminPasscode();
  const post = (body) => JSON.parse(gas.ctx.doPost({ postData: { contents: JSON.stringify({ ...body, passcode: ADMIN }) } }).body);
  const save = (records) => { const r = post({ action: 'save', records }); assert.equal(r.ok, true, JSON.stringify(r)); };
  save({ sessions: ['s', 's2'].map((id) => ({ id, group_id: 'g_itsumo', date: '2026-12-26' })) });
  // 対局の半荘を、アプリが表示する順に [id, seq] で返す
  const order = (sessionId = 's') => sessionHanchans(indexRows(post({ action: 'load' }).data), sessionId).map((hc) => [hc.hanchan.id, hc.hanchan.seq]);
  return { save, order };
}

const row = (id, seq, tableLabel = 'A', sessionId = 's') => hanchanChanges({
  sessionId, hanchanId: id, seq, tableLabel, entries: [...'abcd'].map((memberId, i) => ({ memberId, pt10: [300, 100, -100, -300][i] })),
});
const together = (...changes) => ({ hanchans: changes.flatMap((c) => c.hanchans), results: changes.flatMap((c) => c.results) });

test('2 台が同時に同じ番号を送っても、届いた順に重ならない番号になる', () => {
  const { save, order } = setup();
  save(row('a1', 1, 'A'));
  save(row('b1', 1, 'B'));
  save(row('a2', 2, 'A')); // b1 が 2 になったことをまだ知らない端末
  save(row('b2', 3, 'B'));
  assert.deepEqual(order(), [['a1', 1], ['b1', 2], ['a2', 3], ['b2', 4]]);
});

test('圏外でまとめて入れた半荘は、後ろに端末で入れた順のまま付く', () => {
  const { save, order } = setup();
  for (let i = 1; i <= 5; i++) save(row(`a${i}`, i, 'A'));
  // B 卓の端末は 2 回目までしか知らないまま 3 回入れた。送る行の並びが前後していても番号の順に付ける
  save(together(row('b3', 5, 'B'), row('b1', 3, 'B'), row('b2', 4, 'B')));
  assert.deepEqual(order().map(([id]) => id), ['a1', 'a2', 'a3', 'a4', 'a5', 'b1', 'b2', 'b3']);
  assert.deepEqual(order().map(([, seq]) => seq), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('再送と編集では番号が変わらない（時間切れで同じ行がもう一度届いても、元の番号に戻らない）', () => {
  const { save, order } = setup();
  save(row('a1', 1, 'A'));
  save(row('b1', 1, 'B'));
  const before = order();
  save(row('b1', 1, 'B'));                          // 再送：端末は古い番号 1 のまま
  save({ hanchans: [{ id: 'b1', table_label: 'C' }] }); // 番号を送らない編集
  assert.deepEqual(order(), before);
});

test('番号は対局ごとに数え、削除した半荘の番号は使い回さない。1 台だけで入れるときは送った番号のまま', () => {
  const { save, order } = setup();
  for (let i = 1; i <= 3; i++) save(row(`h${i}`, i, ''));
  assert.deepEqual(order(), [['h1', 1], ['h2', 2], ['h3', 3]]);
  save(row('x1', 1, '', 's2'));
  assert.deepEqual(order('s2'), [['x1', 1]]);
  save({ hanchans: [{ id: 'h3', deleted: true }] });
  save(row('h4', 3, '')); // 端末には h3 が見えないので 3 を送る
  assert.deepEqual(order(), [['h1', 1], ['h2', 2], ['h4', 4]]);
  save({ hanchans: [{ id: 'h3', deleted: false }] }); // 復元しても重ならない
  assert.deepEqual(order().map(([, seq]) => seq), [1, 2, 3, 4]);
});
