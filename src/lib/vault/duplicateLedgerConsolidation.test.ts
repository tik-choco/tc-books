import { expect, it } from "vitest";
import { getActiveBook, joinBookByRoomId, loadBooks, loadEntries, setActiveBook, upsertEntry } from "../store";
import { createIndexVaultAdapter } from "./indexAdapter";
import { updateScopeInfo } from "./indexMetadata";

it("keeps one local ledger when two devices using the same personal vault join the same invite", async () => {
  localStorage.clear();
  const adapter = createIndexVaultAdapter(async () => {});
  const roomId = "shared-ledger";
  const firstJoin = joinBookByRoomId(roomId, "First device")!;
  updateScopeInfo(roomId, info => { info.checkpoint = { hint: { mode: "auto", room: "" }, checkpointSeq: 1 }; });
  const checkpoint = await adapter.snapshot();
  expect(checkpoint.records.some(r => r.id === firstJoin.id)).toBe(true);

  localStorage.clear();
  const secondJoin = joinBookByRoomId(roomId, "Second device")!;
  expect(secondJoin.id).not.toBe(firstJoin.id);
  await adapter.apply(checkpoint);

  expect(loadBooks().filter(book => book.roomId === roomId)).toHaveLength(1);
});

it("combines stored collections under the earliest local ledger and remaps the active selection", async () => {
  localStorage.clear();
  const adapter = createIndexVaultAdapter(async () => {});
  const original = getActiveBook();
  updateScopeInfo(original.roomId, info => { info.checkpoint = { hint: { mode: "auto", room: "" }, checkpointSeq: 1 }; });
  const older = { ...original, id: "z", createdAt: "2023-01-01T00:00:00Z" };
  const copy = { ...original, id: "a", createdAt: "2024-01-01T00:00:00Z" };
  localStorage.setItem("tc-books:books-v1", JSON.stringify({ v: 1, books: [copy, older], activeBookId: copy.id }));
  for (const book of [older, copy]) {
    setActiveBook(book.id);
    const time = new Date().toISOString();
    upsertEntry({ id: book.id, description: book.id, date: time.slice(0, 10), lines: [], source: "manual", createdAt: time, updatedAt: time });
  }
  const imageKey = "tc-books:receipt-drafts-v1:";
  const draft = { id: "image", stage: "preview", form: null, createdAt: copy.createdAt, updatedAt: copy.createdAt,
    imageName: "dues.png", imageMime: "image/png", imageSize: 1, imagePart: "f:" + "a".repeat(64), imageCid: "only-known-cid" };
  localStorage.setItem(imageKey + copy.id, JSON.stringify({ v: 1, drafts: [draft] }));
  const index = await adapter.snapshot();
  expect(index.records.filter(r => r.kind === "book").map(r => r.id)).toEqual(["z"]);
  expect(getActiveBook().id).toBe("z");
  expect(loadEntries().map(e => e.id).sort()).toEqual(["a", "z"]);
  expect(localStorage.getItem("tc-books:journal-v1:a")).toBeNull();
  expect(JSON.parse(localStorage.getItem(imageKey + older.id)!)).toMatchObject({ drafts: [draft] });
});
