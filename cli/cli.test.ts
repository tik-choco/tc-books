// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { run } from './app.ts';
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
    for (const args of [[], ['help'], ['-h'], ['--help'], ['books', '--help']]) {
      const out: string[] = [];
      const code = await run(args, makeIo(dir, '', out, []));
      expect(code).toBe(0);
      expect(out.join('')).toContain('Usage: tc-books <command> [options]');
    }
  });

  it('rejects unknown commands', async () => {
    const result = await cli(tempDir(), ['frobnicate']);
    expect(result.code).toBe(1);
    expect(result.err).toBe('tc-books: Unknown command: frobnicate. See tc-books --help\n');
    expect((await cli(tempDir(), ['book', 'books'])).err).toContain('Unknown command: book books');
    expect((await cli(tempDir(), ['books', 'extra'])).err).toContain('Wrong number of arguments for books');
  });

  it('manages books and the default', async () => {
    const dir = tempDir();
    expect((await cli(dir, ['books'])).out).toContain('No books yet');
    expect((await cli(dir, ['entries'])).err).toContain('There is no book yet');
    const first = (await json(dir, ['book', 'add', 'Home'])).book;
    const second = (await json(dir, ['book', 'add', 'Club', '--kind', 'circle'])).book;
    let listed = await json(dir, ['books']);
    expect(listed.defaultBookId).toBe(first.id);
    expect(listed.books.map((b: { name: string; entries: number }) => [b.name, b.entries])).toEqual([['Home', 0], ['Club', 0]]);
    expect((await cli(dir, ['book', 'use', 'Club'])).code).toBe(0);
    listed = await json(dir, ['books']);
    expect(listed.defaultBookId).toBe(second.id);
    expect((await json(dir, ['accounts'])).accounts.length).toBeGreaterThan(0);
    expect((await cli(dir, ['book', 'add', 'X', '--kind', 'nope'])).code).toBe(1);
    expect((await cli(dir, ['book', 'rename', second.id.slice(0, 8), 'Circle'])).code).toBe(0);
    const failed = await cli(dir, ['book', 'delete', 'Circle']);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain('--force');
    expect((await cli(dir, ['book', 'delete', 'Circle', '--force'])).code).toBe(0);
    listed = await json(dir, ['books']);
    expect(listed.defaultBookId).toBeNull();
    expect(listed.books).toHaveLength(1);
  });

  it('accepts global options before the command', async () => {
    const dir = tempDir();
    await cli(dir, ['book', 'add', 'Home']);
    const out: string[] = [];
    const code = await run(['--json', '--dir', dir, 'books'], makeIo(dir, '', out, []));
    expect(code).toBe(0);
    expect(JSON.parse(out.join('')).books).toHaveLength(1);
    const bad = await cli(dir, ['--dir', '', 'books']);
    expect(bad.code).toBe(1);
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
    expect((await cli(dir, ['expense', '-5', 'food'])).code).toBe(1);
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
  function bundleOf(dir: string, file: string) {
    const bundle = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    delete bundle.exportedAt;
    return bundle;
  }

  it('round-trips through a file into a fresh library', async () => {
    const dir = await seeded();
    await cli(dir, ['account', 'add', '190', 'Prepaid', '--type', 'asset']);
    await cli(dir, ['book', 'add', 'Club', '--kind', 'circle']);
    const exported = await cli(dir, ['export', 'all.json']);
    expect(exported.out).toBe('Exported 2 books (2 entries) to all.json\n');

    const other = tempDir();
    writeFileSync(join(other, 'in.json'), readFileSync(join(dir, 'all.json')));
    const imported = await json(other, ['import', 'in.json']);
    expect(imported).toEqual({ booksCreated: 2, entriesAdded: 2, entriesUpdated: 0, entriesSkipped: 0, accountsChanged: 1 });
    await cli(other, ['export', 'again.json']);
    expect(bundleOf(other, 'again.json')).toEqual(bundleOf(dir, 'all.json'));
    expect((await json(other, ['books'])).books.map((b: { kind: string }) => b.kind)).toEqual(['household', 'circle']);
    // only book becomes default, several books do not
    expect((await json(other, ['books'])).defaultBookId).toBeNull();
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

  it('makes a single imported book the default', async () => {
    const dir = await seeded();
    const bundle = (await cli(dir, ['export', '-'])).out;
    const other = tempDir();
    await cli(other, ['import', '-'], bundle);
    expect((await json(other, ['books'])).defaultBookId).not.toBeNull();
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
    expect(result).toEqual({ booksCreated: 1, entriesAdded: 1, entriesUpdated: 0, entriesSkipped: 2, accountsChanged: 0 });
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
    expect(byId(2).result.tools.map((tool: { name: string }) => tool.name)).toEqual(['add_journal_entry', 'get_report', 'list_accounts', 'list_books']);
    expect(byId(3).result.structuredContent.entry.description).toBe('Lunch');
    expect(byId(4).result.structuredContent.totalExpense).toBe(900);
    expect(byId(5).error.code).toBe(-32602);
    expect(byId(6).result.isError).toBe(true);
    expect(byId(7).result.isError).toBe(true);
    expect(byId(8).result).toEqual({});
    expect(replies.find((reply) => reply.error?.code === -32700).id).toBeNull();
    expect(byId(9).error.code).toBe(-32600);
    expect(replies.some((reply) => reply.id === undefined)).toBe(false);

    expect((await json(dir, ['entries'])).entries).toHaveLength(1);
  });
});
