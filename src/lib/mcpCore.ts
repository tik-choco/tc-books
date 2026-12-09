// The TC Books MCP tools (list_books, list_accounts, add_journal_entry,
// get_report) as plain data + handlers over a small data-access interface.
//
// Shared by the app (mcpTools.ts, backed by store.ts and gated by access
// scopes) and the CLI (`tc-books mcp`, backed by sqlite). This module must stay
// free of store / browser / mistlib imports.

import type { Account, BookKind, JournalEntry, JournalLine } from "../types";
import { ALL_STANDARD_CHARTS } from "./chart";
import { calendarDate, entryDebitTotal, newEntryId, nowIso, validateEntry } from "./journalCore";
import { incomeStatement, trialBalance } from "./reportsCore";

export interface BookRef {
  id: string;
  name: string;
  kind: BookKind;
}

/** Where the tools read and write. `B` lets callers keep their richer book type. */
export interface BooksData<B extends BookRef = BookRef> {
  listBooks(): B[];
  /** The selected book, if the host has such a notion. */
  activeBookId(): string | null;
  /** Standard chart merged with custom accounts (archived included). */
  accountsOf(book: B): Account[];
  entriesOf(book: B): JournalEntry[];
  /** false when the entry could not be saved. */
  appendEntry(book: B, entry: JournalEntry): boolean;
}

export interface BooksToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint?: boolean };
  /** Whether the tool takes a bookId argument (hosts gate these per book). */
  bookScoped: boolean;
  run(args: Record<string, unknown>): object;
}

export interface BooksToolsOptions<B extends BookRef> {
  /** list_books shows only these (e.g. books the caller may read). Default: all. */
  visible?: (book: B) => boolean;
}

const bookId = { type: "string", minLength: 1, description: "Book ID from list_books." };
const date = { type: "string", minLength: 10, maxLength: 10, description: "Calendar date in YYYY-MM-DD format." };
const yen = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const lineSchema = {
  type: "object",
  properties: { accountId: { type: "string", minLength: 1 }, debit: yen, credit: yen },
  required: ["accountId", "debit", "credit"],
  additionalProperties: false,
};

/** Resolve an id in a book's accounts, falling back to every standard chart (old data / cross-book display). */
export function accountResolver(accounts: Account[]): (id: string) => Account | undefined {
  return (id) => {
    const found = accounts.find((account) => account.id === id);
    if (found) return found;
    for (const chart of ALL_STANDARD_CHARTS) {
      const fallback = chart.find((account) => account.id === id);
      if (fallback) return fallback;
    }
    return undefined;
  };
}

/** Tool definitions sorted by name. */
export function createBooksTools<B extends BookRef>(data: BooksData<B>, options: BooksToolsOptions<B> = {}): BooksToolSpec[] {
  function requireBook(id: unknown): B {
    const book = data.listBooks().find((item) => item.id === id);
    if (!book) throw new Error("Book not found. Use list_books to find its ID.");
    return book;
  }

  const tools: BooksToolSpec[] = [
    {
      name: "list_books",
      description: "List books and the currently selected book.",
      inputSchema: { type: "object", additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false },
      bookScoped: false,
      run() {
        const books = data.listBooks().filter((book) => options.visible?.(book) ?? true).map(({ id, name, kind }) => ({ id, name, kind }));
        const activeBookId = data.activeBookId();
        return { activeBookId: books.some((book) => book.id === activeBookId) ? activeBookId : null, books };
      },
    },
    {
      name: "list_accounts",
      description: "List accounts for a book. Archived accounts cannot be used in new entries.",
      inputSchema: { type: "object", properties: { bookId }, required: ["bookId"], additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false },
      bookScoped: true,
      run: (args) => ({ accounts: data.accountsOf(requireBook(args.bookId)) }),
    },
    {
      name: "add_journal_entry",
      description: "Add a balanced journal entry in whole yen. Each line has one positive side and one zero side. Requires write access to the book.",
      inputSchema: {
        type: "object",
        properties: {
          bookId, date, description: { type: "string", maxLength: 500 },
          lines: { type: "array", minItems: 2, maxItems: 20, items: lineSchema },
        },
        required: ["bookId", "date", "description", "lines"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      bookScoped: true,
      run(args) {
        const book = requireBook(args.bookId);
        const accounts = data.accountsOf(book).filter((account) => !account.archived);
        const now = nowIso();
        const entry: JournalEntry = {
          id: newEntryId(),
          date: calendarDate(args.date),
          description: String(args.description).trim(),
          lines: args.lines as unknown as JournalLine[],
          source: "manual",
          createdAt: now,
          updatedAt: now,
        };
        const errors = validateEntry(entry, (id) => accounts.find((account) => account.id === id));
        if (!Number.isSafeInteger(entryDebitTotal(entry))) errors.push("The debit total exceeds the supported whole-yen amount.");
        if (errors.length) throw new Error(errors.join("\n"));
        if (!data.appendEntry(book, entry)) throw new Error("The journal entry could not be saved.");
        return { bookId: book.id, entry };
      },
    },
    {
      name: "get_report",
      description: "Get a trial balance with account balances, or an income statement. Dates are inclusive. Amounts are in whole yen.",
      inputSchema: {
        type: "object",
        properties: { bookId, from: date, to: date, report: { enum: ["trial_balance", "income_statement"] } },
        required: ["bookId", "report"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      bookScoped: true,
      run(args) {
        const book = requireBook(args.bookId);
        const from = args.from === undefined ? undefined : calendarDate(args.from);
        const to = args.to === undefined ? undefined : calendarDate(args.to);
        if (from && to && from > to) throw new Error("The start date must be on or before the end date.");
        const entries = data.entriesOf(book);
        const resolveAccount = accountResolver(data.accountsOf(book));
        const range = { from, to };
        const result = args.report === "trial_balance"
          ? { balances: trialBalance(entries, range, resolveAccount) }
          : incomeStatement(entries, range, resolveAccount);
        return { bookId: book.id, report: args.report, from: from ?? null, to: to ?? null, ...result };
      },
    },
  ];
  return tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
