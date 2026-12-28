[English](cli.md) · [日本語](cli.ja.md)

# tc-books コマンドライン

`tc-books` は、Web アプリや MCP と同じアプリケーションを、ターミナルから使うためのもう一つの入口です。仕訳の追加と確認、レポートの表示、アプリとのバックアップのやり取り、MistVault による他の端末のアプリとの同期、MCP クライアント向けの帳簿ツールの提供ができます。

CLI はお使いのコンピューター上にライブラリを持ちます。ライブラリにはアプリ自身の localStorage のキーと値が入っていて、CLI はそれに対してアプリ自身のストアのコードを動かします。そのため、CLI での編集にも、アプリでの編集と同じ変更情報（レコードごとのリビジョンと削除マーカー）が記録され、両者をそのままマージできます。

## インストール

ライブラリは `node:sqlite` で読み書きする SQLite ファイルのため、Node.js 22.16 以降が必要です。

```sh
npm ci && npm run build && npm link
tc-books --help
```

`vault sync` 以外はオフラインで動作します。`vault sync` には Chrome、Edge、Chromium のいずれかが必要です（[MistVault で同期する](#mistvault-で同期する)を参照）。

## クイックスタート

```sh
tc-books books
tc-books add 2026-03-01 給与 --debit bank=300,000 --credit salary=300000
tc-books expense 1200 food --description スーパー
tc-books entries
tc-books report income-statement --month 2026-03
tc-books report balance-sheet
```

新しいライブラリは、アプリを新しくインストールしたときと同じ状態から始まります。帳簿は「家計」（id は `default`、種別は household）が1冊だけあり、選択中の帳簿になっています。帳簿を増やすには `tc-books book add` を使います。

## ライブラリの場所

ライブラリはディレクトリ内の `books.sqlite` です。既定は `$TC_BOOKS_DIR`、なければデータディレクトリ内の `tc-books` です（Linux は `$XDG_DATA_HOME` または `~/.local/share`、macOS は `~/Library/Application Support`、Windows は `%LOCALAPPDATA%`）。`--dir <path>` で別の場所を指定できます。相対パスはカレントディレクトリ基準です。新しい版の tc-books で作られたライブラリは開けません。

別々のテーブルを使っていた tc-books CLI 0.1 のライブラリは、最初に開いたときに自動で変換されます。帳簿の id、仕訳、独自の科目、既定の帳簿はそのまま引き継がれます。

## 帳簿の選び方

1つの帳簿を扱うコマンドは `--book <book>` を受け付けます。省略すると `tc-books book use` で選んだ帳簿を使います。これはアプリで選択中の帳簿と同じものです。帳簿・仕訳・科目は id か id の先頭4文字以上で指定できます。帳簿は名前、科目は科目コードでも指定できます。

最後の1冊と、領収書や受け取った書類の記録がある帳簿は削除できません。

## コマンド一覧

| コマンド | 内容 |
| --- | --- |
| `books` | 帳簿の一覧（`*` が `--book` 省略時に使われる帳簿） |
| `book add <name> [--kind household\|circle\|business]` | 帳簿を作成 |
| `book rename <book> <name>` | 帳簿名を変更 |
| `book kind <book> <kind>` | 帳簿の種別を変更 |
| `book use <book>` | 選択中の帳簿を変更 |
| `book delete <book> [--force]` | 帳簿と仕訳を削除（`--force` が必要） |
| `accounts [--all] [--type T]` | 科目の一覧（アーカイブ済みは `--all` のとき） |
| `account add <code> <name> --type T [--quick] [--payment]` | 科目を追加 |
| `account archive <account>` / `account unarchive <account>` | 科目をアーカイブ／元に戻す |
| `entries [--from D] [--to D] [--account A] [--limit N]` | 仕訳を新しい順に一覧 |
| `get <entry>` | 仕訳を1件表示 |
| `add <date> <description> --debit A=AMOUNT --credit A=AMOUNT [--memo M]` | 仕訳を追加。行を増やすには指定を繰り返します。金額は円単位の整数で、カンマ可 |
| `add -` | 標準入力の JSON から追加：`{"date", "description", "lines": [{"accountId", "debit", "credit"}], "memo"}`（`accountId` は科目コードも可） |
| `expense <amount> <category> [--method A] [--date D] [--description T] [--memo M]` | 支出を記録。支払い方法の既定は最初の支払い用科目 |
| `income <amount> <category> [...]` | 収入を記録 |
| `edit <entry> [--date D] [--description T] [--memo M] [--debit ...] [--credit ...]` | 仕訳を変更。`--debit`／`--credit` を指定すると全行を置き換えます |
| `delete <entry>` | 仕訳を削除 |
| `receipts [--from D] [--to D] [--min YEN] [--max YEN] [--payer T] [--status active\|void\|corrected\|reissued]` | 領収書と返還の書類を一覧表示 |
| `received [--from D] [--to D] [--min YEN] [--max YEN] [--partner T] [--status active\|void\|corrected]` | 受け取った書類を一覧表示 |
| `receipt get <receipt>` | 領収書か返還の書類1件と、その履歴を表示 |
| `receipt verify [--against <backup.json>]` | 領収書の履歴と紐づく仕訳を検証 |
| `receipt repair` | 領収書の履歴から仕訳を復元し、個別に判断が必要なものを表示 |
| `report trial-balance [--from D] [--to D]` | 試算表 |
| `report income-statement [--from D] [--to D] [--month YYYY-MM]` | 損益計算書 |
| `report balance-sheet [--as-of D]` | 貸借対照表（既定は今日） |
| `report monthly <YYYY-MM>` | 月次サマリー |
| `ledger <account> [--from D] [--to D]` | 1科目の元帳（残高つき） |
| `export <file> [--book B]` | バックアップ JSON を書き出し（`--book` なしは全帳簿） |
| `import <file>` | バックアップ JSON を取り込み（マージ） |
| `vault status` | MistVault の設定を表示 |
| `vault enable` / `vault disable` | MistVault をオン（新しいコード、または保存済みのコードで）／オフにする |
| `vault code` | 他の端末のアプリに入力する秘密のコードを表示 |
| `vault import <file>` | 他の端末のコードを使う（`-` で標準入力から読む） |
| `vault room <auto\|room>` | 金庫を預かる mistl ノードのルームを選ぶ |
| `vault sync [--watch] [--wait <seconds>]` | 1回同期する、または Ctrl+C まで同期し続ける |
| `mcp` | 標準入出力で MCP ツールを提供 |
| `mcp access [<book> <scope>]` | MCP クライアントに許す操作を帳簿ごとに表示／設定 |
| `mcp history [--book B]` | MCP 経由の変更を新しい順に一覧 |
| `mcp undo <change> [--book B]` | その変更を1件取り消す |

日付は `YYYY-MM-DD` です。仕訳はアプリと同じ検証を受けます（貸借一致、存在しアーカイブされていない科目、正の整数円）。ファイルの代わりに `-` を渡すと標準入力から読み、標準出力に書き出します。

## ヘルプ、JSON 出力、終了コード

`--json`、`--dir`、`-h`/`--help` はコマンドの前に置くこともできます。`tc-books <command> --help` または `tc-books help <command>` で1つのコマンドのヘルプを表示します。`tc-books help --json` は全コマンドの引数とオプションを一覧にします。エージェントから使うときに便利です。

`--json` を付けると、結果は標準出力に JSON で、エラーは標準エラー出力に `{"error", "exitCode"}` として出力されます。補足メッセージや進捗は常に標準エラー出力に出ます。

| 終了コード | 意味 |
| --- | --- |
| 0 | 完了 |
| 1 | 実行できなかった |
| 2 | 使い方の誤り（不明なコマンドやオプション、引数の数の誤り） |

## 領収書

`receipts`、`received`、`receipt get`、`receipt verify`、`receipt repair` では `--book <book>` と `--json` が使えます。`receipts` と `received` の日付指定は取引日(返還の書類では返還日)で絞り込みます。日付も金額も指定した範囲の両端を含み、金額は0以上の整数円で指定します。`--payer` は支払者名の一部、`--partner` は取引先の一部で検索します。

`receipts` は種類の列で、領収書、適格返還請求書、返金明細書を区別します。`received` は取引日、取引先、金額、種類、状態、ファイル名、ID を表示します。ファイルそのものは書き出しません。受け取った書類の登録・訂正・取消はアプリで行ってください。

`receipt get` では領収書番号、ID、または領収書を一意に特定できる ID の先頭4文字以上で指定できます。履歴、紐づく仕訳、印紙税額の目安を表示します。明細があれば明細を、返還の書類では元の領収書を、返還がある領収書では返還済みの金額も表示します。旧形式の領収書では印紙税額の判定に必要な情報がないため、目安は表示できません。

`receipt verify` は、履歴のフィンガープリント、イベント数、署名者、履歴と仕訳の問題点を表示します。問題が見つかった場合も結果を標準出力に表示し、終了コードは 1 になります。履歴の欠落を確認するには、アプリまたは CLI で以前に書き出した JSON を `--against` で指定します。バックアップの中から同じ ID の帳簿を使います。同じ ID の帳簿がなく、領収書の履歴を含む帳簿が1冊だけなら、その帳簿を使います。

`receipt repair` は、領収書の履歴に仕訳の記録が残っていれば、欠落した仕訳や変更された仕訳を復元します。個別に判断が必要なものは一覧に表示します。領収書に紐づく仕訳の日付と合計額は変更できず、仕訳自体も削除できません。領収書の発行・取消・訂正、返還の書類の発行、原本の表示はアプリで行ってください。

## アプリとのファイルのやり取り

CLI とアプリの間では、帳簿を JSON ファイル（MultiBookBundle v2 形式）でやり取りします。ZIP の書き出しと読み込みができるのはアプリだけで、CLI は ZIP に対応していません。アプリのボタンは**設定 → バックアップ**にあります。

| ファイル | CLI | アプリ |
| --- | --- | --- |
| JSON | `export` と `import` | **JSONを書き出す**と **JSON / ZIPを読み込む** |
| ZIP（1冊の帳簿と、領収書の原本や受け取ったファイル） | 非対応 | **この帳簿と証憑をまとめて保存 (ZIP)** と **JSON / ZIPを読み込む** |

- アプリから CLI へ：アプリで **JSONを書き出す**を選び、`tc-books import <file>` を実行します。
- CLI からアプリへ：`tc-books export <file>` を実行し、アプリの **JSON / ZIPを読み込む**でその JSON を選びます。
- 原本や受け取ったファイルも含めてアプリからアプリへ：帳簿ごとに ZIP を保存し、移す先のアプリでそれぞれ読み込みます。

JSON のバックアップには、帳簿ごとの領収書の履歴(受け取った書類の記録を含む)も含まれますが、原本画像や受け取ったファイルは含まれません。`import` は取り込みで追加された領収書イベントの件数を表示します。旧形式の JSON バックアップも引き続き取り込めます。

取り込みは追加と更新だけで、削除はしません。帳簿は id で照合します。手元にない帳簿は新しい id で作られ、同じファイルをもう一度取り込むと、新しく作らずにその帳簿へマージされます。削除も引き継ぎたいときは [MistVault](#mistvault-で同期する) を使ってください。

## MistVault で同期する

MistVault は、帳簿を暗号化して mistl ノードに預け、他の端末のアプリと同期する仕組みです。設定はアプリと共通で、アプリの**設定 → バックアップ**に表示されるコードは CLI でも使え、CLI のコードもアプリで使えます。mistl ノードがオンラインである必要があります。

領収書のある帳簿を共有するすべての端末で、アプリと CLI をこのバージョン以降に更新してください。領収書の履歴に対応していない版では、その履歴を含む帳簿の金庫を読み込めません。その帳簿の同期は中止され、金庫の内容はそのまま保たれます。履歴に対応していても、返還と受け取った書類に対応していない版は、受け取った書類の記録を読み飛ばし、返還の書類を通常の領収書として扱います。

設定の手順は2通りあります。

1. `tc-books vault enable` を実行し、`mistl escrow rooms add <vault status に表示されたルーム>` を実行して、`tc-books vault sync` を実行します。
2. アプリのコードを使います。`tc-books vault import -` でコードを貼り付け、`tc-books vault sync` を実行します。

`vault sync` は、インストール済みの Chrome、Edge、Chromium をバックグラウンドで起動します（ウィンドウは開かず、ユーザープロファイルも使いません）。その中で、ライブラリのコピーに対してアプリ自身の MistVault と帳簿共有のコードを動かします。まず個人用の金庫（帳簿の一覧）を復元し、次に各帳簿の金庫（ライブラリにある共有帳簿も含む）を復元して保存し、最後に個人用の金庫を保存します。変更はライブラリに書き戻されます。進捗は標準エラー出力に `MistVault: <状態>` として表示されます。

マージはアプリと同じ仕組みです。レコードごとに、どの端末でも後から行った編集が優先されます。削除は記録として残るため、削除した仕訳を持ったままの別の端末から復活することはありません。帳簿の id はどの端末でも同じです。同期中に、あるキーが別のコマンドと金庫の両方から変更された場合は、ライブラリの値が残り、金庫側の記録は次の回でもう一度マージされます。

`--wait <seconds>` は mistl ノードを待つ時間です（既定は 60 秒）。`--watch` を付けると Ctrl+C まで動き続けます。その間に他の tc-books コマンド（や MCP クライアント）で行った編集は数秒以内に保存され、他の端末の編集は1分ごとに取得されます。止めるときには最後にもう一度同期します。mistl ノードが応答しなくなった場合、その回は `--wait` 秒であきらめ、1分後の次の回でやり直すので、Ctrl+C で止められます。

同期のたびに、TC Presenter と同じく新しい MistLib ノードとして動きます。mistl ノードは、同じ id の前回の接続に応答し続けてしまうためです。公開版の MistLib（0.8.0-beta.6）ではまだ必要です。エンドツーエンドテストでノード id を実行間で使い回すと、MistVault 0.4.0 では変更が届かず、古い接続を後回しにするだけの MistVault 0.4.1 でも、ときどき届きません。MistLib 自身が使い回された id から復旧できるようになれば外せます。

### 環境変数

| 変数 | 用途 |
| --- | --- |
| `TC_BOOKS_DIR` | ライブラリのディレクトリ |
| `TC_BOOKS_BROWSER` | `vault sync` で使う Chrome、Edge、Chromium のパス |
| `TC_BOOKS_NO_SANDBOX=1` | Linux がサンドボックスを許可しない環境で、ブラウザーのサンドボックスを無効にする（最後の手段） |
| `TC_BOOKS_RELAYS` | 公開リレー一覧の代わりに使う、カンマ区切りの `ws://` または `wss://` のリレー URL |
| `TC_BOOKS_DEBUG=1` | エンジンを動かすブラウザーページのコンソールを表示 |

ブラウザーがない場合は `npx playwright-core install chromium` でインストールできます。

### ブラウザーのサンドボックス

ブラウザーはサンドボックスを有効にしたまま動かします。Ubuntu 23.10 以降では、AppArmor のプロファイルを持つプログラムだけが、サンドボックスに必要なユーザー名前空間を作れます（`/proc/sys/kernel/apparmor_restrict_unprivileged_userns` が `1`）。Google Chrome のパッケージはこのプロファイルを追加し、`vault sync` は最初に Chrome を試すので、Chrome を入れればそのまま動きます。Playwright の Chromium にはプロファイルがないため、`vault sync` はその旨を表示して止まります。Chromium でサンドボックスを使うには、プロファイルを追加します（root で一度だけ）。

```sh
sudo tee /etc/apparmor.d/tc-books-chromium <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>
profile tc-books-chromium @{HOME}/.cache/ms-playwright/chromium-*/chrome-linux*/chrome flags=(unconfined) {
  userns,
}
PROFILE
sudo apparmor_parser -r /etc/apparmor.d/tc-books-chromium
```

`TC_BOOKS_NO_SANDBOX=1` はサンドボックスなしでブラウザーを起動します。どちらもできない環境に限って使ってください。ページは tc-books のエンジンしか動かしませんが、ネットワークにはつながります。

## MCP

`tc-books mcp` は標準入出力で MCP を話し、アプリと同じ7つのツールを提供します。MCP クライアントに stdio サーバーとして登録してください（コマンド `tc-books`、引数 `mcp`）。

| ツール | 種類 |
| --- | --- |
| `list_books`、`list_accounts`、`list_journal_entries`、`get_report` | 読み取り |
| `add_journal_entry` | 書き込み |
| `update_journal_entry`、`delete_journal_entry` | 破壊的操作（編集は記録済みのデータを上書きするため、削除と同じ扱い） |

権限は帳簿ごとに `tc-books mcp access [<book> <scope>]` で設定します。引数なしで実行すると、全帳簿とその権限を一覧表示します。scope は次のとおりです。

| scope | 許可する操作 |
| --- | --- |
| `none` | なし（帳簿が見えなくなる） |
| `read` | 読み取り |
| `write` | 読み取りと追加 |
| `destructive` | 読み取り、編集、削除 |
| `all` | すべて |

一度も設定していない帳簿は `read` です。mistl の MCP ゲートウェイが、承認するまで読み取りだけを許すのと同じです。以前の CLI はこうした帳簿に `write` を許していました。MCP クライアントから記録を追加している場合は、`tc-books mcp access <帳簿> write` で許可し直してください。引数は、ツールを動かす前に各ツールの入力スキーマ（型、長さ、金額、行数）で検査します。権限はライブラリにだけ保存されます。`vault sync` のブラウザーには渡さず、金庫にも含まれないため、他の端末やネットワークから変更されることはありません。拒否された呼び出しには、許可するための `mcp access` コマンドが表示されます。CLI は変更のたびには確認しません。それはクライアント側で行ってください。

`tc-books mcp history [--book]` は MCP 経由の変更を、新しい順に番号つきで一覧します。`tc-books mcp undo <n>` は、その変更の直後の状態のままである仕訳に限り、変更を取り消します。アプリの MCP 設定と同じ履歴と取り消しです。MCP で行った変更は `vault sync` でアプリに届きます。

アプリでは、MCP は mistl 経由でペアリングします。帳簿ごとのアクセスの表示は、write が「読み取りと承認済みの追加」、destructive が「読み取りと承認済みの編集・削除」に変わりました。ツールの一覧が増えたため、以前のツール一覧に対して mistl で行った承認は、あらためて承認し直す必要があります。

## テスト

- ユニットテスト：`npm run test`
- エンドツーエンド：`npm run build && MISTL_BIN=<mistl 0.4.0-beta.2 以降> npm run test:e2e`。ブラウザー上の Web アプリ、CLI、CLI の MCP サーバー、独立した mistl インスタンスを、ローカルのリレーとともにすべて同じマシン上で動かします。アプリ・CLI・MCP をまたいだ追加／編集／削除、CLI で作った帳簿が同じ id でアプリに現れること、2つのライブラリが後からの編集に収束し削除を保つこと、`--watch` を確認します。ブラウザーはサンドボックスを有効にしたまま起動します。起動できない環境ではその旨を表示してテストを止めます（「ブラウザーのサンドボックス」を参照）。`TC_BOOKS_NO_SANDBOX=1` を指定したときだけ、サンドボックスなしで実行します。最後のテストは、アプリ自身の MCP を mistl のゲートウェイとペアリングし（`mistl mcp pair`）、`mistl mcp` からツールを呼びます。`mistl mcp pair` がツール一覧の承認を求めない場合（mistl 0.4.0-beta.2 まで）は、`mistl mcp approve` で承認します。`E2E_DEBUG=1` でアプリのコンソールを表示し、`E2E_KEEP=1` で mistl のログを含む一時ディレクトリを残します。

## 未対応

- 共有帳簿への招待の作成と承諾（すでにライブラリにある共有帳簿は通常どおり同期されます）
- AI 機能
