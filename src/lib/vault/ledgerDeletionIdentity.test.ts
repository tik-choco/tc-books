import { expect, it } from "vitest";
import { createBook, deleteBook, getActiveBook, joinBookByRoomId, loadBooks, setBookSharing } from "../store";
import { createIndexVaultAdapter } from "./indexAdapter";

it("applies an index deletion to an independently joined copy with a different local ID", async () => {
  localStorage.clear();
  const ownerIndex = createIndexVaultAdapter(async () => {});
  const ledger = createBook("Club", "circle");
  setBookSharing(ledger.id, true);
  deleteBook(ledger.id);
  const deletion = await ownerIndex.snapshot();
  expect(deletion.tombstones).toContainEqual(expect.objectContaining({ kind: "book", id: ledger.id }));

  localStorage.clear();
  const peerIndex = createIndexVaultAdapter(async () => {});
  const copy = joinBookByRoomId(ledger.roomId, "Shared ledger")!;
  expect(copy.id).not.toBe(ledger.id);
  await peerIndex.apply(deletion);

  expect(loadBooks().some(book => book.roomId === ledger.roomId)).toBe(false);
});

it("keeps an unrelated ledger that reuses the deleted ledger's local ID", async () => {
  localStorage.clear();
  const index = createIndexVaultAdapter(async () => {});
  const removed = getActiveBook();
  createBook("Second ledger", "business");
  deleteBook(removed.id);
  const deletion = await index.snapshot();
  localStorage.clear();
  const unrelated = getActiveBook();
  expect(unrelated.id).toBe(removed.id);
  await index.apply(deletion);
  await index.apply(await index.snapshot());
  expect(loadBooks().find(book => book.id === unrelated.id)).toEqual(unrelated);
});
