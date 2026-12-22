// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { DEFINITION_DIGEST_META, definitionDigest, McpServer } from "@tik-choco/mistlib-mcp/mcp";
import { base64url, canonicalBytes, type ProviderTicket, type Risk } from "@tik-choco/mistlib-mcp/wire";
import type { Book } from "../types";
import { confirmMcpBookCall, createMcpPairingStorage, loadMcpPermissions, mcpBookKey, mcpCatalogApproved, mcpScopeAllows, saveMcpScope, type McpScopes } from "./mcpAccess";
import { registerBooksTools } from "./mcpTools";
import * as store from "./store";
import { scopeAllows } from "./mcpCore";
import { createBook, getActiveBook, getActiveBookId, loadBooks, loadEntries, loadMcpJournalHistory, undoMcpChange, undoMcpEntry, upsertEntry } from "./store";

const PAIRING_KEY = "mist-mcp:v1:pairing";
const GRANT_KEY = `${PAIRING_KEY}:grant:tc-books`;

describe("tc-books MCP tools", () => {
  let server: McpServer;
  let deliver: (bytes: Uint8Array) => void;
  let receive: (reply: Record<string, unknown>) => void;
  let requestId: number;
  let enabled: boolean;
  let ticket: ProviderTicket;
  let pairingStorage: ReturnType<typeof createMcpPairingStorage>;
  let initialScopes: McpScopes | undefined;
  let digest: string;
  const allows = (book: Book, risk: Risk) => mcpScopeAllows(book, risk, digest);
  const confirmCall = (request: Parameters<typeof confirmMcpBookCall>[0]) => enabled && confirmMcpBookCall(request, loadBooks, allows);
  const confirm = vi.fn(confirmCall);
  const browserConfirm = vi.fn();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const destructive = vi.fn(() => ({ removed: true }));

  function pair(iss: string, id: string, scopes?: McpScopes) {
    const now = Math.floor(Date.now() / 1000);
    ticket = {
      id, iss, aud: "provider", origin: location.origin, instance: "mistl", epoch: 1,
      nbf: now - 60, exp: now + 60, sig: base64url(new Uint8Array(64)),
      actions: ["register"], nk: base64url(new Uint8Array(32)),
    };
    initialScopes = scopes;
    pairingStorage.setItem(PAIRING_KEY, JSON.stringify({ v: 1, gatewayDid: iss, instance: ticket.instance, ticket }));
    initialScopes = undefined;
  }

  function grant(actions: Risk[], catalogDigest = digest) {
    const { nk: _, ...body } = ticket;
    localStorage.setItem(GRANT_KEY, JSON.stringify({ ...body, id: "f".repeat(32), ticketId: ticket.id,
      namespace: "tc-books", actions, catalogDigest, localAgentAllowed: true }));
  }

  function scope(book: Book, permission: Parameters<typeof saveMcpScope>[2]) {
    saveMcpScope(loadMcpPermissions([book])!.key, book, permission);
  }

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
    confirm.mockReset().mockImplementation(confirmCall);
    browserConfirm.mockClear();
    vi.stubGlobal("confirm", browserConfirm);
    destructive.mockClear();
    pairingStorage = createMcpPairingStorage(() => initialScopes);
    const book = getActiveBook();
    pair("mistl-a", "a".repeat(32), { [mcpBookKey(book)]: "read" });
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
    registerBooksTools(server, () => enabled, allows);
    server.registerTool("test_destructive", {
      inputSchema: { type: "object", properties: { bookId: { type: "string" } }, required: ["bookId"] },
      annotations: { readOnlyHint: false, destructiveHint: true },
    }, destructive);
    digest = createHash("sha256").update(canonicalBytes(server.catalog())).digest("hex");
    await rpc("initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" },
    });
    deliver(encoder.encode(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })));
  });

  afterEach(() => {
    server?.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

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
    scope(book, "gateway");
    grant(["read", "write"]);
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
    expect(browserConfirm).not.toHaveBeenCalled();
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
    const declined = await call("add_journal_entry", input);
    expect(declined).toMatchObject({ error: { message: "Confirmation denied" } });
    scope(getActiveBook(), "write");
    grant(["read", "write"]);
    expect(await call("add_journal_entry", { ...input, date: "2026-02-30" })).toMatchObject({ result: { isError: true } });
    expect(await call("add_journal_entry", { ...input, lines: [input.lines[0], { ...input.lines[1], credit: 100 }] }))
      .toMatchObject({ result: { isError: true } });
    const invalidType = await call("add_journal_entry", { ...input, lines: [input.lines[0], { ...input.lines[1], credit: "500" }] });
    expect(invalidType).toMatchObject({ error: { code: -32602 } });
    expect(await call("get_report", { bookId: "missing", report: "trial_balance" })).toMatchObject({ result: { isError: true } });
    expect(loadEntries()).toEqual([]);
  });

  it("keeps access scoped to the book, the current pairing, and the approved catalog", async () => {
    const book = getActiveBook();
    const otherBook = createBook("Private book", "household");
    const append = vi.spyOn(store, "appendMcpEntry");
    scope(book, "gateway");
    expect(mcpCatalogApproved(digest)).toBe(false);
    expect(await call("add_journal_entry", entryInput(book.id))).toMatchObject({ error: { code: -32001 } });
    grant(["read", "write"], "0".repeat(64));
    expect(mcpCatalogApproved(digest)).toBe(false);
    expect(await call("add_journal_entry", entryInput(book.id))).toMatchObject({ error: { code: -32001 } });
    grant(["read", "write"]);
    expect(mcpCatalogApproved(digest)).toBe(true);
    expect(await call("list_books")).toMatchObject({ result: { structuredContent: { books: [{ id: book.id }] } } });
    expect(await call("list_accounts", { bookId: otherBook.id })).toMatchObject({ result: { isError: true } });
    expect(await call("add_journal_entry", entryInput(otherBook.id))).toMatchObject({ error: { code: -32001 } });
    expect(append).not.toHaveBeenCalled();

    const originalPairing = pairingStorage.getItem(PAIRING_KEY)!;
    const originalGrant = pairingStorage.getItem(GRANT_KEY)!;
    pair("mistl-b", "b".repeat(32));
    expect(mcpCatalogApproved(digest)).toBe(false);
    grant(["read", "write"]);
    expect(await call("add_journal_entry", entryInput(book.id))).toMatchObject({ error: { code: -32001 } });
    expect(append).not.toHaveBeenCalled();

    pairingStorage.setItem(PAIRING_KEY, originalPairing);
    pairingStorage.setItem(GRANT_KEY, originalGrant);
    expect(await call("add_journal_entry", entryInput(book.id))).toMatchObject({ result: { structuredContent: { bookId: book.id } } });
    scope(book, "none");
    expect(await call("add_journal_entry", entryInput(book.id))).toMatchObject({ error: { code: -32001 } });
    expect(await call("list_accounts", { bookId: book.id })).toMatchObject({ result: { isError: true } });
    expect(append).toHaveBeenCalledTimes(1);
    expect(browserConfirm).not.toHaveBeenCalled();
  });

  it("requires the matching destructive grant and book scope without prompting", async () => {
    const book = getActiveBook();
    scope(book, "gateway");
    grant(["read", "write"]);
    expect(await call("test_destructive", { bookId: book.id })).toMatchObject({ error: { code: -32001 } });
    grant(["read", "destructive"]);
    scope(book, "write");
    expect(await call("test_destructive", { bookId: book.id })).toMatchObject({ error: { code: -32001 } });
    expect(destructive).not.toHaveBeenCalled();
    scope(book, "destructive");
    expect(await call("test_destructive", { bookId: book.id })).toMatchObject({ result: { structuredContent: { removed: true } } });
    expect(destructive).toHaveBeenCalledTimes(1);
    expect(browserConfirm).not.toHaveBeenCalled();
  });

  it("rechecks a write when its scope changes before the handler can save it", async () => {
    const book = getActiveBook();
    scope(book, "write");
    grant(["read", "write"]);
    confirm.mockImplementationOnce(request => {
      const allowed = confirmCall(request);
      scope(book, "read");
      return allowed;
    });
    expect(await call("add_journal_entry", entryInput(book.id))).toMatchObject({ result: { isError: true } });
    expect(loadEntries(book.id)).toEqual([]);
    expect(loadMcpJournalHistory(book)).toEqual([]);
  });

  it("records journal additions and only undoes unchanged entries", async () => {
    const book = getActiveBook();
    scope(book, "write");
    grant(["read", "write"]);
    await call("add_journal_entry", entryInput(book.id));
    const [entry] = loadEntries(book.id);
    expect(loadMcpJournalHistory(book)).toMatchObject([{ tool: "add_journal_entry", entry, index: 0, canUndo: true, undoneAt: undefined }]);
    expect(undoMcpEntry(book, entry.id)).toBe(true);
    expect(loadEntries(book.id)).toEqual([]);
    expect(loadMcpJournalHistory(book)).toMatchObject([{ entry, canUndo: false, undoneAt: expect.any(String) }]);
    expect(undoMcpEntry(book, entry.id)).toBe(false);

    await call("add_journal_entry", entryInput(book.id));
    const [second] = loadEntries(book.id);
    upsertEntry({ ...second, description: "Edited locally" });
    expect(undoMcpEntry(book, second.id)).toBe(false);
    expect(loadEntries(book.id)[0].description).toBe("Edited locally");
    expect(loadMcpJournalHistory(book)[0]).toMatchObject({ entry: second, canUndo: false });
  });

  function seed(bookId: string, id: string, date: string, accountId: string, createdAt: string) {
    upsertEntry({
      id, date, description: id, source: "manual", createdAt, updatedAt: createdAt,
      lines: [{ accountId, debit: 100, credit: 0 }, { accountId: "cash", debit: 0, credit: 100 }],
    }, bookId);
  }

  it("lists journal entries newest first with range, account and limit filters", async () => {
    const book = getActiveBook();
    seed(book.id, "a", "2026-07-01", "food", "2026-07-01T00:00:00.000Z");
    seed(book.id, "b", "2026-07-03", "food", "2026-07-03T00:00:00.000Z");
    seed(book.id, "c", "2026-07-03", "books", "2026-07-03T01:00:00.000Z");
    seed(book.id, "d", "2026-07-05", "food", "2026-07-05T00:00:00.000Z");
    const ids = async (args: object) => {
      const reply = await call("list_journal_entries", { bookId: book.id, ...args }) as {
        result: { structuredContent: { entries: { id: string }[]; total: number } };
      };
      return { ids: reply.result.structuredContent.entries.map(entry => entry.id), total: reply.result.structuredContent.total };
    };
    expect(await ids({})).toEqual({ ids: ["d", "c", "b", "a"], total: 4 });
    expect(await ids({ from: "2026-07-02", to: "2026-07-04" })).toEqual({ ids: ["c", "b"], total: 2 });
    expect(await ids({ accountId: "food" })).toEqual({ ids: ["d", "b", "a"], total: 3 });
    expect(await ids({ limit: 2 })).toEqual({ ids: ["d", "c"], total: 4 });
    expect(await call("list_journal_entries", { bookId: book.id, from: "2026-07-05", to: "2026-07-01" })).toMatchObject({ result: { isError: true } });
    expect(await call("list_journal_entries", { bookId: book.id, limit: 501 })).toMatchObject({ error: { code: -32602 } });
  });

  it("gates update and delete on destructive scope and keeps add on write scope", async () => {
    const book = getActiveBook();
    seed(book.id, "x", "2026-07-01", "food", "2026-07-01T00:00:00.000Z");
    grant(["read", "write", "destructive"]);
    const update = { bookId: book.id, entryId: "x", description: "Changed" };
    for (const denied of ["read", "write"] as const) {
      scope(book, denied);
      expect(await call("update_journal_entry", update)).toMatchObject({ error: { code: -32001 } });
      expect(await call("delete_journal_entry", { bookId: book.id, entryId: "x" })).toMatchObject({ error: { code: -32001 } });
    }
    scope(book, "destructive");
    expect(await call("add_journal_entry", entryInput(book.id))).toMatchObject({ error: { code: -32001 } });
    expect(loadEntries(book.id)).toHaveLength(1);
    expect(await call("update_journal_entry", update)).toMatchObject({
      result: { structuredContent: { entry: { id: "x", description: "Changed", source: "manual", createdAt: "2026-07-01T00:00:00.000Z" }, previous: { description: "x" } } },
    });
    scope(book, "gateway");
    expect(await call("update_journal_entry", { bookId: book.id, entryId: "x", memo: "note" })).toMatchObject({ result: { structuredContent: { entry: { memo: "note" } } } });
    expect(await call("update_journal_entry", { bookId: book.id, entryId: "x", memo: "" })).toMatchObject({ result: { structuredContent: { previous: { memo: "note" } } } });
    expect(loadEntries(book.id)[0]).not.toHaveProperty("memo");
    expect(await call("update_journal_entry", { bookId: book.id, entryId: "x" })).toMatchObject({ result: { isError: true } });
    expect(await call("update_journal_entry", { bookId: book.id, entryId: "nope", description: "x" })).toMatchObject({ result: { isError: true } });
    expect(await call("update_journal_entry", { bookId: book.id, entryId: "x", lines: entryInput(book.id).lines.slice(0, 1).concat({ accountId: "cash", debit: 0, credit: 1 }) }))
      .toMatchObject({ result: { isError: true } });
    expect(await call("delete_journal_entry", { bookId: book.id, entryId: "x" })).toMatchObject({ result: { structuredContent: { deleted: { id: "x" } } } });
    expect(loadEntries(book.id)).toEqual([]);
    expect(await call("delete_journal_entry", { bookId: book.id, entryId: "x" })).toMatchObject({ result: { isError: true } });
  });

  it("records edits and deletions and undoes them only while unchanged", async () => {
    const book = getActiveBook();
    scope(book, "destructive");
    grant(["read", "write", "destructive"]);
    seed(book.id, "x", "2026-07-01", "food", "2026-07-01T00:00:00.000Z");
    const original = loadEntries(book.id)[0];
    await call("update_journal_entry", { bookId: book.id, entryId: "x", description: "Changed" });
    const edited = loadEntries(book.id)[0];
    expect(loadMcpJournalHistory(book)).toMatchObject([{ tool: "update_journal_entry", entry: edited, previous: original, index: 0, canUndo: true, at: expect.any(String) }]);
    expect(undoMcpChange(book, 0)).toBe(true);
    expect(loadEntries(book.id)).toEqual([original]);
    expect(undoMcpChange(book, 0)).toBe(false);

    await call("delete_journal_entry", { bookId: book.id, entryId: "x" });
    expect(loadEntries(book.id)).toEqual([]);
    expect(loadMcpJournalHistory(book)[0]).toMatchObject({ tool: "delete_journal_entry", entry: original, index: 1, canUndo: true });
    expect(undoMcpChange(book, 1)).toBe(true);
    expect(loadEntries(book.id)).toEqual([original]);

    // An entry changed since the recorded edit cannot be undone.
    await call("update_journal_entry", { bookId: book.id, entryId: "x", description: "Again" });
    upsertEntry({ ...loadEntries(book.id)[0], description: "Local" });
    expect(undoMcpChange(book, 2)).toBe(false);
    // A deletion cannot be undone once an entry with that id exists again.
    await call("delete_journal_entry", { bookId: book.id, entryId: "x" });
    upsertEntry({ ...original, description: "Recreated" });
    expect(undoMcpChange(book, 3)).toBe(false);
    expect(undoMcpChange(book, 99)).toBe(false);

    // An addition is removed by index too. Adding needs the write scope.
    scope(book, "write");
    await call("add_journal_entry", entryInput(book.id));
    const added = loadMcpJournalHistory(book)[0];
    expect(added).toMatchObject({ tool: "add_journal_entry", canUndo: true });
    expect(undoMcpChange(book, added.index)).toBe(true);
  });

  it("scopeAllows keeps the scope semantics", () => {
    expect(scopeAllows("none", "read")).toBe(false);
    for (const scope of ["read", "write", "destructive", "gateway"] as const) expect(scopeAllows(scope, "read")).toBe(true);
    expect(scopeAllows("read", "write")).toBe(false);
    expect(scopeAllows("read", "destructive")).toBe(false);
    expect(scopeAllows("write", "write")).toBe(true);
    expect(scopeAllows("write", "destructive")).toBe(false);
    expect(scopeAllows("destructive", "destructive")).toBe(true);
    expect(scopeAllows("destructive", "write")).toBe(false);
    expect(scopeAllows("gateway", "write")).toBe(true);
    expect(scopeAllows("gateway", "destructive")).toBe(true);
    expect(scopeAllows("none", "destructive")).toBe(false);
  });

  it("rolls back the operation history if saving the journal fails", async () => {
    const book = getActiveBook();
    scope(book, "write");
    grant(["read", "write"]);
    const storage = localStorage;
    vi.stubGlobal("localStorage", {
      getItem: storage.getItem.bind(storage),
      removeItem: storage.removeItem.bind(storage),
      setItem(key: string, value: string) {
        if (key === `tc-books:journal-v1:${book.id}`) throw new Error("Journal storage unavailable");
        storage.setItem(key, value);
      },
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await call("add_journal_entry", entryInput(book.id))).toMatchObject({ result: { isError: true } });
    expect(loadEntries(book.id)).toEqual([]);
    expect(loadMcpJournalHistory(book)).toEqual([]);
  });
});
