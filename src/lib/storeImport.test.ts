import { beforeEach, describe, expect, it } from "vitest";
import type { JournalEntry } from "../types";
import {
  getActiveBookId,
  importMultiBookBundle,
  loadBooks,
  loadEntries,
  upsertEntry,
} from "./store";

function entry(overrides: Partial<JournalEntry> = {}): JournalEntry {
  return {
    id: "e1",
    date: "2026-07-01",
    description: "ランチ",
    lines: [
      { accountId: "food", debit: 1000, credit: 0 },
      { accountId: "cash", debit: 0, credit: 1000 },
    ],
    source: "manual",
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    ...overrides,
  };
}

function bundle(book: { id: string; name: string; kind?: string; createdAt?: string }, entries: JournalEntry[]) {
  return {
    v: 2,
    books: [{
      book: { kind: "household", createdAt: "2026-01-01T00:00:00.000Z", ...book },
      entries,
      customAccounts: [],
    }],
    exportedAt: "2026-07-02T00:00:00.000Z",
  };
}

beforeEach(() => {
  localStorage.clear();
});

describe("importMultiBookBundle", () => {
  it("merges into the local book with the same id without deleting anything", () => {
    const id = getActiveBookId();
    upsertEntry(entry({ id: "keep" }));
    upsertEntry(entry({ id: "old", description: "local", updatedAt: "2026-07-05T00:00:00.000Z" }));
    upsertEntry(entry({ id: "stale", description: "local", updatedAt: "2026-07-01T00:00:00.000Z" }));
    const result = importMultiBookBundle(bundle({ id, name: "x" }, [
      entry({ id: "new" }),
      entry({ id: "old", description: "older import", updatedAt: "2026-07-03T00:00:00.000Z" }),
      entry({ id: "stale", description: "newer import", updatedAt: "2026-07-09T00:00:00.000Z" }),
    ]));
    expect(result).toMatchObject({ booksCreated: 0, booksMerged: 1, entriesAdded: 1, entriesUpdated: 1, entriesSkipped: 0 });
    const byId = new Map(loadEntries(id).map(e => [e.id, e]));
    expect([...byId.keys()].sort()).toEqual(["keep", "new", "old", "stale"]);
    expect(byId.get("old")?.description).toBe("local");
    expect(byId.get("stale")?.description).toBe("newer import");
    expect(loadBooks()).toHaveLength(1);
  });

  it("creates a book for an unknown id and merges into it on a second import", () => {
    const file = bundle({ id: "foreign-id", name: "Shop", kind: "business" }, [entry({ id: "a" }), entry({ id: "b" })]);
    const first = importMultiBookBundle(file);
    expect(first).toMatchObject({ booksCreated: 1, booksMerged: 0, entriesAdded: 2 });
    const created = loadBooks().find(book => book.name === "Shop");
    expect(created).toBeDefined();
    expect(created?.id).not.toBe("foreign-id");
    expect(created?.kind).toBe("business");
    expect(loadEntries(created!.id)).toHaveLength(2);

    const second = importMultiBookBundle(file);
    expect(second).toMatchObject({ booksCreated: 0, booksMerged: 1, entriesAdded: 0, entriesUpdated: 0 });
    expect(loadBooks()).toHaveLength(2);
    expect(loadEntries(created!.id)).toHaveLength(2);
  });

  it("reads a legacy v1 bundle into the default book", () => {
    const result = importMultiBookBundle({ v: 1, entries: [entry({ id: "legacy" })], customAccounts: [], exportedAt: "2026-07-02T00:00:00.000Z" });
    expect(result.entriesAdded).toBe(1);
    expect(result.booksCreated + result.booksMerged).toBe(1);
    const all = loadBooks().flatMap(book => loadEntries(book.id));
    expect(all.map(e => e.id)).toContain("legacy");
  });

  it("throws for input that is not a backup", () => {
    expect(() => importMultiBookBundle("{not json")).toThrow();
    expect(() => importMultiBookBundle({ hello: "world" })).toThrow();
    expect(loadBooks()).toHaveLength(1);
  });
});
