import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { BookBackup } from '../src/types.ts';
import { makeBundle, mergeBook, parseBundle } from '../src/lib/bundle.ts';
import { BOOK_OPTION, opt, selectBook } from './command.ts';
import type { Command } from './command.ts';

export const FILE_HELP = `Files
  export <file> [--book <book>]        Write a backup JSON of all books (or one) that the app can import
  import <file>                        Merge a backup JSON from the app or "export"; adds and updates, never deletes`;

function writeAtomically(path: string, text: string): void {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600 });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export const FILE_COMMANDS: Record<string, Command> = {
  export: {
    args: [1, 1],
    options: BOOK_OPTION,
    run({ io, store }, [file], values) {
      const ref = opt(values, 'book');
      const books = ref === undefined ? store.listBooks() : [selectBook(store, ref)];
      const backups: BookBackup[] = books.map((book) => ({ book, entries: store.entries(book.id), customAccounts: store.customAccounts(book.id) }));
      const text = `${JSON.stringify(makeBundle(backups), null, 2)}\n`;
      if (file === '-') {
        io.stdout(text);
        return;
      }
      const path = resolve(io.cwd, file);
      writeAtomically(path, text);
      const entries = backups.reduce((sum, backup) => sum + backup.entries.length, 0);
      return {
        text: `Exported ${backups.length} books (${entries} entries) to ${file}`,
        json: { file: path, books: backups.length, entries },
      };
    },
  },
  import: {
    args: [1, 1],
    async run({ io, store }, [file]) {
      const raw = file === '-' ? await io.stdin() : readFileSync(resolve(io.cwd, file), 'utf8');
      const incoming = parseBundle(raw);
      const totals = { booksCreated: 0, entriesAdded: 0, entriesUpdated: 0, entriesSkipped: 0, accountsChanged: 0 };
      store.transact(() => {
        for (const parsed of incoming) {
          const existing = store.listBooks().find((book) => book.id === parsed.book.id);
          if (!existing) {
            store.putBook(parsed.book);
            totals.booksCreated++;
          }
          const kind = existing?.kind ?? parsed.book.kind;
          const local = { entries: store.entries(parsed.book.id), customAccounts: store.customAccounts(parsed.book.id) };
          const merged = mergeBook(kind, local, parsed);
          const before = new Map(local.entries.map((entry) => [entry.id, JSON.stringify(entry)]));
          for (const entry of merged.entries) {
            if (before.get(entry.id) !== JSON.stringify(entry)) store.putEntry(parsed.book.id, entry);
          }
          const accountsBefore = new Map(local.customAccounts.map((account) => [account.id, JSON.stringify(account)]));
          for (const account of merged.customAccounts) {
            if (accountsBefore.get(account.id) !== JSON.stringify(account)) store.putAccount(parsed.book.id, account);
          }
          totals.entriesAdded += merged.entriesAdded;
          totals.entriesUpdated += merged.entriesUpdated;
          totals.entriesSkipped += merged.entriesSkipped;
          totals.accountsChanged += merged.accountsChanged;
        }
        if (totals.booksCreated > 0 && store.getSetting('default-book') === undefined) {
          const books = store.listBooks();
          if (books.length === 1) store.setSetting('default-book', books[0].id);
        }
      });
      return {
        text: [
          `Books created: ${totals.booksCreated}`,
          `Entries added: ${totals.entriesAdded}`,
          `Entries updated: ${totals.entriesUpdated}`,
          `Entries skipped: ${totals.entriesSkipped}`,
          `Accounts changed: ${totals.accountsChanged}`,
        ].join('\n'),
        json: totals,
      };
    },
  },
};
