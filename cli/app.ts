import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { ParseArgsOptionsConfig } from 'node:util';
import { todayYmd } from '../src/lib/journalCore.ts';
import { ACCOUNT_COMMANDS, ACCOUNT_HELP } from './accounts.ts';
import { BOOK_COMMANDS, BOOK_HELP } from './books.ts';
import { printable, VERSION } from './command.ts';
import type { Command, Ctx, Io, Values } from './command.ts';
import { ENTRY_COMMANDS, ENTRY_HELP } from './entries.ts';
import { FILE_COMMANDS, FILE_HELP } from './files.ts';
import { MCP_COMMANDS, MCP_HELP } from './mcp.ts';
import { REPORT_COMMANDS, REPORT_HELP } from './reports.ts';
import { openStore } from './store.ts';

export type { Io } from './command.ts';

const GLOBAL_OPTIONS = {
  json: { type: 'boolean' },
  dir: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const satisfies ParseArgsOptionsConfig;

const COMMANDS: Record<string, Command> = {
  ...BOOK_COMMANDS,
  ...ACCOUNT_COMMANDS,
  ...ENTRY_COMMANDS,
  ...REPORT_COMMANDS,
  ...FILE_COMMANDS,
  ...MCP_COMMANDS,
};

export const HELP = `Usage: tc-books <command> [options]

${[BOOK_HELP, ACCOUNT_HELP, ENTRY_HELP, REPORT_HELP, FILE_HELP, MCP_HELP].join('\n\n')}

<book>, <entry> and <account> are ids, or the first 4 or more characters of an id. A <book> can also be its exact name, an <account> its code.
Pass - instead of a file to read standard input or write standard output.

Options, also before the command
  --json         Print JSON
  --dir <path>   Library to use (default: $TC_BOOKS_DIR, or the user's data directory)
  --book <book>  Book to use (default: the one chosen with "book use", or the only one)
  -h, --help     Show this help`;

function defaultDir(io: Io): string {
  const fromEnv = io.env.TC_BOOKS_DIR;
  if (fromEnv) return fromEnv;
  const home = homedir();
  let base: string;
  if (process.platform === 'win32') base = io.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  else if (process.platform === 'darwin') base = join(home, 'Library', 'Application Support');
  else base = io.env.XDG_DATA_HOME || join(home, '.local', 'share');
  return join(base, 'tc-books');
}

async function main(argv: string[], io: Io): Promise<number> {
  if (argv[0] === '--version') {
    io.stdout(`tc-books ${VERSION}\n`);
    return 0;
  }

  // Global options may come first: validate them, then treat them as if they came last.
  let lead = 0;
  while (lead < argv.length && argv[lead].startsWith('-') && argv[lead] !== '-') lead += argv[lead] === '--dir' ? 2 : 1;
  lead = Math.min(lead, argv.length);
  const leading = argv.slice(0, lead);
  parseArgs({ args: leading, options: GLOBAL_OPTIONS, strict: true, allowPositionals: false });
  const args = [...argv.slice(lead), ...leading];

  const first = args[0];
  if (first === undefined || first.startsWith('-') || first === 'help') {
    io.stdout(`${HELP}\n`);
    return 0;
  }

  const second = args[1];
  const two = second !== undefined && !second.startsWith('-') ? `${first} ${second}` : undefined;
  const known = (name: string) => Object.hasOwn(COMMANDS, name);
  let name = first;
  let rest = args.slice(1);
  if (two !== undefined && known(two)) {
    name = two;
    rest = args.slice(2);
  } else if (!known(first)) {
    throw new Error(`Unknown command: ${two ?? first}. See tc-books --help`);
  }
  const command = COMMANDS[name];

  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    strict: true,
    options: { ...command.options, ...GLOBAL_OPTIONS },
  });
  if (values.help) {
    io.stdout(`${HELP}\n`);
    return 0;
  }
  const [least, most] = command.args;
  if (positionals.length < least || positionals.length > most) {
    throw new Error(`Wrong number of arguments for ${name}. See tc-books --help`);
  }
  if (values.dir === '') throw new Error('--dir needs a path');
  const dir = resolve(io.cwd, typeof values.dir === 'string' ? values.dir : defaultDir(io));

  const store = openStore(dir);
  try {
    const ctx: Ctx = { io, store, today: io.today ?? todayYmd };
    const output = await command.run(ctx, positionals, values as Values);
    if (output) io.stdout(values.json ? `${JSON.stringify(output.json, null, 2)}\n` : `${printable(output.text)}\n`);
    return 0;
  } finally {
    store.close();
  }
}

export async function run(argv: string[], io: Io): Promise<number> {
  try {
    return await main(argv, io);
  } catch (error) {
    io.stderr(`tc-books: ${printable(error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
}
