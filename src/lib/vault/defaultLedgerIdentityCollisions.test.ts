import { expect, it, vi } from "vitest";
import { getActiveBook, loadBooks, loadEntries, setActiveBook, upsertEntry } from "../store";
import { createIndexVaultAdapter } from "./indexAdapter";
import { createScopeVaultAdapter } from "./ledger";

it("keeps the room of a populated default ledger when an older empty installation restores the personal index", async () => {
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = Date.parse("2026-11-19T00:00:00Z");
    vi.setSystemTime(start);
    const emptyIndex = createIndexVaultAdapter(async () => {});
    const placeholder = getActiveBook();
    const emptyStorage = Array.from({ length: localStorage.length }, (_, i) => {
      const key = localStorage.key(i)!;
      return [key, localStorage.getItem(key)!] as const;
    });

    vi.setSystemTime(start + 1000);
    localStorage.clear();
    const ledger = getActiveBook();
    const time = new Date().toISOString();
    upsertEntry({ id: "dues", description: "Dues", date: time.slice(0, 10), lines: [], source: "manual", createdAt: time, updatedAt: time });
    expect((await createScopeVaultAdapter(ledger.id, ledger.roomId).snapshot()).records.some(record => record.id === "dues")).toBe(true);
    const ownerIndex = createIndexVaultAdapter(async () => {});
    const checkpoint = await ownerIndex.snapshot();
    expect(checkpoint.records.find(record => record.kind === "book")).toMatchObject({ updatedAt: 0, contentAt: start + 1000 });

    localStorage.clear();
    for (const [key, value] of emptyStorage) localStorage.setItem(key, value);
    expect(getActiveBook().roomId).toBe(placeholder.roomId);
    await emptyIndex.apply(checkpoint);
    expect(loadBooks().map(book => book.roomId)).toContain(ledger.roomId);
  } finally {
    vi.useRealTimers();
  }
});

it("preserves both populated rooms and their same-ID entries through repeated index restores", async () => {
  localStorage.clear();
  const index = createIndexVaultAdapter(async () => {});
  const start = Date.now();
  async function device(label: string, time: number) {
    localStorage.clear();
    const book = getActiveBook();
    const date = new Date(time).toISOString();
    upsertEntry({ id: "same", description: label, date: date.slice(0, 10), lines: [], source: "manual", createdAt: date, updatedAt: date });
    const saved = await index.snapshot();
    expect(saved.records.some(r => r.id === "same" && r.bookId === book.id)).toBe(true);
    return { book, saved };
  }
  const newer = await device("newer", start + 2000);
  const older = await device("older", start);
  const merged = index.merge(older.saved, newer.saved);
  expect(merged).toEqual(index.merge(newer.saved, older.saved));
  for (const snapshot of [merged, older.saved, newer.saved]) {
    await index.apply(index.parse(snapshot));
    const books = loadBooks();
    expect(books).toHaveLength(2);
    expect(books.find(b => b.id === "default")?.roomId).toBe(newer.book.roomId);
    for (const book of books) {
      setActiveBook(book.id);
      expect(loadEntries().map(row => row.description)).toEqual([book.roomId === newer.book.roomId ? "newer" : "older"]);
    }
  }
});
