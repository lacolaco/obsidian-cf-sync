# Obsidian個人用同期システム詳細設計書（Cloudflareスタック構成）

## 1. システム概要・要件

### 1.1 目的

単一ユーザーがデスクトップ版（Electron）およびモバイル版（Capacitor: iOS/Android）のObsidian間で、Vault内のファイルを安全かつシンプルに同期するためのシステムを構築する。

### 1.2 機能要件

- 同期方式: 非リアルタイム同期（アプリ起動時、フォアグラウンド復帰時、ファイル保存時、ユーザー手動トリガー）。
- 認証: Cloudflare Access（IdPログイン）による認証。静的なAPIキーの長期保存は行わない。
- セキュリティ前提: 通信経路の暗号化（TLS）、保管時の暗号化（Cloudflare標準のEncryption at Rest）、およびCloudflare Accessによるアクセス制御に委ねる（クライアント側でのE2EEは行わない）。
- 競合制御: 同時編集による競合を検知した場合、自動マージは行わず、競合ファイルを別名でローカルに退避してデータ消失を防ぐ。
- 削除伝播: ファイルの削除を他端末へ正確に伝播させる（トゥームストーン管理）。

### 1.3 非機能要件・技術スタック

- インフラ: Cloudflareスタックのみで完結させる。
  - 認証: Cloudflare Access
  - API: Cloudflare Workers（TypeScript）
  - メタデータ: Cloudflare D1（SQLite）
  - ファイル実体: Cloudflare R2
- クライアント: Obsidianコミュニティプラグイン（TypeScript、isDesktopOnly: false）。
- 互換性: モバイル環境（Capacitor）で完全に動作すること（Node.js固有モジュールを使用しない）。

## 2. 全体アーキテクチャ

- Obsidian Client（Desktop/Mobile）
  - 外部ブラウザでIdPログイン（`/auth/start`）を行い、`obsidian://`コールバックでAccess JWTを受領する。
  - 同期時は`requestUrl`を用いてHTTPS通信（`cf-access-token`ヘッダー付与）を行う。
