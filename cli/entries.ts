import type { Account, JournalEntry, JournalLine } from '../src/types.ts';
import { accountResolver } from '../src/lib/mcpCore.ts';
import { buildQuickEntry, calendarDate, entryDebitTotal, nowIso, validateEntry } from '../src/lib/journalCore.ts';
import { BOOK_OPTION, find, findAccountRef, multiple, openBook, opt, opts, string, table, yen } from './command.ts';
import type { Command, Ctx, Output, Values } from './command.ts';

export const ENTRY_HELP = `Entries
  entries [--from <date>] [--to <date>] [--account <account>] [--limit <n>]
                                       List entries, newest first
  get <entry>                          Show one entry
  add <date> <description> --debit <account>=<amount> --credit <account>=<amount> [--memo <text>]
                                       Add a journal entry; repeat --debit and --credit for more lines
  add -                                Add an entry from JSON on standard input:
                                       {"date", "description", "lines": [{"accountId", "debit", "credit"}], "memo"}
  expense <amount> <category> [--method <account>] [--date <date>] [--description <text>] [--memo <text>]
                                       Record an expense (the method defaults to the first payment account)
  income <amount> <category> [--method <account>] [--date <date>] [--description <text>] [--memo <text>]
                                       Record income
  edit <entry> [--date <date>] [--description <text>] [--memo <text>] [--debit ...] [--credit ...]
                                       Change an entry; giving --debit or --credit replaces all its lines
  delete <entry>                       Delete an entry`;

function parseAmount(text: string): number {
  const trimmed = text.trim();
  if (!/^(\d+|\d{1,3}(,\d{3})+)$/.test(trimmed)) throw new Error(`Not a valid amount: ${text}`);
  const amount = Number(trimmed.replaceAll(',', ''));
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error(`The amount must be a positive whole number of yen: ${text}`);
  return amount;
}

function activeAccount(accounts: Account[], ref: string): Account {
  const account = findAccountRef(accounts, ref);
  if (account.archived) throw new Error(`The account ${account.code} ${account.name} is archived`);
  return account;
}

function sideLines(accounts: Account[], specs: string[], side: 'debit' | 'credit'): JournalLine[] {
  return specs.map((spec) => {
    const at = spec.lastIndexOf('=');
    if (at <= 0) throw new Error(`Write ${side === 'debit' ? '--debit' : '--credit'} as <account>=<amount>, not ${spec}`);
    const account = activeAccount(accounts, spec.slice(0, at).trim());
    const amount = parseAmount(spec.slice(at + 1));
    return { accountId: account.id, debit: side === 'debit' ? amount : 0, credit: side === 'credit' ? amount : 0 };
  });
}

function flagLines(accounts: Account[], values: Values): JournalLine[] {
  return [...sideLines(accounts, opts(values, 'debit'), 'debit'), ...sideLines(accounts, opts(values, 'credit'), 'credit')];
}

/** Validates like the MCP add_journal_entry tool. */
function checked(entry: JournalEntry, accounts: Account[]): JournalEntry {
  const active = accounts.filter((account) => !account.archived);
  const errors = validateEntry(entry, (id) => active.find((account) => account.id === id));
  if (!Number.isSafeInteger(entryDebitTotal(entry))) errors.push('The debit total exceeds the supported whole-yen amount.');
  if (errors.length) throw new Error(errors.join('\n'));
  return entry;
}

function describe(entry: JournalEntry): string {
  return `${entry.id.slice(0, 8)} ${entry.date} ${entry.description} ${yen(entryDebitTotal(entry))}`;
}

function lineText(accounts: Account[], line: JournalLine): string {
  const account = accountResolver(accounts)(line.accountId);
  const label = account ? `${account.code} ${account.name}` : line.accountId;
  return line.debit > 0 ? `  Dr ${label}  ${yen(line.debit)}` : `  Cr ${label}  ${yen(line.credit)}`;
}

function summary(entry: JournalEntry, accounts: Account[]): string {
  return [`${entry.id.slice(0, 8)}  ${entry.date}  ${entry.description}`, ...entry.lines.map((line) => lineText(accounts, line))].join('\n');
}

function optionalDate(values: Values, key: string): string | undefined {
  const value = opt(values, key);
  return value === undefined ? undefined : calendarDate(value);
}

function addFromJson(raw: string, accounts: Account[]): JournalEntry {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('Standard input is not JSON');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Standard input must be a JSON object');
  const input = data as Record<string, unknown>;
  if (typeof input.description !== 'string') throw new Error('description must be a string');
  if (!Array.isArray(input.lines)) throw new Error('lines must be an array');
  if (input.memo !== undefined && typeof input.memo !== 'string') throw new Error('memo must be a string');
  const lines = input.lines.map((item: unknown, index): JournalLine => {
    if (!item || typeof item !== 'object') throw new Error(`Line ${index + 1} must be an object`);
    const line = item as Record<string, unknown>;
    if (typeof line.accountId !== 'string') throw new Error(`Line ${index + 1} needs an accountId`);
    return {
      accountId: activeAccount(accounts, line.accountId).id,
      debit: (line.debit ?? 0) as number,
      credit: (line.credit ?? 0) as number,
    };
  });
  const now = nowIso();
  const entry: JournalEntry = {
    id: crypto.randomUUID(),
    date: calendarDate(input.date),
    description: input.description.trim(),
    lines,
    source: 'manual',
    createdAt: now,
    updatedAt: now,
  };
  if (input.memo !== undefined && input.memo.trim()) entry.memo = input.memo;
  return entry;
}

