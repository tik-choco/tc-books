[English](README.md) · [日本語](README.ja.md) · [简体中文](README.zh-CN.md)

# tc-books

tc-books is a browser-based household bookkeeping app built around double-entry accounting. It saves your books in your browser so you can record and review everyday income and expenses.

## Features

- Record income and expenses with quick entry, edit transactions in the journal, and review account balances in the ledger.
- Review monthly cash flow and category breakdowns, and view accounting reports such as the trial balance.
- Import receipt images with optional text recognition, or issue printable receipts.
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

## Connect an MCP client through mistl

An approved connection can list books and accounts and retrieve trial balances and income statements.

1. Start the local gateway with `mistl daemon start`. If its network is off, run `mistl network on`.
2. In tc-books, open **Settings → AI Settings → MCP** and click **Enable MCP**. Run `mistl mcp pair` and enter the one-time code in tc-books. To allow journal additions, use `mistl mcp pair --write` instead. Review and approve the site origin and the `tc-books` tool list in the terminal.
3. Register `mistl` as a local stdio MCP server in your client, with `mcp` as its argument. Keep the tc-books page open while calling its tools. Run `mistl mcp status` to check the connection and approved tools.

MCP starts disabled on each page load. **Disable MCP** stops publication and keeps the pairing for the next time you enable it. **Forget pairing** removes the saved pairing. Journal additions require confirmation in the browser even when the gateway grants write access.

| Tool | Inputs and result |
| --- | --- |
| `tc-books__list_books` | Takes no arguments. Returns book IDs, names, kinds and the selected book ID. |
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
