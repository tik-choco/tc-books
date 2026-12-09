// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { run } from './app.ts';
import { ACCESS_KEY, checkArguments } from './mcp.ts';
import { openLibrary } from './store.ts';
import { seed } from './sync.ts';
import type { Io } from './app.ts';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tc-books-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Result {
  code: number;
  out: string;
  err: string;
}

function makeIo(dir: string, stdin: string, out: string[], err: string[]): Io {
  return {
    stdout: (text) => void out.push(text),
    stderr: (text) => void err.push(text),
    stdin: async () => stdin,
    env: {},
    cwd: dir,
    today: () => '2026-03-15',
  };
}

async function cli(dir: string, args: string[], stdin = ''): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(['--dir', dir, ...args], makeIo(dir, stdin, out, err));
  return { code, out: out.join(''), err: err.join('') };
}

async function json<T = any>(dir: string, args: string[], stdin = ''): Promise<T> {
  const result = await cli(dir, ['--json', ...args], stdin);
  expect(result.err).toBe('');
  expect(result.code).toBe(0);
  return JSON.parse(result.out) as T;
}

async function seeded(): Promise<string> {
  const dir = tempDir();
  expect((await cli(dir, ['book', 'add', 'Home'])).code).toBe(0);
  expect((await cli(dir, ['add', '2026-03-01', 'Salary', '--debit', 'bank=300,000', '--credit', 'salary=300000'])).code).toBe(0);
  expect((await cli(dir, ['expense', '1200', 'food'])).code).toBe(0);
  return dir;
}

