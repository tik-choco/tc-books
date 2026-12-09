// The CLI's library: a SQLite file holding books, entries and custom accounts.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync as Database } from 'node:sqlite';
import type { Account, BookBackup, JournalEntry } from '../src/types.ts';
import { sortEntries } from '../src/lib/bundle.ts';

export type BookRecord = BookBackup['book'];

const VERSION = 1;

// Loaded through process.getBuiltinModule so bundlers and test runners never have to resolve node:sqlite.
const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');

export interface Store {
  listBooks(): BookRecord[];
  putBook(book: BookRecord): void;
  deleteBook(id: string): void;
  entries(bookId: string): JournalEntry[];
  putEntry(bookId: string, entry: JournalEntry): void;
  deleteEntry(id: string): void;
  customAccounts(bookId: string): Account[];
  putAccount(bookId: string, account: Account): void;
  getSetting(key: string): string | undefined;
  setSetting(key: string, value: string): void;
  deleteSetting(key: string): void;
  transact<T>(work: () => T): T;
  close(): void;
}

function begin<T>(db: Database, work: () => T): T {
  if (db.isTransaction) return work();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function openStore(dir: string): Store {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, 'books.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
    if (version > VERSION) throw new Error('This library was made by a newer version of tc-books');
    if (version < VERSION) {
      begin(db, () => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS books (id TEXT PRIMARY KEY, position INTEGER, json TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, book_id TEXT NOT NULL, json TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS entries_book ON entries (book_id);
          CREATE TABLE IF NOT EXISTS accounts (book_id TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (book_id, id));
          CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          PRAGMA user_version = ${VERSION};
        `);
      });
    }
  } catch (error) {
    db.close();
    throw error;
  }

  const json = (row: Record<string, unknown>) => JSON.parse(String(row.json));

  return {
    listBooks: () => db.prepare('SELECT json FROM books ORDER BY position, id').all().map(json) as BookRecord[],
    putBook(book) {
      const record: BookRecord = { id: book.id, name: book.name, kind: book.kind, createdAt: book.createdAt };
      db.prepare(
        `INSERT INTO books (id, position, json) VALUES (?, (SELECT COALESCE(MAX(position), 0) + 1 FROM books), ?)
         ON CONFLICT(id) DO UPDATE SET json = excluded.json`,
      ).run(record.id, JSON.stringify(record));
    },
    deleteBook(id) {
      begin(db, () => {
        db.prepare('DELETE FROM entries WHERE book_id = ?').run(id);
        db.prepare('DELETE FROM accounts WHERE book_id = ?').run(id);
        db.prepare('DELETE FROM books WHERE id = ?').run(id);
      });
    },
    entries: (bookId) => sortEntries(db.prepare('SELECT json FROM entries WHERE book_id = ?').all(bookId).map(json) as JournalEntry[]),
    putEntry(bookId, entry) {
      db.prepare(
        `INSERT INTO entries (id, book_id, json) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET book_id = excluded.book_id, json = excluded.json`,
      ).run(entry.id, bookId, JSON.stringify(entry));
    },
    deleteEntry(id) {
      db.prepare('DELETE FROM entries WHERE id = ?').run(id);
    },
    customAccounts: (bookId) => db.prepare('SELECT json FROM accounts WHERE book_id = ? ORDER BY id').all(bookId).map(json) as Account[],
    putAccount(bookId, account) {
      db.prepare(
        `INSERT INTO accounts (book_id, id, json) VALUES (?, ?, ?)
         ON CONFLICT(book_id, id) DO UPDATE SET json = excluded.json`,
      ).run(bookId, account.id, JSON.stringify(account));
    },
    getSetting(key) {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
      return row ? String(row.value) : undefined;
    },
    setSetting(key, value) {
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
    },
    deleteSetting(key) {
      db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    },
    transact: (work) => begin(db, work),
    close: () => db.close(),
  };
}
