import { expect, it } from "vitest";
import { getActiveBook, loadReceiptDrafts } from "../store";
import { createLedgerSyncStore, parseLedgerRecords } from "./ledger";
import { partId } from "./parts";

import { seedImage, small } from "../../testing/legacyImages";

it("keeps a newer pre-revision draft when its image is temporarily unavailable during sync", async () => {
  localStorage.clear();
  const book = getActiveBook();
  const older = "2026-01-01T00:00:00.000Z";
  const updated = "2026-01-02T00:00:00.000Z";
  const draft = { id: "draft", stage: "preview", form: null, imageName: "Updated image", createdAt: older, updatedAt: updated };
  localStorage.setItem(`tc-books:receipt-drafts-v1:${book.id}`, JSON.stringify({
    v: 1, drafts: [{ ...draft, imageCid: small.cid, imageMime: "image/png" }],
  }));
  const oldBytes = new Uint8Array([1]);
  const oldPart = await partId(oldBytes);
  const state = parseLedgerRecords([{
    kind: "draft", bookId: "ledger", id: draft.id, updatedAt: Date.parse(older),
    value: { ...draft, imageName: "Old image", updatedAt: older, imagePart: oldPart, imageMime: "image/png", imageSize: oldBytes.length },
  }], []);

  await createLedgerSyncStore(book.id, book.roomId).apply({ state, cids: new Map([[oldPart, "peer-image"]]) });
  seedImage(small);

  expect(await loadReceiptDrafts()).toMatchObject([{ id: draft.id, imageName: "Updated image" }]);
});
