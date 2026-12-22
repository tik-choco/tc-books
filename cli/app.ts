import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { ParseArgsOptionsConfig } from 'node:util';
import { todayYmd } from '../src/lib/journalCore.ts';
import { ACCOUNT_COMMANDS, ACCOUNT_HELP } from './accounts.ts';
import { BOOK_COMMANDS, BOOK_HELP } from './books.ts';
import { printable, UsageError, VERSION } from './command.ts';
import type { Command, Ctx, Io, Values } from './command.ts';
import { ENTRY_COMMANDS, ENTRY_HELP } from './entries.ts';
import { FILE_COMMANDS, FILE_HELP } from './files.ts';
import { MCP_COMMANDS, MCP_HELP } from './mcp.ts';
import { RECEIPT_COMMANDS, RECEIPT_HELP } from './receipts.ts';
import { REPORT_COMMANDS, REPORT_HELP } from './reports.ts';
import { openStore } from './store.ts';
import { VAULT_COMMANDS, VAULT_HELP } from './vault.ts';

export type { Io } from './command.ts';

/** Options of every command, which may also come before it, as in TC Presenter and TC Streaming. */
const GLOBAL_OPTIONS = {
  json: { type: 'boolean' },
  dir: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const satisfies ParseArgsOptionsConfig;

const COMMANDS: Record<string, Command> = {
  ...BOOK_COMMANDS,
  ...ACCOUNT_COMMANDS,
  ...ENTRY_COMMANDS,
  ...RECEIPT_COMMANDS,
  ...REPORT_COMMANDS,
  ...FILE_COMMANDS,
  ...VAULT_COMMANDS,
  ...MCP_COMMANDS,
};

const AREAS = [BOOK_HELP, ACCOUNT_HELP, ENTRY_HELP, RECEIPT_HELP, REPORT_HELP, FILE_HELP, VAULT_HELP, MCP_HELP];

export const HELP = `Usage: tc-books <command> [options]

${AREAS.join('\n\n')}

<book>, <entry> and <account> are ids, or the first 4 or more characters of an id. A <book> can also be its exact name, an <account> its code.
Pass - instead of a file to read standard input or write standard output.

Options, also before the command
  --json         Print JSON: results on standard output, errors as {"error", "exitCode"} on standard error
  --dir <path>   Library to use (default: $TC_BOOKS_DIR, or the user's data directory)
  --book <book>  Book to use (default: the one chosen with "book use", as the app's selected book)
  -h, --help     Show this help, or the help of a command. "help --json" lists every command

Exit codes: 0 done, 1 could not be done, 2 wrong use`;

/** The lines of the help that describe `name`, with their continuation lines. */
function commandHelp(name: string): string {
  const lines: string[] = [];
  for (const area of AREAS) {
    let taking = false;
    for (const line of area.split('\n')) {
      if (/^ {2}\S/.test(line)) taking = line.slice(2).startsWith(`${name} `) || line.slice(2) === name || line.slice(2).startsWith(`${name}  `);
      else if (!/^ {3,}\S/.test(line)) taking = false;
      if (taking) lines.push(line);
    }
  }
  return `Usage: tc-books ${name} [options]\n\n${lines.join('\n') || `  ${name}`}\n\nSee tc-books --help for the options of every command`;
}

function describeCommands(): object {
  return Object.entries(COMMANDS).map(([command, { args, options = {}, long }]) => ({
    command,
    arguments: { least: args[0], most: args[1] },
    options: Object.entries({ ...options, ...GLOBAL_OPTIONS } as ParseArgsOptionsConfig).map(([name, option]) => ({ name: `--${name}`, type: option.type, ...(option.multiple ? { multiple: true } : {}) })),
    ...(long ? { runsUntilStopped: true } : {}),
  }));
}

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

function parse(args: string[], options: ParseArgsOptionsConfig, allowPositionals: boolean) {
  try {
    return parseArgs({ args, options, strict: true, allowPositionals });
  } catch (error) {
    throw new UsageError(`${error instanceof Error ? error.message : String(error)}. See tc-books --help`);
  }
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
  parse(leading, GLOBAL_OPTIONS, false);
  let args = [...argv.slice(lead), ...leading];

  const asksHelp = args[0] === 'help';
  if (asksHelp) args = args.slice(1);
  const words = args.filter((word) => !word.startsWith('-'));
  const two = words.length > 1 ? `${words[0]} ${words[1]}` : undefined;
  const known = (name: string | undefined): name is string => name !== undefined && Object.hasOwn(COMMANDS, name);
  const name = args[0] === words[0] && known(two) && args[1] === words[1] ? two : args[0] !== undefined && known(args[0]) ? args[0] : undefined;

  if (asksHelp || args[0] === undefined || args[0].startsWith('-')) {
    if (asksHelp && args[0] !== undefined && !args[0].startsWith('-') && !name) throw new UsageError(`Unknown command: ${args[0]}. See tc-books --help`);
    const json = args.includes('--json');
    io.stdout(json ? `${JSON.stringify(describeCommands(), null, 2)}\n` : `${name ? commandHelp(name) : HELP}\n`);
    return 0;
  }
  if (!name) {
    const group = Object.keys(COMMANDS).some((command) => command.startsWith(`${args[0]} `));
    throw new UsageError(`Unknown command: ${group && args[1] !== undefined ? `${args[0]} ${args[1]}` : args[0]}. See tc-books --help`);
  }
  const command = COMMANDS[name];
  const rest = args.slice(name.split(' ').length);

  const { values, positionals } = parse(rest, { ...command.options, ...GLOBAL_OPTIONS }, true);
  if (values.help) {
    io.stdout(`${commandHelp(name)}\n`);
    return 0;
  }
  const [least, most] = command.args;
  if (positionals.length < least || positionals.length > most) {
    throw new UsageError(`Wrong number of arguments for ${name}. See tc-books ${name} --help`);
  }
  if (values.dir === '') throw new UsageError('--dir needs a path');
  const dir = resolve(io.cwd, typeof values.dir === 'string' ? values.dir : defaultDir(io));

  const store = openStore(dir);
  try {
    const ctx: Ctx = { io, store, dir, today: io.today ?? todayYmd, json: values.json === true };
    // A command is one transaction; commands that keep running make their own.
    const output = command.long
      ? await command.run(ctx, positionals, values as Values)
      : await store.transactAsync(async () => command.run(ctx, positionals, values as Values));
    if (output) io.stdout(values.json ? `${JSON.stringify(output.json, null, 2)}\n` : `${printable(output.text)}\n`);
    return output?.exitCode ?? 0;
  } finally {
    store.close();
  }
}

export async function run(argv: string[], io: Io): Promise<number> {
  try {
    return await main(argv, io);
  } catch (error) {
    const exitCode = error instanceof UsageError ? 2 : 1;
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(argv.includes('--json') ? `${JSON.stringify({ error: message, exitCode })}\n` : `tc-books: ${printable(message)}\n`);
    return exitCode;
  }
}
