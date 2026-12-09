[English](cli.md) · [日本語](cli.ja.md)

# tc-books command line

`tc-books` is a command-line tool for the same double-entry books as the app. You can add and review entries, print reports, exchange backups with the app, and serve the book tools to an MCP client. It keeps its own library on your computer and works offline.

## Install

Node.js 22.16 or later is required, because the library is a SQLite file read through `node:sqlite`.

```sh
npm ci && npm run build && npm link
tc-books --help
```

## Quick start

```sh
tc-books book add Home
tc-books add 2026-03-01 Salary --debit bank=300,000 --credit salary=300000
tc-books expense 1200 food --description Groceries
tc-books entries
tc-books report income-statement --month 2026-03
tc-books report balance-sheet
```

## Library location

The library is the file `books.sqlite` in a directory. By default it is `$TC_BOOKS_DIR`, otherwise `tc-books` inside your data directory (`$XDG_DATA_HOME` or `~/.local/share` on Linux, `~/Library/Application Support` on macOS, `%LOCALAPPDATA%` on Windows). Use `--dir <path>` to choose another one. Relative paths are resolved from the current directory. A library made by a newer version of tc-books is refused.

## Choosing a book

Commands that work on one book take `--book <book>`. Without it the CLI uses the book chosen with `tc-books book use`, or the only book. Books, entries and accounts can be given as an id or as the first 4 or more characters of an id. A book can also be given by its exact name and an account by its code.

## Commands

| Command | What it does |
| --- | --- |
| `books` | List books; `*` marks the default |
| `book add <name> [--kind household\|circle\|business]` | Create a book (the first one becomes the default) |
| `book rename <book> <name>` | Rename a book |
| `book kind <book> <kind>` | Change a book's kind |
| `book use <book>` | Choose the default book |
| `book delete <book> [--force]` | Delete a book and its entries; `--force` is required |
| `accounts [--all] [--type T]` | List accounts; archived ones only with `--all` |
| `account add <code> <name> --type T [--quick] [--payment]` | Add an account |
| `account archive <account>` / `account unarchive <account>` | Hide or restore an account |
| `entries [--from D] [--to D] [--account A] [--limit N]` | List entries, newest first |
| `get <entry>` | Show one entry |
| `add <date> <description> --debit A=AMOUNT --credit A=AMOUNT [--memo M]` | Add an entry; repeat the flags for more lines. Amounts are whole yen, commas allowed |
| `add -` | Add an entry from JSON on standard input: `{"date", "description", "lines": [{"accountId", "debit", "credit"}], "memo"}` (`accountId` may be a code) |
| `expense <amount> <category> [--method A] [--date D] [--description T] [--memo M]` | Record an expense. The method defaults to the first payment account |
| `income <amount> <category> [...]` | Record income |
| `edit <entry> [--date D] [--description T] [--memo M] [--debit ...] [--credit ...]` | Change an entry. Giving `--debit` or `--credit` replaces all lines |
| `delete <entry>` | Delete an entry |
| `report trial-balance [--from D] [--to D]` | Trial balance |
| `report income-statement [--from D] [--to D] [--month YYYY-MM]` | Income statement |
| `report balance-sheet [--as-of D]` | Balance sheet (default today) |
| `report monthly <YYYY-MM>` | Monthly summary |
| `ledger <account> [--from D] [--to D]` | Postings of one account with a running balance |
| `export <file> [--book B]` | Write a backup JSON (all books unless `--book`) |
| `import <file>` | Merge a backup JSON |
| `mcp` | Serve the MCP tools over standard input and output |

Dates are `YYYY-MM-DD`. Entries are checked like in the app: they must balance, use existing, non-archived accounts and positive whole-yen amounts. Pass `-` instead of a file to read standard input or write standard output.

## JSON output and exit codes

Add `--json` (also allowed before the command) to print JSON instead of text. The exit code is 0 on success and 1 on any error; errors are printed to standard error as `tc-books: <message>`.

## MCP

`tc-books mcp` speaks MCP over standard input and output with the tools `list_books`, `list_accounts`, `add_journal_entry` and `get_report`. Register it as a stdio server in your MCP client, for example with the command `tc-books` and the argument `mcp`. Unlike the app, the CLI does not ask before it changes anything: a connected client can add entries to any book in the library.

## Exchanging data with the app

- App to CLI: in the app open **Settings → Export JSON**, then run `tc-books import <file>`.
- CLI to app: run `tc-books export <file>`, then in the app open **Settings → Import JSON**.

Importing only adds and updates. Books and entries are matched by id, an imported entry replaces a local one only when it has a newer update time, and entries that do not balance are skipped and counted. Nothing is ever deleted, so deletions are not carried over in either direction.

## Not yet supported

Live sync with shared ledgers and MistVault backups. Use export and import to move data.
