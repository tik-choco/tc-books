// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFINITION_DIGEST_META, definitionDigest, McpServer } from "@tik-choco/mistlib-mcp/mcp";
import { registerBooksTools } from "./mcpTools";
import { createBook, getActiveBookId, loadEntries } from "./store";

describe("tc-books MCP tools", () => {
  let server: McpServer;
  let deliver: (bytes: Uint8Array) => void;
  let receive: (reply: Record<string, unknown>) => void;
  let requestId: number;
  let enabled: boolean;
  const confirm = vi.fn(() => true);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  function rpc(method: string, params: object) {
    return new Promise<Record<string, unknown>>(resolve => {
      receive = resolve;
      deliver(encoder.encode(JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params })));
    });
  }

  function call(name: string, args: object = {}) {
    const { name: toolName, ...definition } = server.catalog().find(tool => tool.name === name)!;
    return rpc("tools/call", {
      name,
      arguments: args,
      _meta: { [DEFINITION_DIGEST_META]: definitionDigest(toolName, definition) },
    });
  }

  beforeEach(async () => {
    localStorage.clear();
    requestId = 0;
    enabled = true;
    confirm.mockReset().mockReturnValue(true);
    server = new McpServer({
      namespace: "tc-books",
      confirm,
      transport: {
        send: bytes => {
          const reply = JSON.parse(decoder.decode(bytes));
          if (reply.id === requestId) receive(reply);
        },
        onMessage: handler => {
          deliver = handler;
          return () => {};
        },
      },
    });
    registerBooksTools(server, () => enabled);
    await rpc("initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" },
    });
    deliver(encoder.encode(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })));
  });

  afterEach(() => server?.dispose());

  function entryInput(bookId: string) {
    return {
      bookId, date: "2026-07-01", description: "Lunch",
      lines: [
        { accountId: "food", debit: 500, credit: 0 },
        { accountId: "cash", debit: 0, credit: 500 },
      ],
    };
  }

  it("lists books and accounts and posts and reports against the requested book", async () => {
    const activeBookId = getActiveBookId();
    const book = createBook("Second book", "household");
    expect(await call("list_books")).toMatchObject({
      result: { structuredContent: { activeBookId, books: [{ id: activeBookId }, { id: book.id }] } },
    });
    expect(await call("list_accounts", { bookId: book.id })).toMatchObject({
      result: { structuredContent: { accounts: expect.arrayContaining([expect.objectContaining({ id: "food" })]) } },
    });
    expect(await call("add_journal_entry", entryInput(book.id))).toMatchObject({
      result: { structuredContent: { bookId: book.id, entry: { description: "Lunch", lines: entryInput(book.id).lines } } },
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(loadEntries()).toEqual([]);
    expect(loadEntries(book.id)).toHaveLength(1);
    expect(getActiveBookId()).toBe(activeBookId);
    expect(await call("get_report", { bookId: book.id, report: "trial_balance", to: "2026-07-01" })).toMatchObject({
      result: { structuredContent: { balances: expect.arrayContaining([expect.objectContaining({ balance: -500 })]) } },
    });
    expect(await call("get_report", { bookId: book.id, report: "income_statement" })).toMatchObject({
      result: { structuredContent: { totalExpense: 500, netIncome: -500 } },
    });
    expect(await call("get_report", { bookId: book.id, report: "trial_balance", from: "2026-07-02" })).toMatchObject({
      result: { structuredContent: { balances: [] } },
    });
  });

  it("denies access when disabled and blocks declined and invalid writes", async () => {
    const bookId = getActiveBookId();
    const input = entryInput(bookId);
    enabled = false;
    expect(await call("list_books")).toMatchObject({ result: { isError: true } });
    enabled = true;
    confirm.mockReturnValueOnce(false);
    const declined = await call("add_journal_entry", input);
    expect(declined).toMatchObject({ error: { message: "Confirmation denied" } });
    expect(await call("add_journal_entry", { ...input, date: "2026-02-30" })).toMatchObject({ result: { isError: true } });
    expect(await call("add_journal_entry", { ...input, lines: [input.lines[0], { ...input.lines[1], credit: 100 }] }))
      .toMatchObject({ result: { isError: true } });
    const invalidType = await call("add_journal_entry", { ...input, lines: [input.lines[0], { ...input.lines[1], credit: "500" }] });
    expect(invalidType).toMatchObject({ error: { code: -32602 } });
    expect(await call("get_report", { bookId: "missing", report: "trial_balance" })).toMatchObject({ result: { isError: true } });
    expect(loadEntries()).toEqual([]);
  });
});
