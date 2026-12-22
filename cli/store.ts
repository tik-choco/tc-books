// The CLI's library: the same data as the web app, stored the way the app
// stores it. The app keeps everything in localStorage, so the library is a
// SQLite table of the same keys and values, and the CLI runs the app's own
// store (src/lib/store.ts) on it. Edits therefore record the same vault
// metadata (revisions, deletions) as edits in the app, and MistVault merges
// them the same way (cli/sync.ts).

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync as Database } from 'node:sqlite';
import { newBookRoom } from '../src/lib/bookRoom.ts';
import * as app from '../src/lib/store.ts';
import type { Account, Book, JournalEntry } from '../src/types.ts';

/** 1: tables of books, entries and accounts (tc-books 0.1). 2: the app's localStorage. */
const VERSION = 2;

// Loaded through process.getBuiltinModule so bundlers and test runners never have to resolve node:sqlite.
const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');

export interface Library {
  /** The app's localStorage, kept in the library. */
  storage: Storage;
  /** Every key and value, for syncing with a browser. */
  snapshot(): Map<string, string>;
  /** Runs `work` as one transaction, so commands that run at the same time keep each other's edits. */
  transact<T>(work: () => T): T;
  /** The same for work that awaits; nothing else may use the library in this process meanwhile. */
  transactAsync<T>(work: () => Promise<T>): Promise<T>;
  close(): void;
}

export interface Store {
  library: Library;
  listBooks(): Book[];
  /** The book used when --book is not given: the app's selected book. */
  activeBookId(): string;
  setActiveBook(id: string): void;
  createBook(name: string, kind: Book['kind']): Book;
  updateBook(book: Book): void;
  deleteBook(id: string): void;
  entries(bookId: string): JournalEntry[];
  putEntry(bookId: string, entry: JournalEntry): void;
  deleteEntry(bookId: string, id: string): void;
  customAccounts(bookId: string): Account[];
  putAccount(bookId: string, account: Account): void;
  transact<T>(work: () => T): T;
  transactAsync<T>(work: () => Promise<T>): Promise<T>;
  close(): void;
}

