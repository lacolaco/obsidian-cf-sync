# Obsidian 個人用同期システム 詳細設計書（Cloudflare スタック構成）

## 1. システム概要・要件

### 1.1 目的

単一ユーザーがデスクトップ版（Electron）およびモバイル版（Capacitor: iOS / Android）の Obsidian 間で、Vault 内のファイルを安全かつシンプルに同期するためのシステムを構築する。

### 1.2 機能要件

- 同期方式: 非リアルタイム同期（アプリ起動時、フォアグラウンド復帰時、ファイル保存時、ユーザー手動トリガー）。
- 認証: Cloudflare Access（IdP ログイン）による認証。静的な API キーの長期保存は行わない。
- セキュリティ前提: 通信経路の暗号化（TLS）、保管時の暗号化（Cloudflare 標準の Encryption at Rest）、および Cloudflare Access によるアクセス制御に委ねる（クライアント側での E2EE は行わない）。
- 競合制御: 同時編集による競合を検知した場合、自動マージは行わず、競合ファイルを別名でローカルに退避してデータ消失を防ぐ。
- 削除伝播: ファイルの削除を他端末へ正確に伝播させる（トゥームストーン管理）。

### 1.3 非機能要件・技術スタック

- インフラ: Cloudflare スタックのみで完結させる。
  - 認証: Cloudflare Access
  - API: Cloudflare Workers（TypeScript）
  - メタデータ: Cloudflare D1（SQLite）
  - ファイル実体: Cloudflare R2
- クライアント: Obsidian コミュニティプラグイン（TypeScript、isDesktopOnly: false）。
- 互換性: モバイル環境（Capacitor）で完全に動作すること（Node.js 固有モジュールを使用しない）。

## 2. 全体アーキテクチャ

- Obsidian Client（Desktop / Mobile）
  - 外部ブラウザで IdP ログイン（/auth/start）を行い、obsidian:// コールバックで Access JWT を受領する。
  - 同期時は requestUrl を用いて HTTPS 通信（Cf-Access-Jwt-Assertion ヘッダー付与）を行う。
- Cloudflare Access
  - Zero Trust 認証ゲートウェイとして Workers の前段を保護する。
- Cloudflare Workers
  - JWT 検証、REST API の提供、楽観的ロックによる競合検知を行う。
- Cloudflare D1 / R2
  - D1: ファイルパス、ハッシュ値、リビジョン番号、削除フラグを管理する。
  - R2: ファイルバイナリ本体を保存する。

## 3. 認証・認可設計（Cloudflare Access 連携）

### 3.1 Access ポリシー構成

- Workers のカスタムドメイン全体（例: `https://sync.example.com/*`）を Cloudflare Access アプリケーションとして保護する。
- 許可ポリシーには対象ユーザー本人の IdP アカウントのみを設定する。
- セッション有効期限（Session Duration）は利便性とセキュリティのバランスを考慮し、7 日〜30 日程度に設定する。

### 3.2 ログインおよびトークン受け渡しフロー

Obsidian プラグインはアプリ内で IdP のリダイレクト画面を処理できないため、外部ブラウザとカスタム URL スキーム（obsidian://）を連携させる。

- プラグイン側: ユーザーが設定画面の「ログイン」を押下すると、外部ブラウザで `https://sync.example.com/auth/start` を開く。
- Cloudflare Access: 未認証の場合、IdP ログイン画面へリダイレクトする。認証完了後、リクエストヘッダーに Cf-Access-Jwt-Assertion を付与して Workers へ転送する。
- Workers (/auth/start):
  - Cf-Access-Jwt-Assertion ヘッダーを取得し、Cloudflare Access の公開鍵（JWKS）で署名を検証する。
  - モバイルブラウザは自動リダイレクトでのカスタムスキーム起動をブロックする場合があるため、ユーザーが 1 タップで遷移できる「Obsidian に戻る」ボタンを含む HTML 画面を返す。
  - 遷移先 URL: `obsidian://cf-sync-auth?jwt=<URLエンコード済みJWT>`
- プラグイン側:
  - `registerObsidianProtocolHandler("cf-sync-auth", ...)` で JWT を受け取る。
  - 受け取った JWT をプラグインのローカル設定（data.json）に保存する。
- 以降の API 通信:
  - すべての API リクエストに `Cookie: CF_Authorization=<JWT>` または `Cf-Access-Jwt-Assertion: <JWT>` ヘッダーを付与して送信する。
  - サーバーから 401 Unauthorized または Access のログイン画面へのリダイレクト（302）が返った場合、トークン期限切れとみなし、ユーザーに再ログインを通知する。

