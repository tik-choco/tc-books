import type { Book, BookKind } from '../src/types.ts';
import { BOOK_KINDS } from '../src/lib/bundle.ts';
import { flag, isOn, opt, selectBook, string, table } from './command.ts';
import type { Command } from './command.ts';

export const BOOK_HELP = `Books
  books                                List books (* marks the one used without --book)
  book add <name> [--kind <kind>]      Create a book; kind is household (default), circle or business
  book rename <book> <name>            Rename a book
  book kind <book> <kind>              Change the kind of a book (its standard chart of accounts)
  book use <book>                      Choose the book used without --book (the app's selected book)
  book delete <book> [--force]         Delete a book with all its entries. Requires --force.
                                       The last book and books with issued receipts cannot be deleted.`;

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

const describe = (book: Book) => ({ id: book.id, name: book.name, kind: book.kind, createdAt: book.createdAt, shared: !!book.shared, roomId: book.roomId });

export const BOOK_COMMANDS: Record<string, Command> = {
  books: {
    args: [0, 0],
    run({ store }) {
      const activeBookId = store.activeBookId();
      const books = store.listBooks().map((book) => ({ ...describe(book), entries: store.entries(book.id).length }));
      const rows = books.map((book) => [book.id === activeBookId ? '*' : ' ', book.id, book.name, book.kind, book.shared ? 'shared' : '', `${book.entries} entries`]);
      return { text: table(rows, [5]), json: { defaultBookId: activeBookId, books } };
    },
  },
  'book add': {
    args: [1, 1],
    options: { kind: string },
    run({ store }, [name], values) {
      const book = store.createBook(cleanName(name), parseKind(opt(values, 'kind') ?? 'household'));
      return { text: `Added book ${book.id} ${book.name} (${book.kind})`, json: { book: describe(book) } };
    },
  },
  'book rename': {
    args: [2, 2],
    run({ store }, [ref, name]) {
      const book = { ...selectBook(store, ref), name: cleanName(name) };
      store.updateBook(book);
      return { text: `Renamed book ${book.id} to ${book.name}`, json: { book: describe(book) } };
    },
  },
  'book kind': {
    args: [2, 2],
    run({ store }, [ref, kind]) {
      const book = { ...selectBook(store, ref), kind: parseKind(kind) };
      store.updateBook(book);
      return { text: `Book ${book.name} is now ${book.kind}`, json: { book: describe(book) } };
    },
  },
  'book use': {
    args: [1, 1],
    run({ store }, [ref]) {
      const book = selectBook(store, ref);
      store.setActiveBook(book.id);
      return { text: `Using book ${book.id} ${book.name}`, json: { book: describe(book) } };
    },
  },
  'book delete': {
    args: [1, 1],
    options: { force: flag },
    run({ store }, [ref], values) {
      const book = selectBook(store, ref);
      const entries = store.entries(book.id).length;
      if (!isOn(values, 'force')) throw new Error(`This deletes ${entries} entries of ${book.name}. Run again with --force`);
      store.deleteBook(book.id);
      return { text: `Deleted book ${book.name} (${entries} entries)`, json: { deleted: describe(book), entries } };
    },
  },
};
