import { createInterface } from 'node:readline';
import { toolRisk } from '@tik-choco/mistlib-mcp/mcp';
import { mergeAccounts } from '../src/lib/chart.ts';
import { createBooksTools, scopeAllows } from '../src/lib/mcpCore.ts';
import type { McpScope } from '../src/lib/mcpCore.ts';
import { appendMcpEntry, deleteMcpEntry, loadMcpJournalHistory, loadReceiptEvents, undoMcpChange, updateMcpEntry } from '../src/lib/store.ts';
import type { Book } from '../src/types.ts';
import { BOOK_OPTION, find, opt, selectBook, table, VERSION, yen } from './command.ts';
import type { Command } from './command.ts';
import type { Store } from './store.ts';

export const MCP_HELP = `MCP
  mcp                                  Serve the book tools over standard input and output (MCP, JSON-RPC lines)
  mcp access [<book> <scope>]          Show, or set, what MCP clients may do with a book:
                                       none, read, write (read and add), destructive (read, edit and delete), all
  mcp history [--book <book>]          Changes made through MCP, newest first
  mcp undo <change> [--book <book>]    Undo a change of "mcp history" while the entry is as it left it

Register "tc-books mcp" as a stdio server in an MCP client. The scopes are those of the app's MCP settings,
kept for the CLI's library: a book that was never set allows read only, as mistl's MCP gateway does. Unlike
the app, the CLI does not ask before each change; that is up to the client.`;

/**
 * Scopes of the CLI's MCP, by book. Kept in the library, apart from the app's pairing-bound scopes, and never
 * given to the browser of "vault sync" (see cli/sync.ts), so that nothing that talks to the network can change them.
 */
export const ACCESS_KEY = 'tc-books:cli-mcp-access-v1';
const CLI_SCOPES = ['none', 'read', 'write', 'destructive', 'all'] as const;
type CliScope = typeof CLI_SCOPES[number];
/**
 * Read only, as mistl's MCP gateway grants by default. earlier versions of the CLI served every book with read and add;
 * a denied call names the "mcp access" command that restores that.
 */
const DEFAULT_SCOPE: CliScope = 'read';

const bookKey = (book: Book) => JSON.stringify([book.id, book.roomId, book.createdAt]);

function readAccess(): Record<string, CliScope> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(ACCESS_KEY) ?? '{}');
    if (!value || typeof value !== 'object') return {};
    return Object.fromEntries(Object.entries(value).filter((pair): pair is [string, CliScope] => CLI_SCOPES.includes(pair[1])));
  } catch {
    return {};
  }
}

export function scopeOf(book: Book): CliScope {
  return readAccess()[bookKey(book)] ?? DEFAULT_SCOPE;
}

const appScope = (scope: CliScope): McpScope => (scope === 'all' ? 'gateway' : scope);

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function matchesType(type: unknown, value: unknown): boolean {
  switch (type) {
    case 'string': return typeof value === 'string';
    case 'integer': return Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    case 'array': return Array.isArray(value);
    case 'object': return isObject(value);
    default: return true;
  }
}

/**
 * Checks a value against the subset of JSON Schema that the book tools use: types, enums, required and unknown
 * properties, string and array lengths, numeric bounds and array items. In the app the mistl gateway and the
 * provider SDK check the full schema; here nothing else would, so every constraint the tools declare is checked.
 */
