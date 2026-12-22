[English](README.md) · [日本語](README.ja.md) · [简体中文](README.zh-CN.md)

# tc-books

tc-books is a browser-based household bookkeeping app built around double-entry accounting. It saves your books in your browser so you can record and review everyday income and expenses.

## Features

- Record income and expenses with quick entry, edit transactions in the journal, and review account balances in the ledger.
- Review monthly cash flow and category breakdowns, and view accounting reports such as the trial balance.
- Import receipt images with optional text recognition.
- Issue receipts and keep a copy of each with its history. Corrections, reissues and voids are added without removing the original record. Line items, refund documents, storage of documents you receive, Japanese qualified invoice fields, search, ZIP export and restore, and QR verification are supported. See the [design](docs/receipts-design.ja.md) and the [legal compliance table](docs/receipts-compliance.ja.md) (both in Japanese).
- Back up and restore your books through the encrypted vault in Settings.

Ledger sharing and restore [English](docs/ledger-sharing.en.md) · [日本語](docs/ledger-sharing.md) · [简体中文](docs/ledger-sharing.zh-CN.md)

## Requirements

- Node.js 22.12 or later in the 22.x series, npm, and a web browser.
- Access to the npm registry and GitHub to fetch dependencies on a fresh machine.
- A local static web server to serve the production build. Manual entry needs no environment variables or receipt recognition setup.

## Install and run

From the repository directory, install dependencies and build the app.

```sh
npm ci
npm run build --if-present
```

Serve the generated `dist` directory with a local static web server and open the address shown by that server in your browser.

## First steps

You can change the display language in **Settings**.

1. Close the welcome dialog or follow the setup tour. Receipt recognition can be configured later in Settings.
2. In **Household Book**, choose **Expense** or **Income** under **Quick Entry**. Enter an **Amount** in whole yen, select a **Category** and a **Payment method** or **Receiving account**, and check the **Date**.
3. Click **Add**, then open **Journal** to review the entry.

## Command line

`tc-books` is another interface to the same application. It keeps books in the terminal, exchanges backups with the app, syncs with the app on other devices through MistVault, and serves the book tools over MCP, all with the app's own code and data format. It needs Node.js 22.16 or later. See [docs/cli.md](docs/cli.md).

## Connect an MCP client through mistl

An approved connection can list books and accounts and retrieve trial balances and income statements.

1. Start the local gateway with `mistl daemon start`. If its network is off, run `mistl network on`.
2. In tc-books, open **Settings → AI Settings → MCP** and click **Enable MCP**. Run `mistl mcp pair`, enter the one-time code, and choose the access for each book. The selected book starts with read-only access. To allow journal additions, run `mistl mcp pair --write` and select **Permissions approved in mistl** for the relevant book. Review and approve the site origin and tool list in the terminal.
   - mistl up to 0.4.0-beta.2 does not ask for the tool list there, and tc-books shows **Connected, waiting for approval in mistl**. In another terminal, run `mistl mcp pair-status`, find the row with `phase` `namespace` and `state` `pending`, and run `mistl mcp approve <id>` with its `id` within two minutes. Add `--write` to allow journal additions.
3. Register `mistl` as a local stdio MCP server in your client, with `mcp` as its argument. Keep the tc-books page open while calling its tools. Run `mistl mcp status` to check the connection and approved tools.

Once you enable MCP, tc-books reconnects automatically each time you open the page in the same browser. **Disable MCP** stops publication in every open tab and stays off until you enable it again; the pairing and book permissions are kept. Choose **No access** to revoke access to a book, or **Forget pairing** to revoke the connection's permissions. For an existing pairing, choose which books to share in Settings. If the tool list changes, approve it again in mistl.

**Activity on this browser** shows the journal entries the connection added and when. You can undo an addition while the entry is unchanged.

| Tool | Inputs and result |
| --- | --- |
| `tc-books__list_books` | Takes no arguments. Returns IDs, names, and kinds for shared books. Includes the ID of the selected book when it is shared. |
| `tc-books__list_accounts` | Takes `bookId`. Returns account IDs and details, including archived accounts. |
| `tc-books__add_journal_entry` | Takes `bookId`, `date` (YYYY-MM-DD), `description` and `lines`. Each line has an active `accountId` and whole-yen `debit` and `credit` amounts, with one side zero. The totals must match. Returns the saved entry. |
| `tc-books__get_report` | Takes `bookId`, `report` (`trial_balance` for account balances or `income_statement`), and optional inclusive `from` and `to` dates (YYYY-MM-DD). Returns the report in yen. |

## Troubleshooting

- **Installation fails while fetching a dependency** — Check that npm can reach the registry and that Git can fetch the GitHub dependency.
- **Installation or build reports an unsupported Node.js version** — Run `node -v`. Switch to Node.js 22.12 or later in the 22.x series, then retry.
- **The page is blank when opening the build directly** — Run `npm run preview` after building and open the local HTTP address it prints.
- **「金額を入力してください」 (Enter an amount)** — Enter a positive whole-yen amount in the quick-entry form.
- **Receipt recognition is unavailable** — Check the connection settings for receipt recognition or enter the receipt details manually.
- **Your books appear empty in another browser or at another address** — Bookkeeping records are stored in `localStorage` for each browser profile and origin. Reopen the original browser profile and site address, including the protocol and port.
- **An encrypted backup will not restore** — In **Settings → Backup**, check that you are using the vault code from the original backup. Check that the backup storage provider is online and reachable, then retry the restore.

## License and links

This repository has no license file. See the [tc-books source repository](https://github.com/tik-choco/tc-books).
