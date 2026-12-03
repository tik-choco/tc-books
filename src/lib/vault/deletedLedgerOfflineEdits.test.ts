import { expect, it } from "vitest";
import { createBook, deleteBook, loadBooks, loadEntries, setActiveBook, upsertEntry } from "../store";
import { createIndexVaultAdapter } from "./indexAdapter";
import { readMetadata } from "./metadata";

it("preserves a newer offline ledger edit when restoring another device's book deletion", async () => {
  localStorage.clear();
  const index = createIndexVaultAdapter(async () => {});
  const book = createBook("Club", "circle");
  setActiveBook(book.id);
  const time = new Date().toISOString();
  const entry = { id: "dues", description: "Dues", date: time.slice(0, 10), lines: [], source: "manual" as const, createdAt: time, updatedAt: time };
  upsertEntry(entry);
  const beforeDeletion = Array.from({ length: localStorage.length }, (_, i) => {
    const key = localStorage.key(i)!;
    return [key, localStorage.getItem(key)!] as const;
  });
  deleteBook(book.id);
  const remoteIndex = await index.snapshot();
  const deletion = remoteIndex.tombstones.find(record => record.kind === "book" && record.id === book.id)!;

  localStorage.clear();
  for (const [key, value] of beforeDeletion) localStorage.setItem(key, value);
  upsertEntry({ ...entry, description: "Updated dues", updatedAt: new Date(deletion.deletedAt + 1).toISOString() });
  expect(readMetadata().records.find(record => record.kind === "entry" && record.id === entry.id)!.updatedAt).toBeGreaterThan(deletion.deletedAt);
  await index.apply(remoteIndex);

  expect(loadBooks().some(item => item.id === book.id)).toBe(true);
  setActiveBook(book.id);
  expect(loadEntries()).toMatchObject([{ id: entry.id, description: "Updated dues" }]);
});
