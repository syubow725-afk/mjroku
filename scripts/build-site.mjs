// Cloudflare Pages の公開のときに動かす（ビルドコマンド：node scripts/build-site.mjs、出力するフォルダ：app）。
// Cloudflare に登録した環境変数 GAS_URL を app/site.json に書き、アプリはそこから接続先を読む。
// こうすると利用者は GAS の URL を入れずに済み、URL はリポジトリにも残らない（CLAUDE.md の約束）。
// ただし site.json は公開されるファイルなので、URL を秘密にするものではない（データを守るのは合言葉）
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// GAS のウェブアプリ URL の形：https://script.google.com/macros/s/…/exec
export function checkGasUrl(url) {
  return /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(String(url || '').trim());
}

// どの GAS につなぐか。main（本番）は GAS_URL、それ以外のブランチ（プレビュー）は GAS_URL_PREVIEW を使う。
// プレビューで GAS_URL に逃げると、試しの入力が本番のシートに入ってしまうので、無ければ公開を失敗させる
export function chooseGasUrl(env) {
  const branch = String(env.CF_PAGES_BRANCH || '').trim();
  const production = String(env.GAS_URL || '').trim();
  if (!branch || branch === 'main') return { name: 'GAS_URL', url: production };
  const url = String(env.GAS_URL_PREVIEW || '').trim();
  if (url && url === production) throw new Error('GAS_URL_PREVIEW が本番の GAS_URL と同じです（確認用の GAS の URL を入れる）');
  return { name: 'GAS_URL_PREVIEW', url };
}

export function buildSite(env = process.env, outDir = 'app') {
  const { name, url } = chooseGasUrl(env);
  if (!checkGasUrl(url)) {
    // 接続先のない版を公開しないよう、公開を失敗させる。URL 自体はログに出さない
    throw new Error(url
      ? `環境変数 ${name} の形が違います（https://script.google.com/macros/s/…/exec）`
      : `環境変数 ${name} がありません（Cloudflare の Settings → Variables and Secrets で登録）`);
  }
  // commit：どのコミットから作った公開か（Cloudflare が CF_PAGES_COMMIT_SHA で渡す）。公開の確認（check:pages）で使う
  const commit = String(env.CF_PAGES_COMMIT_SHA || '').trim();
  writeFileSync(join(outDir, 'site.json'), `${JSON.stringify({ gasUrl: url, commit })}\n`);
  return join(outDir, 'site.json');
}

// node scripts/build-site.mjs として動かしたときだけ書く（テストから読み込んだときは書かない）
if (process.argv[1]?.endsWith('build-site.mjs')) {
  try {
    console.log(`接続先を書きました：${buildSite()}`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
