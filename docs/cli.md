[English](cli.md) · [日本語](cli.ja.md)

# tc-books command line

`tc-books` is another way into the same application as the web app and its MCP server. You can add and review entries, print reports, exchange backups with the app, keep your books in sync with the app on other devices through MistVault, and serve the book tools to an MCP client.

The CLI keeps a library on your computer. The library holds the app's own localStorage keys and values, and the CLI runs the app's own store code on it. An edit from the CLI therefore records the same change information (per-record revisions and deletion markers) as an edit in the app, and the two merge cleanly.

## Install

Node.js 22.16 or later is required, because the library is a SQLite file read through `node:sqlite`.

```sh
npm ci && npm run build && npm link
tc-books --help
```

Everything except `vault sync` works offline. `vault sync` needs Chrome, Edge or Chromium (see [Sync with MistVault](#sync-with-mistvault)).

## Quick start

```sh
tc-books books
tc-books add 2026-03-01 Salary --debit bank=300,000 --credit salary=300000
tc-books expense 1200 food --description Groceries
tc-books entries
tc-books report income-statement --month 2026-03
tc-books report balance-sheet
```

A new library starts like a new app install, with one book, 「家計」 (id `default`, kind household), which is the selected book. Add more with `tc-books book add`.

## Library location

The library is the file `books.sqlite` in a directory. By default it is `$TC_BOOKS_DIR`, otherwise `tc-books` inside your data directory (`$XDG_DATA_HOME` or `~/.local/share` on Linux, `~/Library/Application Support` on macOS, `%LOCALAPPDATA%` on Windows). Use `--dir <path>` to choose another one. Relative paths are resolved from the current directory. A library made by a newer version of tc-books is refused.

A library made by tc-books CLI 0.1, which used separate tables, is converted automatically the first time it is opened. Book ids, entries, custom accounts and the default book are kept.

## Choosing a book

Commands that work on one book take `--book <book>`. Without it the CLI uses the book chosen with `tc-books book use`, which is the app's selected book. Books, entries and accounts can be given as an id or as the first 4 or more characters of an id. A book can also be given by its exact name and an account by its code.

The last book, and books with records of receipts or received documents, cannot be deleted.

## Commands

| Command | What it does |
| --- | --- |
| `books` | List books; `*` marks the one used without `--book` |
| `book add <name> [--kind household\|circle\|business]` | Create a book |
| `book rename <book> <name>` | Rename a book |
| `book kind <book> <kind>` | Change a book's kind |
| `book use <book>` | Choose the selected book |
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
| `receipts [--from D] [--to D] [--min YEN] [--max YEN] [--payer T] [--status active\|void\|corrected\|reissued]` | List receipts and refund documents |
| `received [--from D] [--to D] [--min YEN] [--max YEN] [--partner T] [--status active\|void\|corrected]` | List received documents |
| `receipt get <receipt>` | Show one receipt or refund document and its history |
| `receipt verify [--against <backup.json>]` | Check receipt history and the linked journal entries |
| `receipt repair` | Restore journal entries from receipt history and list cases for manual review |
| `report trial-balance [--from D] [--to D]` | Trial balance |
| `report income-statement [--from D] [--to D] [--month YYYY-MM]` | Income statement |
| `report balance-sheet [--as-of D]` | Balance sheet (default today) |
| `report monthly <YYYY-MM>` | Monthly summary |
| `ledger <account> [--from D] [--to D]` | Postings of one account with a running balance |
| `export <file> [--book B]` | Write a backup JSON (all books unless `--book`) |
| `import <file>` | Merge a backup JSON |
| `vault status` | Show the MistVault settings |
| `vault enable` / `vault disable` | Turn MistVault on (with a new code, or the one kept) or off |
| `vault code` | Show the secret code to enter in the app on another device |
| `vault import <file>` | Use the code of another device (`-` reads it from standard input) |
| `vault room <auto\|room>` | Choose the room of the mistl node that keeps the vault |
| `vault sync [--watch] [--wait <seconds>]` | Sync once, or keep syncing until Ctrl+C |
| `mcp` | Serve the MCP tools over standard input and output |
| `mcp access [<book> <scope>]` | Show or set what MCP clients may do with a book |
| `mcp history [--book B]` | List changes made through MCP, newest first |
| `mcp undo <change> [--book B]` | Undo one of those changes |

Dates are `YYYY-MM-DD`. Entries are checked like in the app: they must balance, use existing, non-archived accounts and positive whole-yen amounts. Pass `-` instead of a file to read standard input or write standard output.

## Help, JSON output and exit codes

The options `--json`, `--dir` and `-h`/`--help` may come before the command. `tc-books <command> --help` or `tc-books help <command>` shows one command. `tc-books help --json` lists every command with its arguments and options, which is useful for agents.

With `--json`, results are printed to standard output as JSON, and errors go to standard error as `{"error", "exitCode"}`. Notes and progress always go to standard error.

| Exit code | Meaning |
| --- | --- |
| 0 | Done |
| 1 | Could not be done |
| 2 | Wrong use: unknown command or option, or the wrong number of arguments |

## Receipts

`receipts`, `received`, `receipt get`, `receipt verify` and `receipt repair` accept `--book <book>` and `--json`. The date range of `receipts` and `received` applies to the transaction date (the refund date for a refund document). Date and amount bounds are inclusive, amounts are non-negative whole yen, `--payer` matches part of the payer's name and `--partner` part of the other party's name.

`receipts` has a kind column that tells receipts, qualified refund invoices and refund statements apart. `received` shows the transaction date, other party, amount, type, status, file name and id. It does not write out the files. Use the app to add, correct or void received documents.

`receipt get` accepts a receipt number, an id or a unique id prefix of at least four characters. It shows the receipt's history, linked journal entry and estimated stamp duty. It also shows the line items if there are any, the original receipt for a refund document, and the amount refunded for a receipt with refunds. Older receipts may lack the information needed for a stamp duty estimate.

`receipt verify` reports the log fingerprint, event and problem counts, signers, and any problems in the log or the linked entries. It prints the report to standard output even when problems cause exit code 1. To detect missing history, pass an earlier app or CLI JSON backup with `--against`. The command uses the book with the same id, or the only book with receipt events when the id is absent.

`receipt repair` restores missing or changed entries when the receipt history has a snapshot. It lists cases that need a person to decide. A linked entry's date and total are locked, and the entry cannot be deleted. Use the app to issue, void or correct receipts, to issue refund documents and to render originals.

## Exchanging files with the app

The CLI and the app exchange books as JSON files (MultiBookBundle v2). The CLI does not read or write ZIP files; only the app does. The app's buttons are in **Settings → Backup**.

| File | CLI | App |
| --- | --- | --- |
| JSON | `export` and `import` | **Export JSON** and **Import JSON / ZIP** |
| ZIP (one book with its receipt originals and received files) | Not supported | **Save this ledger with its documents (ZIP)** and **Import JSON / ZIP** |

- App to CLI: choose **Export JSON** in the app, then run `tc-books import <file>`.
- CLI to app: run `tc-books export <file>`, then choose **Import JSON / ZIP** in the app and select the JSON file.
- App to app, with originals and received files: save a ZIP for each book in one app, then import each ZIP in the other.

JSON backups include each book's receipt events (including the records of received documents) when present, but not the original images or received files. `import` reports how many receipt events it added. Older JSON backups can still be imported.

Importing only adds and updates; it never deletes. Books are matched by id. A book that is not known locally is created with a new id, and importing the same file again merges into that book instead of creating another. Use [MistVault](#sync-with-mistvault) when deletions should be carried over.

## Sync with MistVault

MistVault keeps an encrypted backup of your books on your mistl node and syncs them with the app on your other devices. The settings are the app's: the code shown in the app's **Settings → Backup** works in the CLI, and the other way around. The mistl node must be online.

Use this version or later on every device and CLI that shares a book with receipts. Versions without receipt history refuse to load a book's vault once it contains that history, and leave the vault intact. Versions that have receipt history but not refunds and received documents skip the records of received documents and treat a refund document as an ordinary receipt.

Set it up in one of two ways:

1. `tc-books vault enable`, then `mistl escrow rooms add <room shown by vault status>`, then `tc-books vault sync`.
2. Take the code from the app: `tc-books vault import -` (paste the code), then `tc-books vault sync`.

`vault sync` starts an installed Chrome, Edge or Chromium in the background, with no window and not your user profile. It runs the app's own MistVault and ledger-sharing code there on a copy of the library. It restores the personal vault (the list of books), restores and saves the vault of each ledger, including shared ledgers already in the library, and then saves the personal vault. Changes are copied back to the library. Progress is printed to standard error as `MistVault: <status>`.

Merging is the app's own. Per record, the later edit wins on every device. Deletions are kept, so another device that still has a deleted entry does not bring it back. Book ids are the same on every device. If a key is changed both by another command and by the vault during a sync, the library's value is kept and the vault's record is merged again in the next round.

`--wait <seconds>` sets how long to wait for the mistl node (default 60). `--watch` keeps running until Ctrl+C: edits made meanwhile by other tc-books commands (or an MCP client) are saved within seconds, other devices' edits are fetched every minute, and a last sync runs when you stop. If the mistl node stops answering, a round gives up after `--wait` seconds and the next one tries again a minute later, so Ctrl+C still ends it.

Each sync runs as a new MistLib node, as in TC Presenter, because a mistl node keeps answering the previous run's connection with the same id. This is still needed with the released MistLib (0.8.0-beta.6): in the end-to-end test, keeping the node id between runs loses edits with MistVault 0.4.0, and still does now and then with MistVault 0.4.1, which only asks such a stale connection last. It can go once MistLib recovers a reused node id on its own.

### Environment

| Variable | Use |
| --- | --- |
| `TC_BOOKS_DIR` | Directory of the library |
| `TC_BOOKS_BROWSER` | Path of the Chrome, Edge or Chromium to use for `vault sync` |
| `TC_BOOKS_NO_SANDBOX=1` | Turn off the browser's sandbox where Linux does not allow it; a last resort |
| `TC_BOOKS_RELAYS` | Comma-separated `ws://` or `wss://` relay URLs that replace the public relay list |
| `TC_BOOKS_DEBUG=1` | Print the console of the browser page that runs the engine |

If no browser is installed, run `npx playwright-core install chromium`.

### Browser sandbox

The browser keeps its sandbox. On Ubuntu 23.10 and later, AppArmor lets only programs with a profile of their own make the user namespaces the sandbox needs (`/proc/sys/kernel/apparmor_restrict_unprivileged_userns` is `1`). Google Chrome's package adds such a profile, and `vault sync` tries Chrome first, so installing it is enough. Playwright's Chromium has none; `vault sync` then stops and says so. To let it keep its sandbox, add a profile for it (once, as root):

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

`TC_BOOKS_NO_SANDBOX=1` starts the browser without its sandbox. Use it only where neither is possible: the page runs only the engine of tc-books, but it talks to the network.

## MCP

`tc-books mcp` speaks MCP over standard input and output with the same seven tools as the app. Register it as a stdio server in your MCP client, with the command `tc-books` and the argument `mcp`.

| Tool | Kind |
| --- | --- |
| `list_books`, `list_accounts`, `list_journal_entries`, `get_report` | Read |
| `add_journal_entry` | Write |
| `update_journal_entry`, `delete_journal_entry` | Destructive (editing overwrites recorded data, so it counts with deletion) |

Permissions are set per book with `tc-books mcp access [<book> <scope>]`. Without arguments it lists every book and its scope. The scopes are:

| Scope | Allows |
| --- | --- |
| `none` | Nothing; the book is hidden |
| `read` | Read |
| `write` | Read and add |
| `destructive` | Read, edit and delete |
| `all` | Everything |

A book that has never been set has `read`, as mistl's MCP gateway allows only reading until you approve more. Earlier versions of the CLI gave such a book `write`; if an MCP client of yours adds entries, allow it again with `tc-books mcp access <book> write`. Arguments are checked against each tool's input schema (types, lengths, amounts and the number of lines) before the tool runs. The scopes stay in the library: `vault sync` does not hand them to its browser, and they are not part of the vault, so another device or the network cannot change them. A denied call says which `mcp access` command would allow it. The CLI does not ask before each change; that is up to the client.

`tc-books mcp history [--book]` lists the changes made through MCP, newest first and numbered. `tc-books mcp undo <n>` undoes one while the entry is still as that change left it. This is the same history and undo as the app's MCP settings. Changes made by MCP reach the app through `vault sync`.

In the app, MCP is paired through mistl. Its per-book access labels now read "Read and approved additions" (write) and "Read and approved edits and deletions" (destructive). Because the tool list grew, approvals given in mistl for the old tool list must be renewed.

## Tests

- Unit tests: `npm run test`.
- End to end: `npm run build && MISTL_BIN=<mistl 0.4.0-beta.2 or later> npm run test:e2e`. It runs the web app in a browser, the CLI, the CLI's MCP server and an isolated mistl instance, all on the same machine with a local relay. It covers add, edit and delete across the app, the CLI and MCP; a book created in the CLI appearing in the app with the same id; two libraries converging on the later edit and keeping deletions; and `--watch`. The browser keeps its sandbox; where it cannot start with it the test stops and says so (see "Browser sandbox"), and `TC_BOOKS_NO_SANDBOX=1` runs it without, as a deliberate choice. A last test pairs the app's own MCP with mistl's gateway (`mistl mcp pair`) and calls its tools through `mistl mcp`. When `mistl mcp pair` does not ask to approve the tool list (mistl up to 0.4.0-beta.2), the test approves it with `mistl mcp approve`. `E2E_DEBUG=1` prints the app's console and `E2E_KEEP=1` keeps the temporary directory with mistl's log.

## Not yet supported

- Creating or accepting invitations to shared ledgers. Shared ledgers that are already in the library sync normally.
- The AI features.