async function add(ctx: Ctx, args: string[], values: Values): Promise<Output> {
  const { book, accounts } = openBook(ctx, values);
  let entry: JournalEntry;
  if (args.length === 1) {
    if (args[0] !== '-') throw new Error('Wrong number of arguments for add. See tc-books --help');
    entry = addFromJson(await ctx.io.stdin(), accounts);
  } else {
    const now = nowIso();
    entry = {
      id: crypto.randomUUID(),
      date: calendarDate(args[0]),
      description: args[1].trim(),
      lines: flagLines(accounts, values),
      source: 'manual',
      createdAt: now,
      updatedAt: now,
    };
    const memo = opt(values, 'memo');
    if (memo) entry.memo = memo;
  }
  checked(entry, accounts);
  ctx.store.putEntry(book.id, entry);
  return { text: `Added ${describe(entry)}`, json: { bookId: book.id, entry } };
}

function quick(kind: 'expense' | 'income'): Command {
  return {
    args: [2, 2],
    options: { ...BOOK_OPTION, method: string, date: string, description: string, memo: string },
    run(ctx, [amountText, categoryRef], values) {
      const { book, accounts } = openBook(ctx, values);
      const amount = parseAmount(amountText);
      const wanted = kind === 'expense' ? 'expense' : 'revenue';
      const category = activeAccount(accounts, categoryRef);
      if (category.type !== wanted) throw new Error(`The category must be a${wanted === 'expense' ? 'n' : ''} ${wanted} account, but ${category.code} ${category.name} is ${category.type}`);
      const methodRef = opt(values, 'method');
      const method = methodRef !== undefined
        ? activeAccount(accounts, methodRef)
        : accounts.find((account) => account.paymentMethod && !account.archived);
      if (!method) throw new Error('There is no payment account. Choose one with --method');
      const entry = buildQuickEntry({
        kind,
        date: optionalDate(values, 'date') ?? calendarDate(ctx.today()),
        amount,
        categoryAccountId: category.id,
        methodAccountId: method.id,
        description: (opt(values, 'description') ?? category.name).trim(),
      });
      const memo = opt(values, 'memo');
      if (memo) entry.memo = memo;
      checked(entry, accounts);
      ctx.store.putEntry(book.id, entry);
      return { text: `Added ${describe(entry)}`, json: { bookId: book.id, entry } };
    },
  };
}

export const ENTRY_COMMANDS: Record<string, Command> = {
  entries: {
    args: [0, 0],
    options: { ...BOOK_OPTION, from: string, to: string, account: string, limit: string },
    run(ctx, _args, values) {
      const { book, accounts } = openBook(ctx, values);
      const from = optionalDate(values, 'from');
      const to = optionalDate(values, 'to');
      const accountRef = opt(values, 'account');
      const accountId = accountRef === undefined ? undefined : findAccountRef(accounts, accountRef).id;
      const limitText = opt(values, 'limit');
      if (limitText !== undefined && !/^[1-9]\d*$/.test(limitText)) throw new Error('--limit needs a positive number');
      let entries = ctx.store.entries(book.id).filter(
        (entry) =>
          (!from || entry.date >= from) &&
          (!to || entry.date <= to) &&
          (!accountId || entry.lines.some((line) => line.accountId === accountId)),
      );
      if (limitText !== undefined) entries = entries.slice(0, Number(limitText));
      return { text: entries.map((entry) => summary(entry, accounts)).join('\n'), json: { bookId: book.id, entries } };
    },
  },
  get: {
    args: [1, 1],
    options: BOOK_OPTION,
    run(ctx, [ref], values) {
      const { book, accounts } = openBook(ctx, values);
      const entry = find(ctx.store.entries(book.id), ref, 'entry');
      const rows = [
        ['Id', entry.id],
        ['Date', entry.date],
        ['Description', entry.description],
        ...(entry.memo ? [['Memo', entry.memo]] : []),
        ['Source', entry.source],
        ['Created', entry.createdAt],
        ['Updated', entry.updatedAt],
      ];
      return { text: `${table(rows)}\n${entry.lines.map((line) => lineText(accounts, line)).join('\n')}`, json: { bookId: book.id, entry } };
    },
  },
  add: {
    args: [1, 2],
    options: { ...BOOK_OPTION, debit: multiple, credit: multiple, memo: string },
    run: (ctx, args, values) => add(ctx, args, values),
  },
  expense: quick('expense'),
  income: quick('income'),
  edit: {
    args: [1, 1],
    options: { ...BOOK_OPTION, date: string, description: string, memo: string, debit: multiple, credit: multiple },
    run(ctx, [ref], values) {
      const { book, accounts } = openBook(ctx, values);
      const current = find(ctx.store.entries(book.id), ref, 'entry');
      const entry: JournalEntry = { ...current, lines: current.lines.map((line) => ({ ...line })) };
      const date = optionalDate(values, 'date');
      if (date) entry.date = date;
      const description = opt(values, 'description');
      if (description !== undefined) entry.description = description.trim();
      const memo = opt(values, 'memo');
      if (memo !== undefined) {
        if (memo) entry.memo = memo;
        else delete entry.memo;
      }
      if (opts(values, 'debit').length || opts(values, 'credit').length) entry.lines = flagLines(accounts, values);
      entry.updatedAt = nowIso();
      checked(entry, accounts);
      ctx.store.putEntry(book.id, entry);
      return { text: `Updated ${describe(entry)}`, json: { bookId: book.id, entry } };
    },
  },
  delete: {
    args: [1, 1],
    options: BOOK_OPTION,
    run(ctx, [ref], values) {
      const { book } = openBook(ctx, values);
      const entry = find(ctx.store.entries(book.id), ref, 'entry');
      ctx.store.deleteEntry(book.id, entry.id);
      return { text: `Deleted ${describe(entry)}`, json: { bookId: book.id, deleted: entry } };
    },
  },
};