## 4. データベース・ストレージ設計

### 4.1 Cloudflare D1 スキーマ

ファイルパスは NFC 正規化済みの文字列をそのまま主キーとして扱う。

```sql
-- Vault 全体のグローバルリビジョン管理
CREATE TABLE vault_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  latest_revision INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL          -- Unix timestamp (ms)
);

-- 初期レコード
INSERT INTO vault_meta (id, latest_revision, updated_at) VALUES (1, 0, 0);

-- ファイルメタデータ（削除済みも含む）
CREATE TABLE files (
  path TEXT PRIMARY KEY,               -- NFC正規化済みファイルパス (例: "notes/example.md")
  r2_key TEXT,                         -- R2のオブジェクトキー (削除時はNULL)
  content_hash TEXT,                   -- ファイルバイナリのSHA-256（変更検知用）
  size INTEGER NOT NULL DEFAULT 0,     -- バイトサイズ
  revision INTEGER NOT NULL,           -- このファイルの最新リビジョン番号
  deleted INTEGER NOT NULL DEFAULT 0,  -- 0: 存在, 1: 削除済み(トゥームストーン)
  updated_at INTEGER NOT NULL          -- Unix timestamp (ms)
);

CREATE INDEX idx_files_revision ON files(revision);
```

### 4.2 Cloudflare R2 キー設計

- オブジェクトキー: `blobs/<revision>/<normalized_path>`
- パス文字列を含めることで、障害時などに Cloudflare ダッシュボードから対象ファイルを直接特定・ダウンロードできるようにする。
- 同一ファイルが更新された場合、新しい revision のキーへ書き込み、D1 の更新成功後に古いキーを削除する。

## 5. REST API 仕様（Cloudflare Workers）

ベース URL: `https://sync.example.com/api/v1`

全エンドポイントで Cloudflare Access 通過後、Workers 側でも JWT 検証を実施する。ファイルパスには / が含まれるため、パスパラメータではなくクエリパラメータ（URL エンコード済み）で受け渡す。

| メソッド | パス | 概要 |
|---|---|---|
| GET | /changes?since=&lt;rev&gt; | 指定リビジョンより大きい files レコード一覧と latest_revision を返却。 |
| GET | /file?path=&lt;encoded_path&gt; | 指定パスの最新ファイルバイナリを R2 からストリーミング返却。 |
| PUT | /file?path=&lt;encoded_path&gt; | ファイルバイナリを R2 へ保存し、D1 のメタデータを更新。 |
| DELETE | /file?path=&lt;encoded_path&gt; | D1 の deleted を 1 に更新（トゥームストーン化）し、R2 実体を削除。 |

### 5.1 楽観的ロック（競合検知）

PUT /file および DELETE /file のリクエストヘッダーに以下を必須とする。

- X-Base-Revision: クライアントが認識している対象ファイルの最新リビジョン（新規作成時は 0）。
- X-Content-Hash: ファイルバイナリの SHA-256 ハッシュ（PUT 時のみ）。

Workers 側の処理:

- クエリパラメータの path に NFC 正規化を適用し、.. を含む不正なパスを拒否する。
- D1 の対象ファイルの現在の revision と X-Base-Revision を比較する。
- 不一致の場合、409 Conflict（最新のメタデータを JSON ボディに含める）を返却し、上書きを拒否する。
- 一致した場合、vault_meta.latest_revision をインクリメントし、その値を新しい revision として R2 への保存および D1 の更新を行う。成功後、旧 r2_key が存在すれば削除し、200 OK（新しい revision を返却）を返す。

## 6. クライアント同期アルゴリズム（3-way diff）

### 6.1 ローカル状態管理（スナップショット）

各端末のプラグインは、前回同期完了時点の状態をローカル（`.obsidian/plugins/<plugin-id>/sync-state.json`）に保存する。

```json
{
  "lastSyncedRevision": 42,
  "files": {
    "notes/example.md": {
      "hash": "sha256_of_file",
      "revision": 40
    }
  }
}
```

### 6.2 同期前処理と正規化

- Unicode 正規化: すべてのファイルパスは比較・API 送信前に必ず `path.normalize("NFC")` を適用する（macOS の NFD と Android/Windows の NFC の差異による誤検知・重複生成を防止）。
- ハッシュ計算: Web Crypto API の `crypto.subtle.digest("SHA-256", buffer)` を用いてローカルファイルのハッシュを計算する。
- 除外ルール: .obsidian/ フォルダ（設定同期を任意にする場合）、.trash/、および一定サイズ（例: 25MB）を超えるファイルは同期対象から除外する。