function checkValue(schema: Json, value: unknown, path: string): void {
  const at = `Argument ${path}`;
  if (schema.type !== undefined && !matchesType(schema.type, value)) throw new Error(`${at} must be of type ${String(schema.type)}`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) throw new Error(`${at} must be one of: ${schema.enum.join(', ')}`);
  if (typeof value === 'string') {
    const length = [...value].length;
    if (typeof schema.minLength === 'number' && length < schema.minLength) throw new Error(`${at} must have at least ${schema.minLength} characters`);
    if (typeof schema.maxLength === 'number' && length > schema.maxLength) throw new Error(`${at} must have at most ${schema.maxLength} characters`);
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) throw new Error(`${at} must be at least ${schema.minimum}`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) throw new Error(`${at} must be at most ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) throw new Error(`${at} must have at least ${schema.minItems} items`);
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) throw new Error(`${at} must have at most ${schema.maxItems} items`);
    if (isObject(schema.items)) value.forEach((item, index) => checkValue(schema.items as Json, item, `${path}[${index}]`));
  }
  if (isObject(value) && (schema.properties !== undefined || schema.required !== undefined || schema.additionalProperties !== undefined)) {
    const properties = isObject(schema.properties) ? schema.properties : {};
    const name = (key: string) => (path ? `${path}.${key}` : key);
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (value[String(key)] === undefined) throw new Error(`Missing argument: ${name(String(key))}`);
    }
    for (const [key, item] of Object.entries(value)) {
      const property = properties[key];
      if (isObject(property)) checkValue(property, item, name(key));
      else if (schema.additionalProperties === false) throw new Error(`Unknown argument: ${name(key)}`);
    }
  }
}

/** Checks tool arguments against the tool's input schema. */
export function checkArguments(schema: Json, args: Json): void {
  checkValue(schema, args, '');
}

export async function serveMcp(store: Store, input: NodeJS.ReadableStream, send: (message: object) => void): Promise<void> {
  const tools = createBooksTools<Book>({
    listBooks: () => store.listBooks(),
    activeBookId: () => store.activeBookId(),
    accountsOf: (book) => mergeAccounts(book.kind, store.customAccounts(book.id)),
    entriesOf: (book) => store.entries(book.id),
    // The app's MCP history, so that "mcp history" and "mcp undo" work as in the app.
    appendEntry: (book, entry) => appendMcpEntry(book, entry),
    updateEntry: (book, next) => {
      // Migrate legacy receipts before checking the entry lock.
      loadReceiptEvents(book.id);
      return updateMcpEntry(book, next);
    },
    deleteEntry: (book, entryId) => {
      loadReceiptEvents(book.id);
      return deleteMcpEntry(book, entryId);
    },
  }, { visible: (book) => scopeOf(book) !== 'none' });

  const reply = (id: unknown, result: object) => ({ jsonrpc: '2.0', id, result });
  const fail = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });

  function handle(message: Json): object | null {
    const id = message.id;
    if (typeof message.method !== 'string') return id === undefined ? null : fail(id, -32600, 'Invalid request');
    if (id === undefined) return null;
    const params = isObject(message.params) ? message.params : {};
    switch (message.method) {
      case 'initialize': {
        const requested = String(params.protocolVersion);
        return reply(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: 'tc-books', title: 'TC Books', version: VERSION },
        });
      }
      case 'ping':
        return reply(id, {});
      case 'tools/list':
        return reply(id, { tools: tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })) });
      case 'tools/call': {
        const tool = tools.find((item) => item.name === params.name);
        if (!tool) return fail(id, -32602, `Unknown tool: ${String(params.name)}`);
        const args = params.arguments ?? {};
        if (!isObject(args)) return fail(id, -32602, 'arguments must be an object');
        try {
          checkArguments(tool.inputSchema, args);
          // One transaction per call: other commands may change the library meanwhile.
          const result = store.transact(() => {
            if (tool.bookScoped) {
              const book = store.listBooks().find((item) => item.id === args.bookId);
              if (book && !scopeAllows(appScope(scopeOf(book)), toolRisk(tool.annotations))) {
                throw new Error(`Access to this book is denied. Allow it with: tc-books mcp access ${book.id} <scope>`);
              }
            }
            return tool.run(args);
          });
          return reply(id, { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result });
        } catch (error) {
          return reply(id, { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true });
        }
      }
      default:
        return fail(id, -32601, `Method not found: ${message.method}`);
    }
  }

  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      send(fail(null, -32700, 'Parse error'));
      continue;
    }
    if (!isObject(message)) {
      send(fail(null, -32600, 'Invalid request'));
      continue;
    }
    const response = handle(message);
    if (response) send(response);
  }
}

export const MCP_COMMANDS: Record<string, Command> = {
  mcp: {
    args: [0, 0],
    long: true,
    async run({ io, store }) {
      const input = io.stdinStream;
      if (!input) throw new Error('Standard input is not available');
      await serveMcp(store, input, (message) => io.stdout(`${JSON.stringify(message)}\n`));
    },
  },
  'mcp access': {
    args: [0, 2],
    run({ store }, args) {
      if (args.length === 1) throw new Error('Give a book and a scope, or neither');
      if (args.length === 2) {
        const [ref, value] = args;
        const scope = CLI_SCOPES.find((item) => item === value);
        if (!scope) throw new Error(`Unknown scope: ${value}. Use ${CLI_SCOPES.join(', ')}`);
        const book = selectBook(store, ref);
        localStorage.setItem(ACCESS_KEY, JSON.stringify({ ...readAccess(), [bookKey(book)]: scope }));
      }
      const books = store.listBooks().map((book) => ({ id: book.id, name: book.name, scope: scopeOf(book) }));
      return { text: table(books.map((book) => [book.id, book.name, book.scope])), json: { books } };
    },
  },
  'mcp history': {
    args: [0, 0],
    options: BOOK_OPTION,
    run({ store }, _, values) {
      const book = selectBook(store, opt(values, 'book'));
      const changes = loadMcpJournalHistory(book);
      const rows = changes.map((change) => [
        String(change.index + 1), change.at ?? change.entry.createdAt, change.tool.replace('_journal_entry', ''), change.entry.id.slice(0, 8),
        change.entry.date, change.entry.description, yen(change.entry.lines.reduce((sum, line) => sum + line.debit, 0)),
        change.undoneAt ? 'undone' : change.canUndo ? '' : 'changed since',
      ]);
      return {
        text: rows.length ? table(rows, [0, 6]) : `No changes through MCP in ${book.name}`,
        json: { bookId: book.id, changes: changes.map((change) => ({ ...change, change: change.index + 1 })) },
      };
    },
  },
  'mcp undo': {
    args: [1, 1],
    options: BOOK_OPTION,
    run({ store }, [ref], values) {
      const book = selectBook(store, opt(values, 'book'));
      const changes = loadMcpJournalHistory(book).map((change) => ({ ...change, id: String(change.index + 1) }));
      const change = find(changes, ref, 'change');
      if (!undoMcpChange(book, change.index)) throw new Error('This change cannot be undone: it was undone already, or the entry changed since');
      return { text: `Undid change ${change.id} (${change.tool.replace('_journal_entry', '')} ${change.entry.description})`, json: { bookId: book.id, undone: change.index + 1 } };
    },
  },
};
