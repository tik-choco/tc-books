import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { importMultiBookBundle, loadMultiBookBundle } from '../src/lib/store.ts';
import { BOOK_OPTION, opt, selectBook } from './command.ts';
import type { Command } from './command.ts';

export const FILE_HELP = `Files
  export <file> [--book <book>]        Write a backup JSON of all books (or one), including receipt history
  import <file>                        Merge a backup JSON, including receipt history, as in the app's Settings`;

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
      const bundle = loadMultiBookBundle(); // Includes receipt events for each book that has them.
      if (ref !== undefined) {
        const { id } = selectBook(store, ref);
        bundle.books = bundle.books.filter(({ book }) => book.id === id);
      }
      const text = `${JSON.stringify(bundle, null, 2)}\n`;
      if (file === '-') {
        io.stdout(text);
        return;
      }
      const path = resolve(io.cwd, file);
      writeAtomically(path, text);
      const entries = bundle.books.reduce((sum, backup) => sum + backup.entries.length, 0);
      return {
        text: `Exported ${bundle.books.length} books (${entries} entries) to ${file}`,
        json: { file: path, books: bundle.books.length, entries },
      };
    },
  },
  import: {
    args: [1, 1],
    async run({ io }, [file]) {
      const raw = file === '-' ? await io.stdin() : readFileSync(resolve(io.cwd, file), 'utf8');
      const result = importMultiBookBundle(raw);
      return {
        text: [
          `Books created: ${result.booksCreated}`,
          `Books merged: ${result.booksMerged}`,
          `Entries added: ${result.entriesAdded}`,
          `Entries updated: ${result.entriesUpdated}`,
          `Entries skipped: ${result.entriesSkipped}`,
          `Accounts changed: ${result.accountsChanged}`,
          `Receipt events added: ${result.receiptEventsAdded}`,
        ].join('\n'),
        json: result,
      };
    },
  },
};
