# AGENTS.md

## 言語ルール

- コミットメッセージの説明、PR / Issue のタイトルと本文、コードコメント / JSDoc、ドキュメントは日本語で書く。
- 日本語と英数字の間には半角スペースを入れる。
- 例外として、次のものは日本語にしない。
  - エラーメッセージとログ文言 (英語)
  - Discord 通知などユーザーに表示する文言
  - 引用、技術的な識別子
  - `package.json` (英語)
- コミットは [Conventional Commits](https://www.conventionalcommits.org/)、ブランチ名は [Conventional Branch](https://conventional-branch.github.io) (`feat/`, `fix/` など) に従う。
- Renovate が作成した PR には追加コミットしない。
- 関数とインターフェースには JSDoc を日本語で記載する。
- Git Worktree を使う場合は `.bare/` と `<ブランチ名>/` の構成にする (`.worktreeinclude` がある)。

## 概要

YouTube プレイリストの動画をダウンロードし、MP3 へ変換してメタデータを付与するサービス。ダウンロード、変換、タグ付与、音量調整、Web UI での編集、Discord 通知を行う。

- `downloader/`: ダウンロード・変換・タグ付けを行うバックエンド (Node.js。本番では tsc でビルドした JavaScript を `node` で実行し、開発時は `ts-node-dev` を使う)。
- `viewer/`: 楽曲メタデータを編集する Nuxt 4 + Vuetify 4 のフロントエンド。
- 両者は `/data` を共有ボリュームとして使い、JSON ファイル (`tracks.json`、`webhook-tracks.json`、`video-metadata.json`) と MP3 (`tracks/`) を介してデータをやり取りする。
- `downloader` と `viewer` は独立した pnpm プロジェクトで、ルートに `package.json` はない。依存関係は各ディレクトリで `pnpm install` する。
- パッケージマネージャーは pnpm、ランタイムは Node.js (バージョンは各ディレクトリの `.node-version`)。
- 実行環境に必要な外部ツール: `yt-dlp`、`ffmpeg`、`sox`、`mp3gain` または `rgain3`、`echoprint-codegen`。

## 開発コマンド

### downloader (`downloader/`)

```bash
pnpm install       # 依存関係のインストール
pnpm dev           # 開発モードで実行 (ts-node-dev)
pnpm build         # tsc でコンパイルのみ (dist/ へ出力)
pnpm start         # ビルド済みの dist/main.js を実行
pnpm test          # Node.js 組み込みのテストを実行
pnpm compile:test  # 型チェックのみ (出力なし)
pnpm lint          # Prettier / ESLint / tsc
pnpm fix           # Prettier / ESLint の自動修正
```

`pnpm build` と `pnpm lint:tsc` は `dist/` へ出力する。コンテナの `entrypoint.sh` は `node dist/main.js` を直接実行する。

### viewer (`viewer/`)

```bash
pnpm install  # 依存関係のインストール (postinstall で nuxt prepare を実行)
pnpm dev      # 開発サーバー
pnpm build    # 本番ビルド
pnpm lint     # ESLint / 型検査 (nuxt typecheck)
pnpm fix      # ESLint の自動修正
```

## ディレクトリ構成

- `downloader/src/main.ts`: 常駐ループ。新規動画の検出、メタデータによる一次フィルタ、ダウンロード、変換、通知。
- `downloader/src/lib.ts`: yt-dlp / sox / mp3gain の呼び出し、ID3 タグ、メタデータストア。
- `downloader/src/musicbrainz.ts`, `discord.ts`, `configuration.ts`: MusicBrainz 連携、Discord 通知、`data/config.json` の読み込み。
- `viewer/src/server/api/`: viewer のバックエンド API (トラックの取得・更新・削除、Web Scrobbler の Webhook 受信)。
- `viewer/src/server/utils/`: `/data` 上の JSON を扱うマネージャーなど。
- `data/`: 設定・トラック情報・MP3 の保存先 (Git 管理外。`config.json` に認証情報を含む)。

## テスト

変更後は次を実行して確認する。

- downloader: `pnpm test`、`pnpm lint`、`pnpm compile:test`
- viewer: `pnpm lint`

## 守るべきルール

- `data/config.json` の認証情報 (Discord の Webhook URL / Bot トークン) をコミットしない。ログにも出力しない。
- 外部プロセスは `execFile` / `execFileSync` に引数配列で渡し、シェルを経由しない。プレイリスト ID と動画 ID は `assertPlaylistId` / `assertVideoId` で検証してから `yt-dlp` に渡す。
- `getPlaylistVideoIds` / `downloadVideo` / `getVideoMetadata` の `yt-dlp` 失敗ログには `error.message` を出さない (プロキシの認証情報を含むコマンド全体が入りうる)。stderr を `sanitizeSecrets` に通したものだけを診断情報として使う。
- 動画メタデータのストア (`/data/video-metadata.json`) は、読み込み失敗時に空として扱い (fail-open)、書き込みは一時ファイル経由のリネームでアトミックに行う。
- `skipLibCheck` を有効にしない。
- ログのエラーメッセージで絵文字を使う場合は、既存のメッセージの付け方に合わせる。
- viewer には認証がない。公開ネットワークへ直接露出する変更を入れない。
- 新機能や設定項目を変更したときは `README.md` を更新する。
