// Shared types and helpers for the CLI commands.

import type { ParseArgsOptionsConfig } from 'node:util';
import type { Account } from '../src/types.ts';
import { mergeAccounts } from '../src/lib/chart.ts';
import type { BookRecord, Store } from './store.ts';

export const VERSION = '0.1.0';

export interface Io {
  stdout(text: string): void;
  stderr(text: string): void;
  stdin(): Promise<string>;
  stdinStream?: NodeJS.ReadableStream;
  env: Record<string, string | undefined>;
  cwd: string;
  today?: () => string;
}

export interface Output {
  text: string;
  json: object;
}

export type Values = Record<string, string | boolean | (string | boolean)[] | undefined>;

export interface Ctx {
  io: Io;
  store: Store;
  today(): string;
}

export interface Command {
  /** [least, most] positional arguments */
  args: [number, number];
  options?: ParseArgsOptionsConfig;
  run(ctx: Ctx, positionals: string[], values: Values): Output | void | Promise<Output | void>;
}

export const string = { type: 'string' } as const;
export const flag = { type: 'boolean' } as const;
export const multiple = { type: 'string', multiple: true } as const;
export const BOOK_OPTION = { book: string } as const;

export function opt(values: Values, key: string): string | undefined {
  const value = values[key];
  return typeof value === 'string' ? value : undefined;
}

export function opts(values: Values, key: string): string[] {
  const value = values[key];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export function isOn(values: Values, key: string): boolean {
  return values[key] === true;
}

/** Drops control characters (such as escape sequences) except newline and tab. */
export function printable(text: string): string {
  return text.replace(/[^\P{Cc}\n\t]/gu, '');
}

/** Finds an item by exact id, else by exact alternative key (name, code), else by unique id prefix of 4+ characters. */
export function find<T extends { id: string }>(items: T[], ref: string, what: string, keys: (item: T) => string[] = () => []): T {
  const exact = items.find((item) => item.id === ref);
  if (exact) return exact;
  const byKey = items.filter((item) => keys(item).includes(ref));
  if (byKey.length === 1) return byKey[0];
  if (byKey.length > 1) throw new Error(`More than one ${what} is called ${ref}`);
  if (ref.length >= 4) {
    const prefixed = items.filter((item) => item.id.startsWith(ref));
    if (prefixed.length === 1) return prefixed[0];
    if (prefixed.length > 1) throw new Error(`More than one ${what} starts with ${ref}`);
  }
  throw new Error(`No such ${what}: ${ref}`);
}

export function findAccountRef(accounts: Account[], ref: string): Account {
  return find(accounts, ref, 'account', (account) => [account.code]);
}

export function selectBook(store: Store, ref: string | undefined): BookRecord {
  const books = store.listBooks();
  if (ref !== undefined) return find(books, ref, 'book', (book) => [book.name]);
  const chosen = books.find((book) => book.id === store.getSetting('default-book'));
  if (chosen) return chosen;
  if (books.length === 1) return books[0];
  if (books.length === 0) throw new Error('There is no book yet. Create one with: tc-books book add <name>');
  throw new Error(`Choose a book with --book: ${books.map((book) => `${book.id} ${book.name}`).join(', ')}`);
}

/** The book chosen by --book (or the default) with its merged chart of accounts. */
export function openBook(ctx: Ctx, values: Values): { book: BookRecord; accounts: Account[] } {
  const book = selectBook(ctx.store, opt(values, 'book'));
  return { book, accounts: mergeAccounts(book.kind, ctx.store.customAccounts(book.id)) };
}

export function yen(amount: number): string {
  const body = `¥${Math.abs(amount).toLocaleString('en-US')}`;
  return amount < 0 ? `-${body}` : body;
}

function wide(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x20000 && code <= 0x3fffd)
  );
}

export function displayWidth(text: string): number {
  let total = 0;
  for (const char of text) total += wide(char.codePointAt(0) ?? 0) ? 2 : 1;
  return total;
}

function pad(text: string, size: number, right: boolean): string {
  const gap = ' '.repeat(Math.max(0, size - displayWidth(text)));
  return right ? gap + text : text + gap;
}

/** Aligns rows into columns separated by two spaces. Columns listed in `right` are right-aligned. */
export function table(rows: string[][], right: number[] = []): string {
  const columns = Math.max(0, ...rows.map((row) => row.length));
  const sizes: number[] = [];
  for (let c = 0; c < columns; c++) sizes.push(Math.max(0, ...rows.map((row) => displayWidth(row[c] ?? ''))));
  return rows
    .map((row) => row.map((cell, c) => pad(cell, sizes[c], right.includes(c))).join('  ').trimEnd())
    .join('\n');
}
