import { createInterface } from 'node:readline';
import { mergeAccounts } from '../src/lib/chart.ts';
import { createBooksTools } from '../src/lib/mcpCore.ts';
import { VERSION } from './command.ts';
import type { Command } from './command.ts';
import type { Store } from './store.ts';

export const MCP_HELP = `MCP
  mcp                                  Serve the book tools over standard input and output (MCP, JSON-RPC lines)

To use it, register "tc-books mcp" as a stdio server in an MCP client. Unlike the app, the CLI does not ask before it changes anything.`;

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function matchesType(type: unknown, value: unknown): boolean {
  switch (type) {
    case 'string': return typeof value === 'string';
    case 'integer': return Number.isInteger(value);
    case 'array': return Array.isArray(value);
    case 'object': return isObject(value);
    default: return true;
  }
}

/** Minimal check against an input schema: required, unknown properties, simple types and enums. */
function checkArguments(schema: Json, args: Json): void {
  const properties = isObject(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const key of required) {
    if (args[String(key)] === undefined) throw new Error(`Missing argument: ${String(key)}`);
  }
  for (const [key, value] of Object.entries(args)) {
    const property = properties[key];
    if (!isObject(property)) {
      if (schema.additionalProperties === false) throw new Error(`Unknown argument: ${key}`);
      continue;
    }
    if (!matchesType(property.type, value)) throw new Error(`Argument ${key} must be of type ${String(property.type)}`);
    if (Array.isArray(property.enum) && !property.enum.includes(value)) {
      throw new Error(`Argument ${key} must be one of: ${property.enum.join(', ')}`);
    }
  }
}

export async function serveMcp(store: Store, input: NodeJS.ReadableStream, send: (message: object) => void): Promise<void> {
  const tools = createBooksTools({
    listBooks: () => store.listBooks(),
    activeBookId: () => store.getSetting('default-book') ?? null,
    accountsOf: (book) => mergeAccounts(book.kind, store.customAccounts(book.id)),
    entriesOf: (book) => store.entries(book.id),
    appendEntry(book, entry) {
      store.transact(() => store.putEntry(book.id, entry));
      return true;
    },
  });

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
          const result = tool.run(args);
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
    async run({ io, store }) {
      const input = io.stdinStream;
      if (!input) throw new Error('Standard input is not available');
      await serveMcp(store, input, (message) => io.stdout(`${JSON.stringify(message)}\n`));
    },
  },
};
