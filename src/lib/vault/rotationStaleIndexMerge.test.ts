import { expect, it } from "vitest";
import { getActiveBook, renameBook, setBookSharing } from "../store";
import { createIndexVaultAdapter } from "./indexAdapter";
import { createLedgerSyncStore } from "./ledger";
import { updateScopeInfo } from "./indexMetadata";

function readStorage() {
  return Array.from({ length: localStorage.length }, (_, i) => {
    const key = localStorage.key(i)!;
    return [key, localStorage.getItem(key)!] as const;
  });
}

function switchDevice(storage: ReturnType<typeof readStorage>) {
  localStorage.clear();
  for (const [key, value] of storage) localStorage.setItem(key, value);
}

it("does not reconnect a rotated ledger to the old room after a linked device renames its old copy", async () => {
  localStorage.clear();
  const index = createIndexVaultAdapter(async () => {});
  const id = getActiveBook().id;
  setBookSharing(id, true);
  const original = getActiveBook();
  updateScopeInfo(original.roomId, info => { info.checkpoint = { hint: { mode: "auto", room: "" }, checkpointSeq: 1 }; });
  const linkedDevice = readStorage();

  expect(setBookSharing(id, false)).toBe(true);
  const rotated = getActiveBook();
  const ownerDevice = readStorage();
  expect(rotated.roomId).not.toBe(original.roomId);
  const ownerIndex = await index.snapshot();
  const rotation = ownerIndex.records.find(record => record.id === id)!;

  switchDevice(linkedDevice);
  renameBook(id, "New title on the old copy");
  const peer = createLedgerSyncStore(id, original.roomId);
  const metadata = (await peer.snapshot()).state.records.find(record => record.kind === "book")!;
  expect(metadata.updatedAt).toBeGreaterThanOrEqual(rotation.updatedAt);
  // Advance the old copy's revision through an ordinary second edit if both
  // devices made their changes in the same millisecond.
  renameBook(id, "Another title on the old copy");
  const staleRoomIndex = await index.snapshot();
  expect(staleRoomIndex.records.find(record => record.id === id)!.updatedAt).toBeGreaterThan(rotation.updatedAt);

  switchDevice(ownerDevice);
  await index.apply(staleRoomIndex);
  expect(getActiveBook().roomId).toBe(rotated.roomId);
});
