import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkGasUrl, buildSite } from '../scripts/build-site.mjs';

// 実在の URL は使わない（形だけの作り物）
const URL = 'https://script.google.com/macros/s/AKfy_example-ID_123/exec';

test('checkGasUrl：GAS のウェブアプリ URL の形だけを通す', () => {
  assert.equal(checkGasUrl(URL), true);
  assert.equal(checkGasUrl(` ${URL} `), true);
  for (const bad of ['', undefined, 'http://script.google.com/macros/s/x/exec', 'https://script.google.com/macros/s/x/dev',
    'https://example.com/macros/s/x/exec', `${URL}?a=1`]) {
    assert.equal(checkGasUrl(bad), false, String(bad));
  }
});

test('buildSite：環境変数 GAS_URL を site.json に書く。無い・形が違えば公開を止める', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mjroku-site-'));
  buildSite({ GAS_URL: URL, CF_PAGES_COMMIT_SHA: 'abc123' }, dir);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'site.json'), 'utf8')), { gasUrl: URL, commit: 'abc123' });
  buildSite({ GAS_URL: URL }, dir);
  assert.equal(JSON.parse(readFileSync(join(dir, 'site.json'), 'utf8')).commit, '', 'Cloudflare の外で作ったときは空');
  const empty = mkdtempSync(join(tmpdir(), 'mjroku-site-'));
  assert.throws(() => buildSite({}, empty), /GAS_URL がありません/);
  assert.throws(() => buildSite({ GAS_URL: 'https://example.com/' }, empty), /形が違います/);
  assert.equal(existsSync(join(empty, 'site.json')), false);
});

test('buildSite：main 以外のブランチは確認用の GAS だけにつなぎ、本番の GAS_URL には決してつながない', () => {
  const TEST_URL = 'https://script.google.com/macros/s/AKfy_test-copy_456/exec';
  const dir = mkdtempSync(join(tmpdir(), 'mjroku-site-'));
  const gasUrl = () => JSON.parse(readFileSync(join(dir, 'site.json'), 'utf8')).gasUrl;
  // プレビュー用の変数が無い・本番と同じなら、公開を止める
  assert.throws(() => buildSite({ CF_PAGES_BRANCH: 'feature/tables', GAS_URL: URL }, dir), /GAS_URL_PREVIEW がありません/);
  assert.throws(() => buildSite({ CF_PAGES_BRANCH: 'feature/tables', GAS_URL: URL, GAS_URL_PREVIEW: URL }, dir), /本番の GAS_URL と同じ/);
  assert.equal(existsSync(join(dir, 'site.json')), false);
  buildSite({ CF_PAGES_BRANCH: 'feature/tables', GAS_URL: URL, GAS_URL_PREVIEW: TEST_URL }, dir);
  assert.equal(gasUrl(), TEST_URL);
  // 本番（main）は、プレビュー用の変数があっても GAS_URL を使う
  buildSite({ CF_PAGES_BRANCH: 'main', GAS_URL: URL, GAS_URL_PREVIEW: TEST_URL }, dir);
  assert.equal(gasUrl(), URL);
});