### 6.3 同期手順（Pull → Diff → Push）

- リモート差分取得: `GET /changes?since=<lastSyncedRevision>` を実行し、リモートで変更・削除されたファイル一覧を取得する。
- ローカルスキャン: `app.vault.getFiles()` で現在のローカルファイル一覧と SHA-256 ハッシュを取得する。
- 3-way 判定マトリクス: 各ファイルについて「前回スナップショット (Base)」「現在ローカル (Local)」「リモート最新 (Remote)」を比較し、以下の通り処理する。

| Local (vs Base) | Remote (vs Base) | アクション |
|---|---|---|
| 変更なし | 変更なし | 何もしない |
| 変更あり / 新規 | 変更なし | Push (PUT)。成功後スナップショット更新。 |
| 削除 | 変更なし | Push (DELETE)。成功後スナップショットから削除。 |
| 変更なし | 変更あり / 新規 | Pull (GET) してローカルへ書き込み。スナップショット更新。 |
| 変更なし | 削除 (deleted=1) | ローカルファイルを削除（ゴミ箱移動または削除）。スナップショットから削除。 |
| 変更あり / 新規 | 変更あり / 新規 | 競合（Conflict）: ローカルの変更を `<filename>.conflict-<YYYYMMDD-HHmmss>.<ext>` として別名保存した上で、リモート版を Pull する。 |
| 変更あり | 削除 (deleted=1) | 競合（Conflict）: ローカルの変更を残し、新規ファイルとして再 Push（または退避ファイル化）。 |
| 削除 | 変更あり | リモートの変更を優先して Pull 復元する。 |

- 409 Conflict 発生時のリトライ: Push 時に他端末からの割り込みで 409 が返った場合、同期ループを中断し、再度手順 1（リモート差分取得）からやり直す。
- 完了処理: すべての処理が成功したら lastSyncedRevision を更新して sync-state.json を保存する。

## 7. モバイル（Capacitor）実装制約および配布設計

### 7.1 実装上の厳守事項

- Node.js モジュール使用禁止: fs, path, crypto, Buffer 等は一切インポートしない。ビルド設定（esbuild 等）で Node 組み込みモジュールがバンドルされないよう検証する。
- HTTP クライアント: 標準の fetch ではなく、Obsidian API の requestUrl を使用する（モバイル環境での CORS 制約回避およびカスタムヘッダー送信の安定化のため）。
- ファイル I/O: app.vault.adapter の readBinary / writeBinary / remove / mkdir を使用する。
- 排他制御: 同期処理の多重起動を防ぐため、プラグイン内でミューテックス（実行中フラグ）を保持し、同期中にフォアグラウンド復帰や手動トリガーが重なった場合はキューイングまたはスキップする。
- サイズ上限: Workers のメモリおよびリクエスト制限を考慮し、1 ファイルあたりの同期上限を 25MB 程度に設定し、超過ファイルはスキップしてユーザーへ通知する。

### 7.2 ビルドおよびモバイル配布フロー

- GitHub リポジトリ（プライベート可）を作成し、リリース時に main.js、manifest.json（"isDesktopOnly": false）、styles.css を GitHub Releases へアップロードする。
- デスクトップ・モバイル双方の Obsidian に BRAT プラグインを導入し、対象リポジトリを登録することで、ビルド成果物の配布およびアップデートを統一管理する。

## 8. テスト観点（最低限の検証項目）

- 認証: モバイルブラウザ（Safari / Chrome）から Access ログイン後、ボタンタップで Obsidian に戻り JWT が保存されること。期限切れ時に 401/302 を検知し再ログイン導線が出ること。
- Unicode 正規化: macOS で作成した濁点付き日本語ファイル名（例: テスト_がぎぐげご.md）を Android/iOS で編集・同期しても重複ファイルが生成されないこと。
- 競合退避: オフライン状態で 2 端末から同一ファイルを編集し、順次オンライン復帰して同期した際、両方の内容が失われず .conflict-... ファイルが生成されること。
- 削除伝播: 端末 A で削除したファイルが、端末 B の同期時に復活せず正しく削除されること。
- R2 クリーンアップ: ファイル更新および削除時に、古いリビジョンの R2 オブジェクトが確実に削除されていること。
