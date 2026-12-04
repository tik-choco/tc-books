import type { Provider } from "@tik-choco/mistlib-mcp";
import { toolResult, toolRisk, type ToolDefinition, type ToolHandler, type ToolRisk } from "@tik-choco/mistlib-mcp/mcp";
import type { Book, JournalEntry, JournalLine } from "../types";
import { accountById, allAccounts } from "./accounts";
import { entryDebitTotal, newEntryId, nowIso, validateEntry } from "./journal";
import { incomeStatement, trialBalance } from "./reports";
import { appendMcpEntry, getActiveBookId, loadBooks, loadEntries } from "./store";

const bookId = { type: "string", minLength: 1, description: "Book ID from list_books." };
const date = { type: "string", minLength: 10, maxLength: 10, description: "Calendar date in YYYY-MM-DD format." };
const yen = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const lineSchema = {
  type: "object",
  properties: { accountId: { type: "string", minLength: 1 }, debit: yen, credit: yen },
  required: ["accountId", "debit", "credit"],
  additionalProperties: false,
};

function requireBook(id: unknown) {
  const book = loadBooks().find(item => item.id === id);
  if (!book) throw new Error("Book not found. Use list_books to find its ID.");
  return book;
}

function calendarDate(value: unknown): string {
  const date = String(value);
  const parsed = new Date(date + "T00:00:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error("Use a valid calendar date in YYYY-MM-DD format.");
  }
  return date;
}

export function registerBooksTools(
  provider: Pick<Provider, "registerTool">,
  isEnabled: () => boolean,
  allows: (book: Book, risk: ToolRisk) => boolean,
) {
  const catalog: Array<ToolDefinition & { name: string }> = [];

  function register(name: string, definition: ToolDefinition, run: (args: Parameters<ToolHandler>[0]) => object) {
    const risk = toolRisk(definition.annotations);
    catalog.push({ name, ...definition });
    provider.registerTool(name, definition, (args, { signal }) => {
      try {
        if (!isEnabled() || signal.aborted) throw new Error("MCP access is disabled or the request was cancelled.");
        // Recheck writes after the asynchronous server confirmation and check
        // reads here, since the SDK skips its confirmation hook for reads.
        if (name !== "list_books" && !allows(requireBook(args.bookId), risk)) throw new Error("Access to this book is denied.");
        const result = run(args);
        return toolResult({ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result });
      } catch (error) {
        return toolResult({
          content: [{ type: "text", text: error instanceof Error ? error.message : "The request failed." }],
          isError: true,
        });
      }
    });
  }

  register("list_books", {
    description: "List books and the currently selected book.",
    inputSchema: { type: "object", additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
  }, () => {
    const books = loadBooks().filter(book => allows(book, "read")).map(({ id, name, kind }) => ({ id, name, kind }));
    const activeBookId = getActiveBookId();
    return { activeBookId: books.some(book => book.id === activeBookId) ? activeBookId : null, books };
  });

  register("list_accounts", {
    description: "List accounts for a book. Archived accounts cannot be used in new entries.",
    inputSchema: { type: "object", properties: { bookId }, required: ["bookId"], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
  }, args => ({ accounts: allAccounts(requireBook(args.bookId)) }));

  register("add_journal_entry", {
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
  }, args => {
    const book = requireBook(args.bookId);
    const accounts = allAccounts(book).filter(account => !account.archived);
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
    const errors = validateEntry(entry, id => accounts.find(account => account.id === id));
    if (!Number.isSafeInteger(entryDebitTotal(entry))) errors.push("The debit total exceeds the supported whole-yen amount.");
    if (errors.length) throw new Error(errors.join("\n"));
    if (!appendMcpEntry(book, entry)) throw new Error("The journal entry could not be saved.");
    return { bookId: book.id, entry };
  });

  register("get_report", {
    description: "Get a trial balance with account balances, or an income statement. Dates are inclusive. Amounts are in whole yen.",
    inputSchema: {
      type: "object",
      properties: { bookId, from: date, to: date, report: { enum: ["trial_balance", "income_statement"] } },
      required: ["bookId", "report"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  }, args => {
    const book = requireBook(args.bookId);
    const from = args.from === undefined ? undefined : calendarDate(args.from);
    const to = args.to === undefined ? undefined : calendarDate(args.to);
    if (from && to && from > to) throw new Error("The start date must be on or before the end date.");
    const entries = loadEntries(book.id);
    const resolveAccount = (id: string) => accountById(id, book);
    const range = { from, to };
    const data = args.report === "trial_balance"
      ? { balances: trialBalance(entries, range, resolveAccount) }
      : incomeStatement(entries, range, resolveAccount);
    return { bookId: book.id, report: args.report, from: from ?? null, to: to ?? null, ...data };
  });
  return catalog.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}