describe('basics', () => {
  it('prints help', async () => {
    const dir = tempDir();
    for (const args of [[], ['help'], ['-h'], ['--help']]) {
      const out: string[] = [];
      const code = await run(args, makeIo(dir, '', out, []));
      expect(code).toBe(0);
      expect(out.join('')).toContain('Usage: tc-books <command> [options]');
    }
    for (const args of [['books', '--help'], ['help', 'books']]) {
      const out: string[] = [];
      expect(await run(args, makeIo(dir, '', out, []))).toBe(0);
      expect(out.join('')).toContain('Usage: tc-books books');
    }
    const out: string[] = [];
    expect(await run(['help', '--json'], makeIo(dir, '', out, []))).toBe(0);
    const described = JSON.parse(out.join(''));
    expect(described.find((item: { command: string }) => item.command === 'vault sync')).toMatchObject({ runsUntilStopped: true });
    expect(described.find((item: { command: string }) => item.command === 'add').options.map((option: { name: string }) => option.name)).toContain('--debit');
  });

  it('rejects unknown commands', async () => {
    const result = await cli(tempDir(), ['frobnicate']);
    expect(result.code).toBe(2);
    expect(result.err).toBe('tc-books: Unknown command: frobnicate. See tc-books --help\n');
    expect((await cli(tempDir(), ['book', 'books'])).err).toContain('Unknown command: book books');
    expect((await cli(tempDir(), ['books', 'extra'])).err).toContain('Wrong number of arguments for books');
    const asJson = await cli(tempDir(), ['--json', 'frobnicate']);
    expect(JSON.parse(asJson.err)).toEqual({ error: 'Unknown command: frobnicate. See tc-books --help', exitCode: 2 });
    expect((await cli(tempDir(), ['get', 'nothing'])).code).toBe(1);
  });

  it('manages books and the default', async () => {
    const dir = tempDir();
    // As in the app, a new library has one book.
    let listed = await json(dir, ['books']);
    expect(listed.books.map((b: { id: string; name: string }) => [b.id, b.name])).toEqual([['default', '家計']]);
    expect(listed.defaultBookId).toBe('default');
    const second = (await json(dir, ['book', 'add', 'Club', '--kind', 'circle'])).book;
    expect(second.roomId).toMatch(/^[0-9a-f]{32}$/);
    expect((await json(dir, ['books'])).defaultBookId).toBe('default');
    expect((await cli(dir, ['book', 'use', 'Club'])).code).toBe(0);
    listed = await json(dir, ['books']);
    expect(listed.defaultBookId).toBe(second.id);
    expect((await json(dir, ['accounts'])).accounts.some((a: { id: string }) => a.id === 'membership-fee')).toBe(true);
    expect((await cli(dir, ['book', 'add', 'X', '--kind', 'nope'])).code).toBe(1);
    expect((await cli(dir, ['book', 'rename', second.id.slice(0, 8), 'Circle'])).code).toBe(0);
    const failed = await cli(dir, ['book', 'delete', 'Circle']);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain('--force');
    expect((await cli(dir, ['book', 'delete', 'Circle', '--force'])).code).toBe(0);
    listed = await json(dir, ['books']);
    expect(listed.defaultBookId).toBe('default');
    expect(listed.books).toHaveLength(1);
    expect((await cli(dir, ['book', 'delete', 'default', '--force'])).err).toContain('last book');
  });

  it('records edits as the app does, for MistVault', async () => {
    const dir = await seeded();
    const { entries } = await json(dir, ['entries']);
    await json(dir, ['delete', entries[0].id.slice(0, 8)]);
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(join(dir, 'books.sqlite'));
    const value = (key: string) => JSON.parse(String(db.prepare('SELECT value FROM storage WHERE key = ?').get(key)?.value));
    const records = value('tc-books:vault-metadata-v1').records as { kind: string; id: string; deleted: boolean }[];
    db.close();
    expect(records.find((record) => record.kind === 'entry' && record.id === entries[0].id)).toMatchObject({ deleted: true });
    expect(records.find((record) => record.kind === 'entry' && record.id === entries[1].id)).toMatchObject({ deleted: false });
  });

  it('opens a library of tc-books 0.1 with its books and entries', async () => {
    const dir = tempDir();
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(join(dir, 'books.sqlite'));
    const entry = { id: 'old-entry', date: '2026-01-02', description: 'Old', lines: [{ accountId: 'food', debit: 10, credit: 0 }, { accountId: 'cash', debit: 0, credit: 10 }], source: 'manual', createdAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' };
    db.exec(`
      CREATE TABLE books (id TEXT PRIMARY KEY, position INTEGER, json TEXT NOT NULL);
      CREATE TABLE entries (id TEXT PRIMARY KEY, book_id TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE accounts (book_id TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (book_id, id));
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      PRAGMA user_version = 1;
    `);
    db.prepare('INSERT INTO books VALUES (?, ?, ?)').run('b1', 1, JSON.stringify({ id: 'b1', name: 'Home', kind: 'household', createdAt: '2026-01-01T00:00:00.000Z' }));
    db.prepare('INSERT INTO books VALUES (?, ?, ?)').run('b2', 2, JSON.stringify({ id: 'b2', name: 'Club', kind: 'circle', createdAt: '2026-01-01T00:00:00.000Z' }));
    db.prepare('INSERT INTO entries VALUES (?, ?, ?)').run('old-entry', 'b1', JSON.stringify(entry));
    db.prepare("INSERT INTO settings VALUES ('default-book', 'b2')").run();
    db.close();
    const listed = await json(dir, ['books']);
    expect(listed.books.map((b: { id: string; name: string; entries: number }) => [b.id, b.name, b.entries])).toEqual([['b1', 'Home', 1], ['b2', 'Club', 0]]);
    expect(listed.defaultBookId).toBe('b2');
    expect((await json(dir, ['get', 'old-entry', '--book', 'Home'])).entry).toEqual(entry);
  });

  it('accepts global options before the command', async () => {
    const dir = tempDir();
    await cli(dir, ['book', 'add', 'Home']);
    const out: string[] = [];
    const code = await run(['--json', '--dir', dir, 'books'], makeIo(dir, '', out, []));
    expect(code).toBe(0);
    expect(JSON.parse(out.join('')).books).toHaveLength(2);
    const bad = await cli(dir, ['--dir', '', 'books']);
    expect(bad.code).toBe(2);
  });

  it('refuses a library from a newer version', async () => {
    const dir = await seeded();
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(join(dir, 'books.sqlite'));
    db.exec('PRAGMA user_version = 99');
    db.close();
    const result = await cli(dir, ['books']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('newer version of tc-books');
  });
});

describe('accounts', () => {
  it('adds and archives accounts', async () => {
    const dir = await seeded();
    const { account } = await json(dir, ['account', 'add', '190', 'Prepaid', '--type', 'asset', '--payment']);
    expect(account.isCustom).toBe(true);
    expect((await cli(dir, ['account', 'add', '190', 'Again', '--type', 'asset'])).err).toContain('already used');
    expect((await cli(dir, ['account', 'archive', 'Prepaid'])).err).toContain('No such account');
    expect((await cli(dir, ['account', 'archive', '190'])).code).toBe(0);
    expect((await json(dir, ['accounts'])).accounts.some((a: { code: string }) => a.code === '190')).toBe(false);
    expect((await json(dir, ['accounts', '--all'])).accounts.some((a: { code: string }) => a.code === '190')).toBe(true);
    const archivedUse = await cli(dir, ['add', '2026-03-02', 'x', '--debit', '190=10', '--credit', 'cash=10']);
    expect(archivedUse.code).toBe(1);
    expect((await cli(dir, ['account', 'unarchive', '190'])).code).toBe(0);
    expect((await cli(dir, ['add', '2026-03-02', 'x', '--debit', '190=10', '--credit', 'cash=10'])).code).toBe(0);
    expect((await json(dir, ['accounts', '--type', 'expense'])).accounts.every((a: { type: string }) => a.type === 'expense')).toBe(true);
  });
});

describe('entries', () => {
  it('adds entries from JSON on standard input using account codes', async () => {
    const dir = tempDir();
    await cli(dir, ['book', 'add', 'Home']);
    const body = JSON.stringify({
      date: '2026-03-02',
      description: 'Lunch',
      memo: 'with team',
      lines: [{ accountId: '502', debit: 800, credit: 0 }, { accountId: 'cash', debit: 0, credit: 800 }],
    });
    const { entry } = await json(dir, ['add', '-'], body);
    expect(entry.source).toBe('manual');
    expect(entry.lines[0].accountId).toBe('dining');
    expect(entry.memo).toBe('with team');
    expect((await cli(dir, ['add', '-'], 'nope')).err).toContain('not JSON');
  });

  it('rejects an unbalanced entry', async () => {
    const dir = tempDir();
    await cli(dir, ['book', 'add', 'Home']);
    const result = await cli(dir, ['add', '2026-03-02', 'Bad', '--debit', 'food=100', '--credit', 'cash=50']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('借方合計と貸方合計が一致しません');
    expect((await cli(dir, ['add', '2026-02-30', 'Bad', '--debit', 'food=100', '--credit', 'cash=100'])).code).toBe(1);
    expect((await cli(dir, ['add', '2026-03-02', 'Bad', '--debit', 'food=0', '--credit', 'cash=0'])).code).toBe(1);
    expect((await cli(dir, ['add', '2026-03-02', 'Bad', '--debit', 'food', '--credit', 'cash=1'])).code).toBe(1);
    expect((await json(dir, ['entries'])).entries).toHaveLength(0);
  });

  it('records expenses and income', async () => {
    const dir = tempDir();
    await cli(dir, ['book', 'add', 'Home']);
    const { entry } = await json(dir, ['expense', '1,200', 'food', '--method', 'credit-card', '--description', 'Market']);
    expect(entry.date).toBe('2026-03-15');
    expect(entry.source).toBe('quick');
    expect(entry.lines).toEqual([
      { accountId: 'food', debit: 1200, credit: 0 },
      { accountId: 'credit-card', debit: 0, credit: 1200 },
    ]);
    const income = (await json(dir, ['income', '5000', 'salary', '--date', '2026-03-10'])).entry;
    expect(income.lines[0].accountId).toBe('cash');
    expect((await cli(dir, ['expense', '100', 'salary'])).err).toContain('must be an expense');
    expect((await cli(dir, ['income', '100', 'food'])).err).toContain('must be a revenue');
    expect((await cli(dir, ['expense', '-5', 'food'])).code).toBe(2);
  });

  it('lists, shows, edits and deletes entries by id prefix', async () => {
    const dir = await seeded();
    const { entries } = await json(dir, ['entries']);
    expect(entries.map((e: { description: string }) => e.description)).toEqual(['食費', 'Salary']);
    const expense = entries[0];
    const prefix = expense.id.slice(0, 8);
    expect((await cli(dir, ['entries'])).out).toContain(`${prefix}  2026-03-15  食費`);
    expect((await cli(dir, ['entries'])).out).toContain('  Dr 501 食費  ¥1,200');
    expect((await json(dir, ['entries', '--account', 'salary'])).entries).toHaveLength(1);
    expect((await json(dir, ['entries', '--from', '2026-03-10'])).entries).toHaveLength(1);
    expect((await json(dir, ['entries', '--limit', '1'])).entries).toHaveLength(1);
    const detail = await cli(dir, ['get', prefix]);
    expect(detail.out).toContain('Source');
    expect((await cli(dir, ['get', 'abc'])).err).toContain('No such entry: abc');

    const edited = (await json(dir, ['edit', prefix, '--description', 'Groceries', '--memo', 'm', '--credit', 'bank=1500', '--debit', 'food=1500'])).entry;
    expect(edited.description).toBe('Groceries');
    expect(edited.createdAt).toBe(expense.createdAt);
    expect(edited.source).toBe('quick');
    expect(edited.updatedAt >= expense.updatedAt).toBe(true);
    expect(edited.lines).toHaveLength(2);
    expect((await cli(dir, ['edit', prefix, '--debit', 'food=1'])).code).toBe(1);

    expect((await cli(dir, ['delete', prefix])).code).toBe(0);
    expect((await json(dir, ['entries'])).entries).toHaveLength(1);
  });
});

describe('reports', () => {
  it('computes the trial balance, income statement and balance sheet', async () => {
    const dir = await seeded();
    const tb = await json(dir, ['report', 'trial-balance']);
    expect(tb.totalDebit).toBe(301200);
    expect(tb.totalCredit).toBe(301200);
    expect((await cli(dir, ['report', 'trial-balance'])).out).toContain('Total');

    const is = await json(dir, ['report', 'income-statement', '--month', '2026-03']);
    expect(is.totalRevenue).toBe(300000);
    expect(is.totalExpense).toBe(1200);
    expect(is.netIncome).toBe(298800);
    expect((await cli(dir, ['report', 'income-statement', '--month', '2026-03', '--from', '2026-03-01'])).code).toBe(1);

    const bs = await json(dir, ['report', 'balance-sheet']);
    expect(bs.asOf).toBe('2026-03-15');
    expect(bs.totalAssets).toBe(298800);
    expect(bs.totalAssets).toBe(bs.totalLiabilitiesEquity);
    expect(bs.balanced).toBe(true);
    expect((await json(dir, ['report', 'balance-sheet', '--as-of', '2026-02-28'])).totalAssets).toBe(0);

    const monthly = await json(dir, ['report', 'monthly', '2026-03']);
    expect(monthly.net).toBe(298800);
    expect((await cli(dir, ['report', 'monthly', '2026-13'])).code).toBe(1);

    const ledger = await json(dir, ['ledger', 'bank']);
    expect(ledger.rows).toHaveLength(1);
    expect(ledger.rows[0].balance).toBe(300000);
    expect((await cli(dir, ['ledger', '102'])).out).toContain('¥300,000');
  });
});

describe('export and import', () => {
  it('round-trips through a file, as the app imports it', async () => {
    const dir = await seeded();
    await cli(dir, ['account', 'add', '190', 'Prepaid', '--type', 'asset']);
    await cli(dir, ['book', 'add', 'Club', '--kind', 'circle']);
    const exported = await cli(dir, ['export', 'all.json']);
    expect(exported.out).toBe('Exported 3 books (2 entries) to all.json\n');

    const other = tempDir();
    writeFileSync(join(other, 'in.json'), readFileSync(join(dir, 'all.json')));
    const imported = await json(other, ['import', 'in.json']);
    // The default book of both merges; the others are new books with ids of their own, as in the app.
    expect(imported).toEqual({ booksCreated: 2, booksMerged: 1, entriesAdded: 2, entriesUpdated: 0, entriesSkipped: 0, accountsChanged: 1 });
    expect((await json(other, ['import', 'in.json']))).toMatchObject({ booksCreated: 0, booksMerged: 3, entriesAdded: 0 });
    expect((await json(other, ['books'])).books.map((b: { name: string; kind: string }) => [b.name, b.kind])).toEqual([['家計', 'household'], ['Home', 'household'], ['Club', 'circle']]);
  });

  it('exports one book and writes to standard output', async () => {
    const dir = await seeded();
    await cli(dir, ['book', 'add', 'Club']);
    const result = await cli(dir, ['export', '-', '--book', 'Home']);
    expect(result.code).toBe(0);
    const bundle = JSON.parse(result.out);
    expect(bundle.v).toBe(2);
    expect(bundle.books).toHaveLength(1);
    expect(bundle.books[0].book.name).toBe('Home');
  });

  it('merges by updatedAt and never deletes', async () => {
    const dir = await seeded();
    const bundle = JSON.parse((await cli(dir, ['export', '-'])).out);
    const entry = bundle.books[0].entries.find((e: { description: string }) => e.description === 'Salary');

    const newer = structuredClone(bundle);
    const changed = newer.books[0].entries.find((e: { id: string }) => e.id === entry.id);
    changed.description = 'Pay';
    changed.updatedAt = '2099-01-01T00:00:00.000Z';
    let result = await json(dir, ['import', '-'], JSON.stringify(newer));
    expect(result).toMatchObject({ booksCreated: 0, entriesAdded: 0, entriesUpdated: 1, entriesSkipped: 0 });
    expect((await json(dir, ['get', entry.id.slice(0, 8)])).entry.description).toBe('Pay');

    const older = structuredClone(bundle);
    older.books[0].entries.find((e: { id: string }) => e.id === entry.id).description = 'Old';
    older.books[0].entries.find((e: { id: string }) => e.id === entry.id).updatedAt = '2000-01-01T00:00:00.000Z';
    result = await json(dir, ['import', '-'], JSON.stringify(older));
    expect(result).toMatchObject({ entriesAdded: 0, entriesUpdated: 0 });
    expect((await json(dir, ['get', entry.id.slice(0, 8)])).entry.description).toBe('Pay');

    const empty = structuredClone(bundle);
    empty.books[0].entries = [];
    await json(dir, ['import', '-'], JSON.stringify(empty));
    expect((await json(dir, ['entries'])).entries).toHaveLength(2);
  });

  it('accepts a v1 bundle and skips invalid entries', async () => {
    const dir = await seeded();
    const good = JSON.parse((await cli(dir, ['export', '-'])).out).books[0].entries[0];
    const other = tempDir();
    const v1 = {
      v: 1,
      entries: [
        { ...good, id: 'a-good-one' },
        { ...good, id: 'unbalanced', lines: [{ accountId: 'food', debit: 100, credit: 0 }, { accountId: 'cash', debit: 0, credit: 50 }] },
        { id: 'unreadable' },
      ],
      customAccounts: [],
      exportedAt: '2026-01-01T00:00:00.000Z',
    };
    const result = await json(other, ['import', '-'], JSON.stringify(v1));
    expect(result).toEqual({ booksCreated: 0, booksMerged: 1, entriesAdded: 1, entriesUpdated: 0, entriesSkipped: 2, accountsChanged: 0 });
    expect((await json(other, ['books'])).books[0].id).toBe('default');
    expect((await cli(other, ['import', '-'], '{"v":3}')).code).toBe(1);
  });
});

describe('mcp', () => {
  async function session(dir: string, messages: unknown[]): Promise<any[]> {
    const input = new PassThrough();
    const out: string[] = [];
    const io = { ...makeIo(dir, '', out, []), stdinStream: input };
    const done = run(['--dir', dir, 'mcp'], io);
    for (const message of messages) input.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`);
    input.end();
    expect(await done).toBe(0);
    return out.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  }

  it('serves initialize, tools/list and tools/call', async () => {
    const dir = tempDir();
    const { book } = await json(dir, ['book', 'add', 'Home']);
    await json(dir, ['mcp', 'access', book.id, 'write']);
    const replies = await session(dir, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      {
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: {
          name: 'add_journal_entry',
          arguments: { bookId: book.id, date: '2026-03-02', description: 'Lunch', lines: [{ accountId: 'dining', debit: 900, credit: 0 }, { accountId: 'cash', debit: 0, credit: 900 }] },
        },
      },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_report', arguments: { bookId: book.id, report: 'income_statement' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope', arguments: {} } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_report', arguments: { bookId: book.id, report: 'x' } } },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'list_books', arguments: { extra: 1 } } },
      { jsonrpc: '2.0', id: 8, method: 'ping' },
      '{not json',
      { jsonrpc: '2.0', id: 9 },
    ]);
    const byId = (id: number) => replies.find((reply) => reply.id === id);
    expect(byId(1).result.protocolVersion).toBe('2025-06-18');
    expect(byId(1).result.serverInfo.name).toBe('tc-books');
    expect(byId(2).result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      'add_journal_entry', 'delete_journal_entry', 'get_report', 'list_accounts', 'list_books', 'list_journal_entries', 'update_journal_entry',
    ]);
    expect(byId(3).result.structuredContent.entry.description).toBe('Lunch');
    expect(byId(4).result.structuredContent.totalExpense).toBe(900);
    expect(byId(5).error.code).toBe(-32602);
    expect(byId(6).result.isError).toBe(true);
    expect(byId(7).result.isError).toBe(true);
    expect(byId(8).result).toEqual({});
    expect(replies.find((reply) => reply.error?.code === -32700).id).toBeNull();
    expect(byId(9).error.code).toBe(-32600);
    expect(replies.some((reply) => reply.id === undefined)).toBe(false);

    expect((await json(dir, ['entries', '--book', 'Home'])).entries).toHaveLength(1);
  });
});

describe('mcp arguments', () => {
  const addSchema = {
    type: 'object',
    properties: {
      bookId: { type: 'string', minLength: 1 },
      description: { type: 'string', maxLength: 5 },
      lines: {
        type: 'array', minItems: 2, maxItems: 3,
        items: { type: 'object', properties: { accountId: { type: 'string' }, debit: { type: 'integer', minimum: 0, maximum: 100 } }, required: ['accountId', 'debit'], additionalProperties: false },
      },
    },
    required: ['bookId', 'lines'],
    additionalProperties: false,
  };
  const line = (debit: unknown) => ({ accountId: 'cash', debit });
  const check = (args: Record<string, unknown>) => () => checkArguments(addSchema, args);

  it('checks lengths, bounds and the items of arrays, as the schema declares', () => {
    expect(check({ bookId: 'b', description: '12345', lines: [line(0), line(100)] })).not.toThrow();
    expect(check({ bookId: '', lines: [line(0), line(0)] })).toThrow('Argument bookId must have at least 1 characters');
    expect(check({ bookId: 'b', description: '123456', lines: [line(0), line(0)] })).toThrow('at most 5 characters');
    expect(check({ bookId: 'b', lines: [line(0)] })).toThrow('Argument lines must have at least 2 items');
    expect(check({ bookId: 'b', lines: [line(0), line(0), line(0), line(0)] })).toThrow('at most 3 items');
    expect(check({ bookId: 'b', lines: [line(0), line(-1)] })).toThrow('Argument lines[1].debit must be at least 0');
    expect(check({ bookId: 'b', lines: [line(0), line('9')] })).toThrow('Argument lines[1].debit must be of type integer');
    expect(check({ bookId: 'b', lines: [line(0), { accountId: 'cash' }] })).toThrow('Missing argument: lines[1].debit');
    expect(check({ bookId: 'b', lines: [line(0), { ...line(0), note: 'x' }] })).toThrow('Unknown argument: lines[1].note');
    expect(check({ lines: [line(0), line(0)] })).toThrow('Missing argument: bookId');
  });

  it('rejects an over-long description before the tool runs', async () => {
    const dir = tempDir();
    const input = new PassThrough();
    const out: string[] = [];
    const done = run(['--dir', dir, 'mcp'], { ...makeIo(dir, '', out, []), stdinStream: input });
    input.end(`${JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'add_journal_entry', arguments: { bookId: 'default', date: '2026-03-02', description: 'x'.repeat(501), lines: [{ accountId: 'dining', debit: 1, credit: 0 }, { accountId: 'cash', debit: 0, credit: 1 }] } },
    })}\n`);
    expect(await done).toBe(0);
    const reply = JSON.parse(out.join('').trim());
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain('at most 500 characters');
    expect((await json(dir, ['entries', '--book', 'default'])).entries).toHaveLength(0);
  });
});

describe('vault sync seed', () => {
  it('keeps the node id and the MCP permissions out of the browser', async () => {
    const dir = tempDir();
    await json(dir, ['mcp', 'access', 'default', 'all']);
    const library = openLibrary(dir);
    try {
      library.storage.setItem('tc-books:node-id', 'dummy-node');
      expect(library.snapshot().has(ACCESS_KEY)).toBe(true);
      const copy = seed(library);
      expect(copy.has(ACCESS_KEY)).toBe(false);
      expect(copy.has('tc-books:node-id')).toBe(false);
      expect(copy.size).toBeGreaterThan(0);
    } finally {
      library.close();
    }
  });
});

describe('mcp access and history', () => {
  async function call(dir: string, calls: [string, Record<string, unknown>][]): Promise<any[]> {
    const input = new PassThrough();
    const out: string[] = [];
    const done = run(['--dir', dir, 'mcp'], { ...makeIo(dir, '', out, []), stdinStream: input });
    calls.forEach(([name, args], index) => input.write(`${JSON.stringify({ jsonrpc: '2.0', id: index + 1, method: 'tools/call', params: { name, arguments: args } })}\n`));
    input.end();
    expect(await done).toBe(0);
    return out.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line).result);
  }
  const lines = [{ accountId: 'dining', debit: 900, credit: 0 }, { accountId: 'cash', debit: 0, credit: 900 }];

  it('allows what the scope of each book allows', async () => {
    const dir = tempDir();
    // A book that was never set is read only, as in mistl's MCP gateway.
    const [readOnly, listedFirst] = await call(dir, [
      ['add_journal_entry', { bookId: 'default', date: '2026-03-02', description: 'Lunch', lines }],
      ['list_journal_entries', { bookId: 'default' }],
    ]);
    expect(readOnly.isError).toBe(true);
    expect(readOnly.content[0].text).toContain('tc-books mcp access default');
    expect(listedFirst.structuredContent.total).toBe(0);
    expect((await json(dir, ['mcp', 'access'])).books).toEqual([{ id: 'default', name: '家計', scope: 'read' }]);

    await json(dir, ['mcp', 'access', 'default', 'write']);
    const [added] = await call(dir, [['add_journal_entry', { bookId: 'default', date: '2026-03-02', description: 'Lunch', lines }]]);
    const id = added.structuredContent.entry.id;
    const [denied] = await call(dir, [['update_journal_entry', { bookId: 'default', entryId: id, description: 'x' }]]);
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toContain('tc-books mcp access default');

    expect((await json(dir, ['mcp', 'access', 'default', 'destructive'])).books).toEqual([{ id: 'default', name: '家計', scope: 'destructive' }]);
    const [edited, refused] = await call(dir, [
      ['update_journal_entry', { bookId: 'default', entryId: id, description: 'Dinner' }],
      ['add_journal_entry', { bookId: 'default', date: '2026-03-02', description: 'More', lines }],
    ]);
    expect(edited.structuredContent.entry.description).toBe('Dinner');
    expect(refused.isError).toBe(true);

    await json(dir, ['mcp', 'access', 'default', 'all']);
    const [listed, deleted] = await call(dir, [
      ['list_journal_entries', { bookId: 'default' }],
      ['delete_journal_entry', { bookId: 'default', entryId: id }],
    ]);
    expect(listed.structuredContent.total).toBe(1);
    expect(deleted.structuredContent.deleted.id).toBe(id);

    await json(dir, ['mcp', 'access', 'default', 'none']);
    const [books, read] = await call(dir, [['list_books', {}], ['list_journal_entries', { bookId: 'default' }]]);
    expect(books.structuredContent.books).toEqual([]);
    expect(read.isError).toBe(true);
    expect((await cli(dir, ['mcp', 'access', 'default', 'everything'])).code).toBe(1);
  });

  it('keeps the history of MCP changes and undoes them', async () => {
    const dir = tempDir();
    await json(dir, ['mcp', 'access', 'default', 'all']);
    const [added] = await call(dir, [['add_journal_entry', { bookId: 'default', date: '2026-03-02', description: 'Lunch', lines }]]);
    const id = added.structuredContent.entry.id;
    await call(dir, [['update_journal_entry', { bookId: 'default', entryId: id, description: 'Dinner' }], ['delete_journal_entry', { bookId: 'default', entryId: id }]]);
    const history = await json(dir, ['mcp', 'history']);
    expect(history.changes.map((change: { tool: string; change: number }) => [change.change, change.tool])).toEqual([
      [3, 'delete_journal_entry'], [2, 'update_journal_entry'], [1, 'add_journal_entry'],
    ]);
    await json(dir, ['mcp', 'undo', '3']);
    expect((await json(dir, ['get', id])).entry.description).toBe('Dinner');
    await json(dir, ['mcp', 'undo', '2']);
    expect((await json(dir, ['get', id])).entry.description).toBe('Lunch');
    expect((await cli(dir, ['mcp', 'undo', '2'])).err).toContain('cannot be undone');
  });
});
