# Session picker spike（Issue #1）

既存の DSH セッションを、開発者が自分の端末で一覧から選び、その一つだけを再開できるかを、
公開インターフェースだけで確かめるスパイク。Agent Link の仕様・ソースがこのリポジトリに無いため、
流用ではなく独立したローカル接続モジュールとして実装し、制約を実測で記録する。

対象バージョン: **dsh 0.2.2-rc.5**（Windows 11 / Node v26.13.1、2026-12-22 実測）。

## 結論（先に要点）

| やりたいこと | 公開インターフェース | 可否 | 根拠 |
| --- | --- | --- | --- |
| 保存済みセッションの再開（SDK） | `session/resume { sessionId }` | 可 | `{}` を返し、以後の `session/prompt` が同じ履歴の続きになる |
| 保存済みセッションの再開（CLI） | `dsh --profile headless --session-id <id> "..."` | 可（同じ cwd・同じプロファイル条件で） | 実測で過去の決定理由を回答 |
| セッション一覧 | SDK / headless には **無い** | 不可 | SDK のメソッドに list が無い。GUI 側の Remote には `session.list` がある |
| 稼働中セッションへの割り込み接続 | SDK | 不可（設計どおり拒否） | `session "..." is already owned by an active write handle` |
| セッションの分岐 | SDK には **無い**。GUI の `session.fork` にはある | 対象外（#1 の範囲外） | `session-fork` は Remote 専用 |
| 検証用 Skill の参照 | SDK / headless | 可 | `<project>/.dsh/skills/<name>/SKILL.md` の検証トークンが回答に載った |

一覧が無いため、候補の表示は保存ストア（`~/.dsh/sessions/<normalized-cwd>/<id>/session.v4.jsonl.zstd`）
を **読み取り専用** で解析して作る。選んだ ID だけを `session/resume` に渡す。
ストアのパス・ヘッダ・タイトルイベントは `@deepseek-ai/dsh-session-persistence-jsonl` の仕様どおり。

## 受け入れ条件との対応（実測 14/14）

`node spike/session-picker/run.mjs` の出力（`.work/results.json` に保存）:

| # | 条件 | 実測 |
| --- | --- | --- |
| 1 | 同ディレクトリの2セッションを用意し、選んだ方だけが過去の決定理由を答えられる | PostgreSQL 側は `PostgreSQL を採用（JSONB と運用実績のため）`、Redis 側は `Redis Streams を採用（遅延と再処理のため）` とだけ回答。相互混入なし |
| 1 | 検証用 Skill の参照も確認 | `session-picker-verify` の検証トークン `SKILL-OK-6412` を回答 |
| 2 | 処理中・削除済み・再開不可を区別し、無断で切り替えない | `live` / `missing` / `unreadable` の3分類で拒否。拒否の前後で候補数が変わらず（新規セッションを作らない） |
| 2 | 元の作業を中断しない | 稼働中セッションを掴んだまま2本目の picker が拒否された後も、1本目は同じ回答を返し続けた |
| 3 | Windows の再現手順・検証コード・結果・制約 | この README と `run.mjs` / `lib/` / `.work/results.json` |

拒否時の実際のメッセージ（DSH が返す文言。分類器はこの文言に依存する）:

```text
live:      session/resume: session "<id>" is already owned by an active write handle
missing:   session/resume: session "<id>" not found
unreadable: session/resume: corrupt Zstandard session log: header frame failed validation: ...
headless (cwd 不一致): session "<id>" was recorded in "<記録時の cwd>", not "<現在の cwd>"
headless (未知 ID):     session "<id>" does not exist; omit --session-id to start a new Session
```

## 再現手順（Windows / PowerShell）

```powershell
cd C:\apps\agent-room

# 1. ローカルのモデルルート（このマシン固有。リポジトリには入れない）
#    既定ルートが未設定だと session/resume は成功しても turn が MISSING_CREDENTIAL で終わる。
#    資格情報サービスが OPENKODO_API_KEY を解決できる環境なら、同梱の雛形をそのまま使える:
node spike/session-picker/run.mjs --patch spike/session-picker/model-route.patch.example.yml
#    別のルートを使う場合は雛形をコピーし、provider/model を差し替えて --patch で渡す。

# 2. 受け入れ実行（SDK プロファイル。フィクスチャ作成→再開→拒否ケースまで）
node spike/session-picker/run.mjs --patch spike/session-picker/model-route.patch.example.yml

# 3. CLI 再開の確認（同じフィクスチャを headless で）
#    headless は資格情報サービスではなく環境変数を見るため、先にキーを渡しておく。
$r = Get-Content spike\session-picker\.work\results.json -Raw | ConvertFrom-Json
Push-Location spike\session-picker\.work\work
dsh --profile headless --patch C:\apps\agent-room\spike\session-picker\model-route.patch.example.yml --json `
  --session-id $r.fixtures.postgres "決定理由を一言で答えてください。"