- Cloudflare Access
  - Zero Trust認証ゲートウェイとしてWorkersの前段を保護する。非ブラウザクライアントが送信する`cf-access-token`ヘッダーを検証し、オリジン（Workers）向けのリクエストへ`Cf-Access-Jwt-Assertion`ヘッダーを付与して転送する（[Cloudflare Access CLIチュートリアル](https://developers.cloudflare.com/cloudflare-one/tutorials/cli/)）。
- Cloudflare Workers
  - `Cf-Access-Jwt-Assertion`のJWT検証、REST APIの提供、操作単位のCAS（compare-and-set）による競合検知、CronトリガーによるR2の遅延GCを行う。
- Cloudflare D1/R2
  - D1: パスから内容ハッシュへの対応（`files`テーブル、トゥームストーンは`hash = NULL`）とVault全体のグローバルリビジョン（`vault_meta`テーブル）を管理する。
  - R2: `blobs/<sha256>`をキーとする純粋なコンテンツストアとしてファイルバイナリ本体を保存する。

## 3. 認証・認可設計（Cloudflare Access連携）

### 3.1 Accessポリシー構成

- Workersのカスタムドメイン全体（例: `https://sync.example.com/*`）をCloudflare Accessアプリケーションとして保護する。
- 許可ポリシーには対象ユーザー本人のIdPアカウントのみを設定する。
- セッション有効期限（Session Duration）は利便性とセキュリティのバランスを考慮し、7日〜30日程度に設定する。

### 3.2 ログインおよびトークン受け渡しフロー

Obsidianプラグインはアプリ内でIdPのリダイレクト画面を処理できないため、外部ブラウザとカスタムURLスキーム（`obsidian://`）を連携させる。

- プラグイン側: ユーザーが設定画面の「ログイン」を押下すると、外部ブラウザで`https://sync.example.com/auth/start`を開く。
- Cloudflare Access: 未認証の場合、IdPログイン画面へリダイレクトする。認証完了後、リクエストヘッダーに`Cf-Access-Jwt-Assertion`を付与してWorkersへ転送する。
- Workers（`/auth/start`）:
  - `Cf-Access-Jwt-Assertion`ヘッダーを取得し、チームのJWKS（`https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`）で検証する。検証ではヘッダーの`kid`に対応する公開鍵を選択し、署名、`aud`（アプリケーションのAUDタグ）、`iss`（チームドメイン）、`exp`および`nbf`を確認する（[Cloudflare Access JWT検証](https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/)）。
  - モバイルブラウザは自動リダイレクトでのカスタムスキーム起動をブロックする場合があるため、ユーザーが1タップで遷移できる「Obsidianに戻る」ボタンを含むHTML画面を返す。
  - 遷移先URL: `obsidian://cf-sync-auth?jwt=<URLエンコード済みJWT>`
- プラグイン側:
  - `registerObsidianProtocolHandler("cf-sync-auth", ...)`でJWTを受け取る。
  - 受け取ったJWTをプラグインのローカル設定（`data.json`）に保存する。
- 以降のAPI通信:
  - 非ブラウザクライアントがCloudflare Accessを通過するため、すべてのAPIリクエストに`cf-access-token: <jwt>`ヘッダーを付与して送信する（[Cloudflare Access CLIチュートリアル](https://developers.cloudflare.com/cloudflare-one/tutorials/cli/)）。`Cf-Access-Jwt-Assertion`はAccessがWorkers向けに付与するヘッダーであり、クライアントからは送信しない。
  - Workersはすべての`/api`ルートで`Cf-Access-Jwt-Assertion`を上記と同じ手順（`kid`、署名、`aud`、`iss`、`exp`、`nbf`）で検証する。
  - サーバーから401 UnauthorizedまたはAccessのログイン画面へのリダイレクト（302）が返った場合、トークン期限切れとみなし、ユーザーに再ログインを通知する。
  - クライアント内でトークンを扱う責務は`TokenSource`に閉じ込める。将来OAuth + PKCEへ移行する場合も変更は`TokenSource`内に限定する。

## 4. データベース・ストレージ設計

### 4.1 Cloudflare D1スキーマ

ファイルパスはNFC正規化済みの文字列をそのまま主キーとして扱う。パスから内容への対応はD1の`files`テーブルのみが所有し、旧設計の`r2_key`カラムと`deleted`カラムは廃止する。トゥームストーンは`hash`が`NULL`であることで表す。

```sql
-- Vault 全体のグローバルリビジョン管理
CREATE TABLE vault_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  latest_revision INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL          -- Unix timestamp (ms)
);

-- 初期レコード
INSERT INTO vault_meta (id, latest_revision, updated_at) VALUES (1, 0, 0);

-- ファイルメタデータ（トゥームストーンも含む）
CREATE TABLE files (
  path TEXT PRIMARY KEY,               -- NFC正規化済みファイルパス (例: "notes/example.md")
  revision INTEGER NOT NULL,           -- このファイルの最新リビジョン番号
  hash TEXT,                           -- SHA-256 (NULL = tombstone)
  size INTEGER NOT NULL,               -- バイトサイズ
  updated_at INTEGER NOT NULL          -- Unix timestamp (ms)
);

CREATE INDEX idx_files_revision ON files(revision);
CREATE INDEX idx_files_hash ON files(hash);
```

コミット処理では、D1の`batch()`が複数文を単一のSQLiteトランザクションとして実行し、一致行が0件の`UPDATE`もロールバックせず成功する性質を利用する（[Cloudflare D1 Database API](https://developers.cloudflare.com/d1/worker-api/d1-database/)）。1回のコミットリクエストでは、各操作につき次の3文を用意し、全操作の文を1回の`batch()`呼び出しにまとめて実行する。CAS失敗時は更新行数が0件になるだけでエラーにならないため、ある操作が失敗しても他の操作はロールバックされない。

```sql
UPDATE vault_meta SET latest_revision = latest_revision + 1, updated_at = ?1 WHERE id = 1;
INSERT INTO files (path, revision, hash, size, updated_at)
  VALUES (?2, (SELECT latest_revision FROM vault_meta WHERE id = 1), ?3, ?4, ?1)
  ON CONFLICT (path) DO UPDATE SET revision = excluded.revision, hash = excluded.hash,
    size = excluded.size, updated_at = excluded.updated_at
  WHERE files.revision = ?5  -- baseRevision; 0 rows = CAS failure, not an error
  RETURNING path, revision, hash, size;
SELECT path, revision, hash, size FROM files WHERE path = ?;
```

この単一の`INSERT ... ON CONFLICT`文により、新規作成（`baseRevision = 0`）、更新、削除（`hash = NULL`）のすべてを同じ経路で処理できる。`RETURNING`が行を返した場合はCAS成功とみなし、その行を応答の`entry`とする。`WHERE files.revision = ?5`に一致せず`RETURNING`が0行になった場合はCAS失敗として扱い、同一トランザクション内の直後の`SELECT`で得た行を`current`としてクライアントへ返す。CAS失敗によってリビジョン番号に欠番が生じても同期の整合性には影響しない。トゥームストーンをまだ取得していない端末が`baseRevision = 0`で送信した場合は、CAS失敗の応答としてトゥームストーンが`current`に返るため、クライアントは`baseRevision`をトゥームストーンのリビジョンへ更新して再計画する。

`files.size`はクライアントから送信しない。`hash`が非NULLの操作ではWorkersがR2オブジェクト（`head('blobs/<sha256>')`）からサイズを取得して記録し、トゥームストーン（`hash = NULL`）では`size = 0`を記録する。

### 4.2 Cloudflare R2キー設計と遅延GC

- オブジェクトキー: `blobs/<sha256>`
- R2はパスを持たない純粋なコンテンツストアとして扱い、同一内容のファイルは同じキーに集約される。
- 遅延GCと復旧ウィンドウ: ファイルの更新や削除時に古いblobをインラインで削除しない。代わりにCronトリガーで実行する`gc`が、どの`files.hash`からも参照されておらず、かつ一定の猶予期間を超えたblobを削除する。この猶予期間は誤削除時の復旧ウィンドウを兼ねる。なお、R2の[オブジェクトライフサイクルルール](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)はプレフィックス単位で一定日数経過後にオブジェクトを自動失効させられるが、本設計ではD1上の参照有無を照合する必要があるため、削除判定はCronの`gc`で行う。
- 受け入れるコスト: キーにファイルパスを含めないため、CloudflareダッシュボードのR2画面からパス名でファイルを直接特定できなくなる。障害調査や手動復旧時はD1で`SELECT hash FROM files WHERE path = ?`を実行してハッシュを調べ、該当する`blobs/<sha256>`を参照する。

## 5. REST API仕様（Cloudflare Workers）

ベースURL: `https://sync.example.com/api/v1`

すべての`/api`エンドポイントはCloudflare Access通過後、Workers側でも`Cf-Access-Jwt-Assertion`のJWT検証（`kid`、署名、`aud`、`iss`、`exp`、`nbf`）を実施する。

### 5.1 共有ワイヤー型（`src/shared/protocol.ts`）

クライアントとWorkersで共有する型および定数を次に示す。

```ts
type PathKey = string & { readonly __brand: 'PathKey' }  // NFC, '/'-separated, no '..'
type Sha256  = string & { readonly __brand: 'Sha256' }
type Revision = number
interface RemoteEntry { path: PathKey; revision: Revision; hash: Sha256 | null /* null = tombstone */; size: number }
interface ChangesPage { entries: RemoteEntry[]; cursor: Revision; hasMore: boolean }
interface CommitOp    { path: PathKey; baseRevision: Revision; hash: Sha256 | null }
interface CommitRequest  { ops: CommitOp[] }
type CommitResult =
  | { path: PathKey; ok: true;  entry: RemoteEntry }
  | { path: PathKey; ok: false; current: RemoteEntry }   // compare-and-set failed
interface CommitResponse { results: CommitResult[] }
interface MissingBlobsResponse { missingBlobs: Sha256[] }
const MAX_COMMIT_OPS = 40
```

WorkersのFreeプランでは1実行あたりのサブリクエスト上限が50（[Cloudflare Workers Limits](https://developers.cloudflare.com/workers/platform/limits/)）であり、1操作につき最大1回のR2 `head`を消費するため、`MAX_COMMIT_OPS`は40とし、これを超えるコミットはクライアント側で分割する。

### 5.2 エンドポイント仕様

| メソッド | パス | リクエスト | レスポンス | 概要 |
|---|---|---|---|---|
| GET | `/changes?since=<Revision>&limit=<number>` | クエリパラメータ`since`、`limit` | `ChangesPage` | `since`より大きいリビジョンの変更（トゥームストーンを含む）をページング取得する。 |
| PUT | `/blobs/:sha256` | ファイルバイナリ本体 | 成功ステータス | 本文のSHA-256を検証し、R2の`blobs/<sha256>`へ冪等に保存する。 |
| GET | `/blobs/:sha256` | なし | ファイルバイナリ本体 | R2の`blobs/<sha256>`から内容を取得する。 |
| POST | `/commit` | `{ ops: CommitOp[] }` | `{ results: CommitResult[] }` | 操作単位のCASでD1のメタデータを更新する。 |

各エンドポイントの規則を次に定める。

- 認証（全`/api`ルート）: `Cf-Access-Jwt-Assertion`の検証に失敗した場合は、いずれの`/api`ルートでも401を返す。
- ページングとカーソル規則（`GET /changes`）: `since`は非負整数でなければならず、不正な場合は400を返す。`limit`の既定値は500とし、1〜1000の範囲にクランプする。ページ末尾の後にまだ行が残っている場合、`hasMore`を`true`とする。レスポンスの`cursor`には`vault_meta.latest_revision`ではなく、返却した`entries`の末尾要素の`revision`を設定する（`entries`が空の場合は`since`）。ページングの途中で新たな変更がコミットされても取りこぼさないようにするためである。トゥームストーン（`hash: null`）も`entries`に含める。
- blobの検証・冪等性・取得（`PUT`/`GET /blobs/:sha256`）: `PUT`では`:sha256`が小文字16進数64文字であることを検証し、不正な場合は400を返す。サーバーはリクエストボディのSHA-256を計算して`:sha256`と照合し、不一致であれば400を返し、一致した場合のみ`blobs/<sha256>`へ保存する。同一ハッシュの再送は冪等に成功させる。`GET`では対象のblobが存在しない場合に404を返す。
- 事前検証と操作単位のCAS（`POST /commit`）: いずれの書き込みよりも前にリクエスト全体を検証する。リクエストボディの形式が不正、`ops`の要素数が`MAX_COMMIT_OPS`を超過、`path`がすでに有効な`PathKey`でない（`toPathKey(path) !== path`）、同一の`path`が重複、`baseRevision`が非負整数でない、`hash`が`null`でも小文字16進数64文字でもない、のいずれかに該当する場合は400を返す。次に、`hash`が非NULLの全操作について対応する`blobs/<sha256>`がR2に存在することを確認し、1つでも欠けていればD1へ一切書き込まずに`MissingBlobsResponse`を返して409とする。この場合、クライアントは列挙されたblobをアップロードしてコミットを再試行する。すべての事前検証を通過したら、配列内の全操作を一括成否（all-or-nothing）にせず各`CommitOp`を個別にCAS判定し、4.1節のコミットSQLで成功した操作は`{ path, ok: true, entry }`、失敗した操作は`{ path, ok: false, current }`を返す。

### 5.3 Workersモジュール構成

- `worker/index.ts`: ルーティング。すべての`/api`ルートを`access.ts`経由で処理する。
- `access.ts`: `verifyAccessJwt`によるAccess JWT検証。
- `changes.ts`: `GET /changes`ハンドラ。
- `blobs.ts`: `PUT /blobs/:sha256`および`GET /blobs/:sha256`ハンドラ。
- `commit.ts`: `POST /commit`ハンドラ。
- `db.ts`: D1のSQL文のみを集約するモジュール。
- `gc.ts`: Cronトリガーで動作するR2遅延GC。

## 6. クライアント同期アルゴリズム（3-way diff）

### 6.1 状態の所有者

| 状態 | 所有者 |
|---|---|
| パスから内容への対応（path -> content） | D1の`files`テーブルのみ（R2は純粋なコンテンツストア） |
| グローバルリビジョンカウンタ | D1の`vault_meta`テーブル |
| 端末ごとのマージベース（Base状態）とカーソル | クライアントの`sync-state.json` |
| `PathKey`（NFC）とディスク上の表記（macOSのNFDなど）の対応 | クライアントのローカルVaultアダプタ（`LocalVault`）のみ |
| 同期の実行状態（実行中か否か） | クライアントの`scheduler`のみ |
| 認証トークン | クライアントの`TokenSource`のみ |

### 6.2 クライアントモジュール境界

```ts
// core/ — pure, no I/O
interface BaseEntry  { revision: Revision; hash: Sha256 | null; mtime: number; size: number }
interface LocalEntry { hash: Sha256; mtime: number; size: number }
type Action =
  | { kind: 'push';        path: PathKey; baseRevision: Revision; hash: Sha256 }
  | { kind: 'pushDelete';  path: PathKey; baseRevision: Revision }
  | { kind: 'pull';        path: PathKey; remote: RemoteEntry }
  | { kind: 'deleteLocal'; path: PathKey; remote: RemoteEntry; expectedHash: Sha256 }
  | { kind: 'conflict';    path: PathKey; remote: RemoteEntry; localHash: Sha256 } // keep local as a copy, then pull
  | { kind: 'adopt';       path: PathKey; remote: RemoteEntry }                    // local == remote: update base only
function reconcile(base: Map<PathKey, BaseEntry>, local: Map<PathKey, LocalEntry>,
                   remote: Map<PathKey, RemoteEntry>): Action[]
function toPathKey(raw: string): PathKey            // NFC + validation, the only constructor
function conflictName(p: PathKey, now: Date): PathKey   // <name>.conflict-<YYYYMMDD-HHmmss>.<ext>
function findCaseCollisions(paths: Iterable<PathKey>): PathKey[][] // groups of 2+ PathKeys equal under toLowerCase()
// ports: LocalVault (scan with mtime/size cache, read, write/remove with expected-hash check throwing LocalChanged, rename),
//        Remote (changes, getBlob, putBlob, commit), SyncState (load/save cursor+base), TokenSource (headers, onUnauthorized)
// engine: syncOnce(deps) ; scheduler: single-flight + one coalesced rerun
```

- `core`: I/Oを持たない純粋ロジック（`reconcile`、`toPathKey`、`conflictName`、`findCaseCollisions`）。Obsidian API、Node組み込みモジュール、Workers APIをインポートしない。
- `ports`: 外部I/Oの抽象インターフェース群（`LocalVault`、`Remote`、`SyncState`、`TokenSource`）。ディスク上のパス表記（macOSのNFDなど）を扱うのは`LocalVault`実装のみとし、他の層はすべて`PathKey`で統一する。`TokenSource`を参照するのはHTTPアダプタ（`Remote`実装）のみとする。
- `engine`: `syncOnce(deps)`として1回分の同期サイクルを実行する。
- `scheduler`: 単一実行（single-flight）を保証し、実行中に発生した再実行要求を完了後の1回分へ統合する（one coalesced rerun）。

### 6.3 ローカル状態管理とチェックポイント永続化

各端末のプラグインは、カーソルとファイルごとのマージベース（`BaseEntry`）をローカル（`.obsidian/plugins/<plugin-id>/sync-state.json`）に保存する。

```json
{
  "cursor": 42,
  "base": {
    "notes/example.md": {
      "revision": 40,
      "hash": "sha256_of_file",
      "mtime": 1734400000000,
      "size": 1234
    }
  }
}
```

同期の途中やチェックポイント単位で`sync-state.json`を保存してよい。クラッシュからの復帰やレスポンス喪失後の再実行でも、ローカルとリモートの内容ハッシュが一致していれば`reconcile`が`adopt`を選び、同一内容の競合コピーを作らずBaseだけを更新して自己修復する。そのためカーソル更新のタイミングに厳密な原子性は不要である。

### 6.4 同期前処理・正規化・除外・パス衝突

- Unicode正規化と`PathKey`: すべてのファイルパスは唯一のコンストラクタである`toPathKey`でNFC正規化およびバリデーション（`/`区切り、`..`禁止）を行う。macOSのNFDとAndroid/WindowsのNFCの差異は`LocalVault`アダプタ内で吸収する。
- `mtime`/`size`キャッシュとハッシュ計算: `LocalVault`のスキャン時は、前回の`BaseEntry`と`mtime`および`size`が一致するファイルのハッシュ再計算を省略し、キャッシュ済みの`hash`を再利用する。変化があったファイルのみWeb Crypto APIの`crypto.subtle.digest("SHA-256", buffer)`でSHA-256を計算する。
- 除外ルール: プラグイン自身のディレクトリ（`.obsidian/plugins/<plugin-id>/`）は`sync-state.json`およびトークンを含む`data.json`を格納するため、常に同期対象から除外する。加えて、`.obsidian/`フォルダ（設定同期を任意にする場合）、`.trash/`、一定サイズ（例: 25MB）を超えるファイルも同期対象から除外する。
- 大文字・小文字のみが異なるパス衝突: 大文字・小文字を区別しないファイルシステム（macOSやWindowsのデフォルト）と区別するファイルシステムの間で、大文字・小文字だけが異なる別パスが存在する場合は、上書きせずに衝突として検知してユーザーへ報告する。

### 6.5 同期手順と3-way判定マトリクス

- リモート差分取得: `GET /changes?since=<cursor>&limit=<N>`を`hasMore`が`false`になるまで繰り返し、返却された`cursor`を次の`since`に渡してリモート変更マップを構築する。
- ローカルスキャン: `LocalVault`が`mtime`/`size`キャッシュを用いて現在のローカルファイル一覧とSHA-256ハッシュを取得する。
- 3-way判定マトリクス（`reconcile`）: 各パスについて「前回マージベース（Base）」「現在ローカル（Local）」「リモート最新（Remote）」を比較し、次の表に従って処理する。

| Local (vs Base) | Remote (vs Base) | アクション |
|---|---|---|
| 変更なし | 変更なし | 何もしない |
| 変更あり/新規 | 変更なし | `push`: 必要に応じて`PUT /blobs/:sha256`の後に`POST /commit`を実行し、成功後Baseを更新する。 |
| 削除 | 変更なし | `pushDelete`: `hash: null`で`POST /commit`を実行し、成功後Baseをトゥームストーンへ更新する。 |
| 変更なし（ローカルファイルなし、または内容ハッシュ不一致） | 変更あり/新規 | `pull`: `GET /blobs/:sha256`で取得し、期待ハッシュ検証のうえローカルへ書き込み、Baseを更新する。 |
| 変更なし（ローカルファイルあり、かつ内容ハッシュ一致） | 変更あり | `adopt`: ダウンロードも書き込みも行わず、Baseのみをリモート状態へ更新する。 |
| 変更なし（ローカルファイルあり） | 削除（`hash = null`） | `deleteLocal`: `expectedHash`検証のうえローカルファイルを削除し、Baseをトゥームストーンへ更新する。 |
| 変更なし（ローカルファイルなし: Baseなし、またはBaseがトゥームストーン） | 削除（`hash = null`） | `adopt`: ローカル操作は行わず、Baseにトゥームストーンを記録する。 |
| 変更あり/新規 | 変更あり/新規（内容ハッシュ一致） | `adopt`: 書き込みも競合コピー作成も行わず、Baseのみをリモート状態へ更新する（双方削除で一致した場合も同様）。 |
| 変更あり/新規 | 変更あり/新規（内容ハッシュ不一致） | `conflict`: ローカル版を`<name>.conflict-<YYYYMMDD-HHmmss>.<ext>`として別名退避したうえで、リモート版をローカルへ書き込みBaseを更新する。 |
| 変更あり/新規 | 削除（`hash = null`） | ローカルの変更を残し、トゥームストーンのリビジョンを`baseRevision`として`push`する。 |
| 削除 | 変更あり | `pull`: リモートの変更を優先してローカルへ復元し、Baseを更新する。 |

- 単一の競合判定経路: `POST /commit`の結果に`ok: false`が含まれた場合、応答の`current`をリモートマップへ反映し、対象パスに対して`reconcile`を再実行する。競合判定を`reconcile`以外の別経路へ分岐させない。
- ローカル書き込み前の期待ハッシュ検証: `LocalVault`の書き込みおよび削除は、実行直前に現在のローカルファイルのハッシュが期待値と一致することを検証する。計画から書き込みまでの間にユーザーが編集して内容が変わっていた場合は`LocalChanged`エラーを送出して処理を中止し、次回の同期実行で再試行する。これにより、進行中のユーザー編集の上書きを防ぐ。
- チェックポイント保存: 各処理の区切りおよび同期完了時に`SyncState`を通じて`sync-state.json`を保存する。

## 7. モバイル（Capacitor）実装制約および配布設計

### 7.1 実装上の厳守事項

- Node.jsモジュール使用禁止: `fs`、`path`、`crypto`、`Buffer`等は一切インポートしない。ビルド設定（esbuild等）でNode組み込みモジュールがバンドルされないよう検証する。
- HTTPクライアント: 標準の`fetch`ではなく、Obsidian APIの`requestUrl`を使用する（モバイル環境でのCORS制約回避およびカスタムヘッダー送信の安定化のため）。
- ファイルI/O: `app.vault.adapter`の`readBinary`、`writeBinary`、`remove`、`mkdir`を使用する。
- 排他制御: 同期処理の多重起動を防ぐため、`scheduler`が単一実行（single-flight）を管理し、実行中にフォアグラウンド復帰や手動トリガーが重なった場合は完了後の1回の再実行へ統合する（one coalesced rerun）。
- サイズ上限: Workersのメモリおよびリクエスト制限を考慮し、1ファイルあたりの同期上限を25MB程度に設定し、超過ファイルはスキップしてユーザーへ通知する。

### 7.2 ビルドおよびモバイル配布フロー

- GitHubリポジトリ（プライベート可）を作成し、リリース時にmain.js、manifest.json（"isDesktopOnly": false）、styles.cssをGitHub Releasesへアップロードする。
- デスクトップ・モバイル双方のObsidianにBRATプラグインを導入し、対象リポジトリを登録することで、ビルド成果物の配布およびアップデートを統一管理する。

## 8. テスト観点（最低限の検証項目）

- 認証: モバイルブラウザ（Safari/Chrome）からAccessログイン後、ボタンタップでObsidianに戻りJWTが保存されること。`cf-access-token`ヘッダーでAPI通信でき、期限切れ時に401/302を検知し再ログイン導線が出ること。
- Unicode正規化: macOSで作成した濁点付き日本語ファイル名（例: テスト_がぎぐげご.md）をAndroid/iOSで編集・同期しても重複ファイルが生成されないこと。
- 競合退避: オフライン状態で2端末から同一ファイルを編集し、順次オンライン復帰して同期した際、両方の内容が失われず.conflict-...ファイルが生成されること。
- 削除伝播: 端末Aで削除したファイルが、端末Bの同期時に復活せず正しく削除されること。
- R2遅延GC: ファイル更新および削除の直後は古いblobがR2に残り猶予期間内に復旧でき、猶予期間経過後のCron実行（`gc`）でどの`files.hash`からも参照されていないblobのみが削除されること。
- 決定論的シミュレーションテスト: 乱数シードを固定したシミュレーションで`core`と`engine`を結合実行し、複数端末の並行編集・削除・クラッシュ・レスポンス喪失・書き込み直前のローカル編集（`LocalChanged`）を再現してもデータ消失が起きず全端末が収束すること。
