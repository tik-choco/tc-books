import { expect, it, vi } from "vitest";
import { putLegacyReceipt } from "../../testing/legacyReceipts";
import { legacyReceipt, receiptInput, renderDummyReceipt } from "../../testing/receiptFixtures";
import { receiptStates } from "../receiptLog";
import { issueReceipt } from "../receipts";
import { getActiveBook, joinBookByRoomId, loadLegacyReceipts, loadReceiptEvents } from "../store";
import { createLedgerSyncStore } from "./ledger";

vi.mock("../mistClient", () => ({ storageAdd: async () => "dummy-original" }));
vi.mock("../receiptSigning", () => ({ receiptSigner: async () => null }));

it("keeps both legacy receipts with a duplicate number and resolves the warning by reissuing the later one", async () => {
  localStorage.clear();
  const first = getActiveBook();
  const original = legacyReceipt({ id: "original" });
  putLegacyReceipt(original);
  const offline = await createLedgerSyncStore(first.id, first.roomId).snapshot();

  localStorage.clear();
  const second = joinBookByRoomId(first.roomId, "Dummy shared ledger")!;
  const later = legacyReceipt({ id: "later", payerName: "Second dummy payer", createdAt: "2026-07-17T00:00:00Z" });
  putLegacyReceipt(later);
  await createLedgerSyncStore(second.id, first.roomId).apply(offline);

  const before = loadReceiptEvents(second.id);
  expect(receiptStates(before).map(({ receipt, numberConflict }) => [receipt.id, receipt.no, numberConflict])).toEqual([
    ["later", "0007", "later"], ["original", "0007", "original"],
  ]);
  const replacement = await issueReceipt(second.id, {
    input: receiptInput({ payerName: later.payerName }), replaces: { id: later.id, type: "reissue", reason: "Duplicate number" },
  }, renderDummyReceipt);
  expect(replacement.receipt.no).toMatch(/^[0-9A-Z]{5}-0001$/);
  expect(loadReceiptEvents(second.id)).toEqual(expect.arrayContaining(before));
  expect(receiptStates(loadReceiptEvents(second.id)).filter(state => state.numberConflict)).toEqual([]);
  expect(receiptStates(loadReceiptEvents(second.id)).find(state => state.receipt.id === later.id)).toMatchObject({
    status: "reissued", replacedBy: replacement.receipt.id,
  });
  expect(loadLegacyReceipts(second.id)).toEqual(expect.arrayContaining([original, later]));
});
