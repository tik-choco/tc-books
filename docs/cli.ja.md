[English](cli.md) · [日本語](cli.ja.md)

# tc-books コマンドライン

`tc-books` は、アプリと同じ複式簿記の帳簿をターミナルで扱うコマンドラインツールです。仕訳の追加と確認、レポートの表示、アプリとのバックアップのやり取り、MCP クライアント向けの帳簿ツールの提供ができます。帳簿はお使いのコンピューター上の専用ライブラリに保存され、オフラインで動作します。

## インストール

ライブラリは `node:sqlite` で読み書きする SQLite ファイルのため、Node.js 22.16 以降が必要です。

```sh
npm ci && npm run build && npm link
tc-books --help
```

## クイックスタート

```sh
tc-books book add 家計
tc-books add 2026-03-01 給与 --debit bank=300,000 --credit salary=300000
tc-books expense 1200 food --description スーパー
tc-books entries
tc-books report income-statement --month 2026-03
tc-books report balance-sheet
```

## ライブラリの場所

ライブラリはディレクトリ内の `books.sqlite` です。既定は `$TC_BOOKS_DIR`、なければデータディレクトリ内の `tc-books` です（Linux は `$XDG_DATA_HOME` または `~/.local/share`、macOS は `~/Library/Application Support`、Windows は `%LOCALAPPDATA%`）。`--dir <path>` で別の場所を指定できます。相対パスはカレントディレクトリ基準です。新しい版の tc-books で作られたライブラリは開けません。

## 帳簿の選び方

1つの帳簿を扱うコマンドは `--book <book>` を受け付けます。省略すると `tc-books book use` で選んだ帳簿、なければ唯一の帳簿を使います。帳簿・仕訳・科目は id か id の先頭4文字以上で指定できます。帳簿は名前、科目は科目コードでも指定できます。

## コマンド一覧

| コマンド | 内容 |
| --- | --- |
| `books` | 帳簿の一覧（`*` が既定） |
| `book add <name> [--kind household\|circle\|business]` | 帳簿を作成（最初の1冊は既定になります） |
| `book rename <book> <name>` | 帳簿名を変更 |
| `book kind <book> <kind>` | 帳簿の種別を変更 |
| `book use <book>` | 既定の帳簿を選択 |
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
| `report trial-balance [--from D] [--to D]` | 試算表 |
| `report income-statement [--from D] [--to D] [--month YYYY-MM]` | 損益計算書 |
| `report balance-sheet [--as-of D]` | 貸借対照表（既定は今日） |
| `report monthly <YYYY-MM>` | 月次サマリー |
| `ledger <account> [--from D] [--to D]` | 1科目の元帳（残高つき） |
| `export <file> [--book B]` | バックアップ JSON を書き出し（`--book` なしは全帳簿） |
| `import <file>` | バックアップ JSON を取り込み（マージ） |
| `mcp` | 標準入出力で MCP ツールを提供 |

日付は `YYYY-MM-DD` です。仕訳はアプリと同じ検証を受けます（貸借一致、存在しアーカイブされていない科目、正の整数円）。ファイルの代わりに `-` を渡すと標準入力から読み、標準出力に書き出します。

## JSON 出力と終了コード

`--json`（コマンドの前でも可）を付けるとテキストの代わりに JSON を出力します。終了コードは成功が 0、エラーが 1 で、エラーは標準エラー出力に `tc-books: <メッセージ>` と表示されます。

## MCP

`tc-books mcp` は標準入出力で MCP を話し、`list_books`、`list_accounts`、`add_journal_entry`、`get_report` を提供します。MCP クライアントに stdio サーバーとして登録してください（コマンド `tc-books`、引数 `mcp`）。アプリと違い、CLI は変更前に確認しません。接続したクライアントはライブラリ内のどの帳簿にも仕訳を追加できます。

## アプリとのデータのやり取り

- アプリから CLI へ：アプリの**設定 → JSON をエクスポート**で書き出し、`tc-books import <file>` を実行します。
- CLI からアプリへ：`tc-books export <file>` を実行し、アプリの**設定 → JSON をインポート**で読み込みます。

取り込みは追加と更新だけです。帳簿と仕訳は id で照合し、取り込む仕訳は更新日時が新しいときだけ手元の仕訳を置き換えます。貸借が合わない仕訳はスキップして件数に数えます。何も削除しないため、削除はどちらの方向にも引き継がれません。

## 未対応

共有帳簿とのリアルタイム同期、および MistVault バックアップ。データの移動にはエクスポートとインポートを使ってください。
