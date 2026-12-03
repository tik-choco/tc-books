import { expect, it, vi } from "vitest";
import { createBook, deleteBook, draftTimesForBook, loadEntries, setActiveBook, upsertEntry } from "../store";
import { createIndexVaultAdapter } from "./indexAdapter";
import { createLedgerSyncStore, createScopeVaultAdapter } from "./ledger";

it("keeps pre-deletion entries deleted when a newer offline edit revives the ledger during index restore", async () => {
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = Date.parse("2026-11-19T00:00:00Z");
    vi.setSystemTime(start);
    const index = createIndexVaultAdapter(async () => {});
    const book = createBook("Club", "circle");
    setActiveBook(book.id);
    const time = new Date().toISOString();
    function entry(id: string) {
      return { id, description: id, date: time.slice(0, 10), lines: [], source: "manual" as const, createdAt: time, updatedAt: time };
    }
    upsertEntry(entry("old-dues"));
    const ledger = createLedgerSyncStore(book.id, book.roomId);
    const scope = createScopeVaultAdapter(book.id, book.roomId);
    await ledger.apply({ state: { v: 1, tombstones: [], records: [{ kind: "draft", id: "old-image", bookId: "ledger", updatedAt: start,
      value: { id: "old-image", stage: "preview", imageName: "old.png", imageMime: "image/png", imagePart: "f:" + "a".repeat(64),
        imageSize: 1, form: null, createdAt: time, updatedAt: time } }] }, cids: new Map() });
    const stale = await ledger.snapshot();
    const peerStorage = Array.from({ length: localStorage.length }, (_, i) => {
      const key = localStorage.key(i)!;
      return [key, localStorage.getItem(key)!] as const;
    });

    vi.setSystemTime(start + 1000);
    deleteBook(book.id);
    const deletion = await index.snapshot();
    expect(deletion.tombstones).toContainEqual(expect.objectContaining({ kind: "book", id: book.id }));

    localStorage.clear();
    for (const [key, value] of peerStorage) localStorage.setItem(key, value);
    vi.setSystemTime(start + 2000);
    upsertEntry({ ...entry("new-dues"), updatedAt: new Date().toISOString() });
    await index.apply(index.merge(await index.snapshot(), deletion));
    setActiveBook(book.id);
    expect(loadEntries().map(row => row.id)).toEqual(["new-dues"]);
    // Replay a checkpoint and a live batch from before the deletion.
    await scope.apply(stale.state);
    await ledger.apply(stale);
    expect(loadEntries().map(row => row.id)).toEqual(["new-dues"]);
    const revived = await ledger.snapshot();
    const restoredIndex = await index.snapshot();
    expect(restoredIndex.tombstones).toContainEqual(expect.objectContaining({ roomId: book.roomId, deletedAt: start + 1000 }));
    // A peer which never saw the personal index receives the cutoff through its scope.
    localStorage.clear();
    for (const [key, value] of peerStorage) localStorage.setItem(key, value);
    await ledger.apply(revived);
    await scope.apply(stale.state);
    expect(loadEntries().map(row => row.id)).toEqual(["new-dues"]);
    expect(draftTimesForBook(book.id).has("old-image")).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
