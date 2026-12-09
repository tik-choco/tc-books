import type { Provider } from "@tik-choco/mistlib-mcp";
import { toolResult, toolRisk, type ToolDefinition, type ToolHandler, type ToolRisk } from "@tik-choco/mistlib-mcp/mcp";
import type { Book } from "../types";
import { allAccounts } from "./accounts";
import { createBooksTools } from "./mcpCore";
import { appendMcpEntry, deleteMcpEntry, getActiveBookId, loadBooks, loadEntries, updateMcpEntry } from "./store";

// The tool definitions and handlers live in mcpCore.ts (shared with the CLI's
// `tc-books mcp`). This file wires them to the store and to access gating.

function requireBook(id: unknown) {
  const book = loadBooks().find(item => item.id === id);
  if (!book) throw new Error("Book not found. Use list_books to find its ID.");
  return book;
}

export function registerBooksTools(
  provider: Pick<Provider, "registerTool">,
  isEnabled: () => boolean,
  allows: (book: Book, risk: ToolRisk) => boolean,
) {
  const specs = createBooksTools<Book>({
    // Called through wrappers so the store functions are looked up on each call.
    listBooks: () => loadBooks(),
    activeBookId: () => getActiveBookId(),
    accountsOf: book => allAccounts(book),
    entriesOf: book => loadEntries(book.id),
    appendEntry: (book, entry) => appendMcpEntry(book, entry),
    updateEntry: (book, next) => updateMcpEntry(book, next),
    deleteEntry: (book, entryId) => deleteMcpEntry(book, entryId),
  }, { visible: book => allows(book, "read") });

  for (const spec of specs) {
    const definition = { description: spec.description, inputSchema: spec.inputSchema as ToolDefinition["inputSchema"], annotations: spec.annotations };
    const risk = toolRisk(definition.annotations);
    provider.registerTool(spec.name, definition, (args: Parameters<ToolHandler>[0], { signal }) => {
      try {
        if (!isEnabled() || signal.aborted) throw new Error("MCP access is disabled or the request was cancelled.");
        // Recheck writes after the asynchronous server confirmation and check
        // reads here, since the SDK skips its confirmation hook for reads.
        if (spec.bookScoped && !allows(requireBook(args.bookId), risk)) throw new Error("Access to this book is denied.");
        const result = spec.run(args);
        return toolResult({ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result });
      } catch (error) {
        return toolResult({
          content: [{ type: "text", text: error instanceof Error ? error.message : "The request failed." }],
          isError: true,
        });
      }
    });
  }
  return specs.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations }));
}