Pop-Location
```

オプション:

- `--base <dir>` … フィクスチャ作業ディレクトリの親（既定 `spike/session-picker/.work`）
- `--patch <file>` … プロファイルへの patch オーバーレイ（モデルルート用。省略可）

生成物はすべて `spike/session-picker/.work/`（git 管理外）に置く。フィクスチャは
**そのディレクトリ専用のセッションストア bucket を丸ごと作り直す**ので、実行のたびに
前回のフィクスチャは消える（他の cwd のセッションには触れない）。

## 構成

```text
spike/session-picker/
  run.mjs                    受け入れ実行（一覧→選択→再開→拒否3種→結果 JSON）
  fixtures.mjs               フィクスチャ作成（2つの前提＋検証 Skill＋専用 .git）
  lib/dsh-client.mjs         SDK プロトコルの最小クライアント（initialize/resume/prompt/events/shutdown）
  lib/store.mjs              保存ストアの読み取り専用の候補列挙
  model-route.patch.example.yml  モデルルート patch の雛形（キーは書かない）
  .work/                     実行生成物（git 管理外）
```

## わかった制約（実装前に知っておくべきこと）

1. **一覧 API が無い。** SDK は `session/resume` を持つのに list を持たないため、候補列挙は
   保存ストアの解析に依存する。DSH の保存形式（v4/zstd）が変わると一覧が壊れる。
   ストアの場所・命名（`--C-apps-agent-room--` 形式）・ヘッダは仕様化されているが、
   これは「内部実装ではなく保存形式の仕様」であり、バージョン追随が必要。
2. **再開は cwd に固定される。** headless の `--session-id` は「記録時の cwd と現在の cwd が一致」
   しないと拒否する。別 PC のセッションを選ぶ #2 では、cwd を揃えるか SDK で `cwd` を
   指定して初期化する必要がある。
3. **書き込みハンドルは1本。** 稼働中セッションは2本目の `session/resume` が
   `already owned by an active write handle` で拒否される。これは「元の作業を中断しない」
   という要件にそのまま使える（奪いに行かない）。逆に、他のクライアントが掴んでいると
   こちらの再開は失敗するので、UI では「処理中」として扱い、リトライで奪わない。
4. **SDK 実行では `session/title` が書かれなかった。** 一覧のタイトルは
   「最後の `session/title` → 無ければ最初のユーザーメッセージ先頭48文字」で代替した。
   タイトル生成（`session-title-first-prompt-llm`）の有効化はプロファイル構成に依存する。
5. **プロジェクト Skill の根は「最近接の .git 祖先」。** フィクスチャに `.git` が無いと
   `.dsh/skills` がそのプロジェクトに属さず、Skill が使えない。テスト用ワークスペースには
   `git init` が必要（`fixtures.mjs` が行う）。
6. **モデルルートはプロファイル依存。** SDK プロファイルは資格情報サービス経由で
   `OPENKODO_API_KEY` を解決できたが、headless プロファイルは環境変数のみを見た。
   「再開はできるが turn が失敗する」状態を成功と誤認しないよう、`final.reason.kind` まで見る。
7. **`session/prompt` は durable enqueue の受領書。** 応答の `{ messageId }` はモデル結果では
   ない。完了は `turn/end`（SDK）または `final.reason.kind === "completed"`（headless）で判定する。

## 未検証（このスパイクでは扱っていない）

- preset 不一致・subagent セッション・別バージョンで書かれたセッションの拒否
  （DSH 側の仕様には存在するが、ローカルで再現する条件を作っていない）
- GUI（web）の Remote `session.list` / `session.fork` を使う経路（#1 の対象はローカル接続）
- Python SDK からの同一操作
- 別 PC / 別ユーザーのセッション（#2 の範囲。認可は #5）

## 判断理由

- **Agent Link を流用しない**: このリポジトリに実装が無く（docs のみ）、仕様は
  「フォルダを指定してエージェントを起動する」方式で、既存セッションの選択・再開を持たない。
  流用可否を判断する材料が無いため、独立モジュールで検証した。
- **一覧をストア読み取りで作る**: 公開 API に list が無い以上、選択 UI の候補はストアから作る
  しかない。書き込みは一切せず、選択後の再開だけを公開 API に投げる。
- **ID は列挙結果からのみ受け付ける**: `choose()` は候補一覧に無い ID を拒否する。
  外部から渡された ID で任意セッションを開く経路を作らないための最小の防御。