async function beginAsync<T>(db: Database, work: () => Promise<T>): Promise<T> {
  if (db.isTransaction) return work();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = await work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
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

/** Library version 1 becomes the app's keys, as if an older app had written them; the app upgrades them from there. */
function migrateV1(db: Database): void {
  const rows = (sql: string, ...args: string[]) => db.prepare(sql).all(...args).map((row) => JSON.parse(String(row.json)));
  const books = rows('SELECT json FROM books ORDER BY position, id') as Pick<Book, 'id' | 'name' | 'kind' | 'createdAt'>[];
  const put = db.prepare('INSERT OR REPLACE INTO storage (key, value) VALUES (?, ?)');
  if (books.length) {
    const active = db.prepare("SELECT value FROM settings WHERE key = 'default-book'").get()?.value;
    const registry = books.map((book) => ({ ...book, roomId: newBookRoom(), shared: false }));
    put.run('tc-books:books-v1', JSON.stringify({ v: 1, books: registry, activeBookId: books.some((book) => book.id === active) ? active : books[0].id }));
    for (const { id } of books) {
      put.run(`tc-books:journal-v1:${id}`, JSON.stringify({ v: 1, entries: rows('SELECT json FROM entries WHERE book_id = ?', id) }));
      put.run(`tc-books:accounts-v1:${id}`, JSON.stringify({ v: 1, accounts: rows('SELECT json FROM accounts WHERE book_id = ? ORDER BY id', id) }));
    }
  }
  db.exec('DROP TABLE IF EXISTS entries; DROP TABLE IF EXISTS accounts; DROP TABLE IF EXISTS books; DROP TABLE IF EXISTS settings;');
}

export function openLibrary(dir: string): Library {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, 'books.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    const version = () => Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
    if (version() > VERSION) throw new Error('This library was made by a newer version of tc-books');
    if (version() < VERSION) {
      begin(db, () => {
        // Another command may have been faster.
        const current = version();
        if (current >= VERSION) return;
        db.exec('CREATE TABLE IF NOT EXISTS storage (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
        if (current === 1) migrateV1(db);
        db.exec(`PRAGMA user_version = ${VERSION}`);
      });
    }
  } catch (error) {
    db.close();
    throw error;
  }

  const get = db.prepare('SELECT value FROM storage WHERE key = ?');
  const set = db.prepare('INSERT INTO storage (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const remove = db.prepare('DELETE FROM storage WHERE key = ?');
  const keyAt = db.prepare('SELECT key FROM storage ORDER BY key LIMIT 1 OFFSET ?');
  const count = db.prepare('SELECT COUNT(*) AS n FROM storage');
  const all = db.prepare('SELECT key, value FROM storage');

  const storage: Storage = {
    getItem: (key) => {
      const row = get.get(String(key));
      return row ? String(row.value) : null;
    },
    setItem: (key, value) => void set.run(String(key), String(value)),
    removeItem: (key) => void remove.run(String(key)),
    clear: () => void db.exec('DELETE FROM storage'),
    key: (index) => {
      const row = keyAt.get(index);
      return row ? String(row.key) : null;
    },
    get length() {
      return Number(count.get()?.n ?? 0);
    },
  };

  return {
    storage,
    snapshot: () => new Map(all.all().map((row) => [String(row.key), String(row.value)])),
    transact: (work) => begin(db, work),
    transactAsync: (work) => beginAsync(db, work),
    close: () => db.close(),
  };
}

let windowInstalled = false;

/**
 * Lets the app's modules run here: their localStorage is the library, and
 * `window` is just an event target (the app notifies its views through it).
 */
export function useLibrary(library: Library): void {
  Object.defineProperty(globalThis, 'localStorage', { value: library.storage, configurable: true, writable: true });
  if (!windowInstalled && typeof (globalThis as { window?: unknown }).window === 'undefined') {
    const events = new EventTarget();
    Object.defineProperty(globalThis, 'window', {
      value: Object.assign(globalThis, {
        addEventListener: events.addEventListener.bind(events),
        removeEventListener: events.removeEventListener.bind(events),
        dispatchEvent: events.dispatchEvent.bind(events),
      }),
      configurable: true,
      writable: true,
    });
    windowInstalled = true;
  }
}

export function openStore(dir: string): Store {
  const library = openLibrary(dir);
  useLibrary(library);
  const requireEntrySaved = (bookId: string, entryId: string, save: () => boolean) => {
    // Migrate legacy receipts before the app checks its receipt log for linked entries.
    const no = app.receiptNoOfEntry(entryId, bookId);
    if (save()) return;
    if (no !== null) {
      const receipt = no ? `receipt No. ${no}` : 'a receipt';
      throw new Error(`This entry belongs to ${receipt}. Its date and total cannot change and it cannot be deleted. Void or correct the receipt in the app instead.`);
    }
    throw new Error('The change could not be saved');
  };
  return {
    library,
    listBooks: () => app.loadBooks(),
    activeBookId: () => app.getActiveBookId(),
    setActiveBook: (id) => app.setActiveBook(id),
    createBook(name, kind) {
      const book = app.createBook(name, kind);
      if (!app.loadBooks().some((item) => item.id === book.id)) throw new Error('The book could not be created');
      return book;
    },
    updateBook(book) {
      const current = app.loadBooks().find((item) => item.id === book.id);
      if (!current) throw new Error(`No such book: ${book.id}`);
      if (current.name !== book.name) app.renameBook(book.id, book.name);
      if (current.kind !== book.kind) app.updateBookKind(book.id, book.kind);
    },
    deleteBook(id) {
      if (app.hasIssuedReceipts(id)) throw new Error('A book with issued receipts cannot be deleted');
      if (app.loadBooks().length <= 1) throw new Error('The last book cannot be deleted');
      app.deleteBook(id);
      if (app.loadBooks().some((book) => book.id === id)) throw new Error('This book cannot be deleted now; it is still being moved to its new room');
    },
    entries: (bookId) => app.loadEntries(bookId),
    putEntry: (bookId, entry) => requireEntrySaved(bookId, entry.id, () => app.upsertEntry(entry, bookId)),
    deleteEntry: (bookId, id) => requireEntrySaved(bookId, id, () => app.deleteEntry(id, bookId)),
    customAccounts: (bookId) => app.loadCustomAccounts(bookId),
    putAccount: (bookId, account) => app.upsertCustomAccount(account, bookId),
    transact: (work) => library.transact(work),
    transactAsync: (work) => library.transactAsync(work),
    close: () => library.close(),
  };
}
