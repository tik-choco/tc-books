// Input schemas of the MCP tools in mcpCore.ts, by tool name.
//
// Plain data without imports: the build also reads this file, to compile the
// validators ahead of time (vite-mcp-schemas.ts).

const bookId = { type: "string", minLength: 1, description: "Book ID from list_books." };
const date = { type: "string", minLength: 10, maxLength: 10, description: "Calendar date in YYYY-MM-DD format." };
const yen = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const lineSchema = {
  type: "object",
  properties: { accountId: { type: "string", minLength: 1 }, debit: yen, credit: yen },
  required: ["accountId", "debit", "credit"],
  additionalProperties: false,
};

export const booksToolSchemas = {
  list_books: { type: "object", additionalProperties: false },
  list_accounts: { type: "object", properties: { bookId }, required: ["bookId"], additionalProperties: false },
  add_journal_entry: {
    type: "object",
    properties: {
      bookId, date, description: { type: "string", maxLength: 500 },
      lines: { type: "array", minItems: 2, maxItems: 20, items: lineSchema },
    },
    required: ["bookId", "date", "description", "lines"],
    additionalProperties: false,
  },
  list_journal_entries: {
    type: "object",
    properties: {
      bookId, from: date, to: date,
      accountId: { type: "string", minLength: 1, description: "Only entries with a line on this account." },
      limit: { type: "integer", minimum: 1, maximum: 500, default: 100 },
    },
    required: ["bookId"],
    additionalProperties: false,
  },
  update_journal_entry: {
    type: "object",
    properties: {
      bookId, entryId: { type: "string", minLength: 1, description: "Entry ID from list_journal_entries." }, date,
      description: { type: "string", maxLength: 500 },
      memo: { type: "string", maxLength: 2000 },
      lines: { type: "array", minItems: 2, maxItems: 20, items: lineSchema },
    },
    required: ["bookId", "entryId"],
    additionalProperties: false,
  },
  delete_journal_entry: {
    type: "object",
    properties: { bookId, entryId: { type: "string", minLength: 1, description: "Entry ID from list_journal_entries." } },
    required: ["bookId", "entryId"],
    additionalProperties: false,
  },
  get_report: {
    type: "object",
    properties: { bookId, from: date, to: date, report: { enum: ["trial_balance", "income_statement"] } },
    required: ["bookId", "report"],
    additionalProperties: false,
  },
} satisfies Record<string, Record<string, unknown>>;
