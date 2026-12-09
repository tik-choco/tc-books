import type { BookKind } from '../src/types.ts';
import { BOOK_KINDS } from '../src/lib/bundle.ts';
import { flag, isOn, opt, selectBook, string, table } from './command.ts';
import type { Command } from './command.ts';

export const BOOK_HELP = `Books
  books                                List books (* marks the default)
  book add <name> [--kind <kind>]      Create a book; kind is household (default), circle or business
  book rename <book> <name>            Rename a book
  book kind <book> <kind>              Change the kind of a book (its standard chart of accounts)
  book use <book>                      Choose the book used when --book is not given
  book delete <book> [--force]         Delete a book with all its entries`;

function parseKind(value: string): BookKind {
  const kind = BOOK_KINDS.find((item) => item === value);
  if (!kind) throw new Error(`Unknown kind: ${value}. Use ${BOOK_KINDS.join(', ')}`);
  return kind;
}

function cleanName(value: string): string {
  const name = value.trim();
  if (!name) throw new Error('The book needs a name');
  return name;
}

export const BOOK_COMMANDS: Record<string, Command> = {
  books: {
    args: [0, 0],
    run({ store }) {
      const list = store.listBooks();
      const stored = store.getSetting('default-book');
      const defaultBookId = list.find((book) => book.id === stored)?.id ?? null;
      const books = list.map((book) => ({ ...book, entries: store.entries(book.id).length }));
      const rows = books.map((book) => [book.id === defaultBookId ? '*' : ' ', book.id, book.name, book.kind, `${book.entries} entries`]);
      return { text: rows.length ? table(rows, [4]) : 'No books yet. Create one with: tc-books book add <name>', json: { defaultBookId, books } };
    },
  },
  'book add': {
    args: [1, 1],
    options: { kind: string },
    run({ store }, [name], values) {
      const kind = parseKind(opt(values, 'kind') ?? 'household');
      const book = { id: crypto.randomUUID(), name: cleanName(name), kind, createdAt: new Date().toISOString() };
      store.transact(() => {
        const first = store.listBooks().length === 0;
        store.putBook(book);
        if (first) store.setSetting('default-book', book.id);
      });
      return { text: `Added book ${book.id} ${book.name} (${book.kind})`, json: { book } };
    },
  },
  'book rename': {
    args: [2, 2],
    run({ store }, [ref, name]) {
      const book = { ...selectBook(store, ref), name: cleanName(name) };
      store.putBook(book);
      return { text: `Renamed book ${book.id} to ${book.name}`, json: { book } };
    },
  },
  'book kind': {
    args: [2, 2],
    run({ store }, [ref, kind]) {
      const book = { ...selectBook(store, ref), kind: parseKind(kind) };
      store.putBook(book);
      return { text: `Book ${book.name} is now ${book.kind}`, json: { book } };
    },
  },
  'book use': {
    args: [1, 1],
    run({ store }, [ref]) {
      const book = selectBook(store, ref);
      store.setSetting('default-book', book.id);
      return { text: `Using book ${book.id} ${book.name}`, json: { book } };
    },
  },
  'book delete': {
    args: [1, 1],
    options: { force: flag },
    run({ store }, [ref], values) {
      const book = selectBook(store, ref);
      const entries = store.entries(book.id).length;
      if (!isOn(values, 'force')) throw new Error(`This deletes ${entries} entries of ${book.name}. Run again with --force`);
      store.transact(() => {
        store.deleteBook(book.id);
        if (store.getSetting('default-book') === book.id) store.deleteSetting('default-book');
      });
      return { text: `Deleted book ${book.name} (${entries} entries)`, json: { deleted: book, entries } };
    },
  },
};
