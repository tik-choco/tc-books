import { expect, it } from "vitest";
import { buildIssuedReceipt, receiptNumberConflicts } from "../receipts";
import { getActiveBook, joinBookByRoomId, loadIssuedReceipts, nextReceiptIssueNo, reissueConflictingReceipt, upsertIssuedReceipt } from "../store";
import { createLedgerSyncStore } from "./ledger";

it("preserves both issued numbers until the later receipt is explicitly reissued", async () => {
  localStorage.clear();
  const owner = getActiveBook();
  const input = { amount: 500, payerName: "First member", issueDate: new Date().toISOString().slice(0, 10), note: "Dues", issuerName: "Club" };
  upsertIssuedReceipt(buildIssuedReceipt(input, nextReceiptIssueNo()));
  const ownerState = await createLedgerSyncStore(owner.id, owner.roomId).snapshot();

  localStorage.clear();
  const guest = joinBookByRoomId(owner.roomId, "Club")!;
  upsertIssuedReceipt(buildIssuedReceipt({ ...input, payerName: "Second member" }, nextReceiptIssueNo()));
  await createLedgerSyncStore(guest.id, guest.roomId).apply(ownerState);

  const receipts = loadIssuedReceipts();
  expect(receipts).toHaveLength(2);
  expect(receipts.map(receipt => receipt.issueNo)).toEqual([1, 1]);
  const conflicts = receiptNumberConflicts(receipts);
  expect([...conflicts.values()].sort()).toEqual(["later", "original"]);
  expect(nextReceiptIssueNo()).toBe(2);
  const original = receipts.find(r => conflicts.get(r.id) === "original")!;
  const later = receipts.find(r => conflicts.get(r.id) === "later")!;
  reissueConflictingReceipt(original.id);
  expect(loadIssuedReceipts()).toEqual(receipts);
  reissueConflictingReceipt(later.id);
  expect(loadIssuedReceipts()).toEqual([{ ...later, issueNo: 2 }, original]);
  expect(nextReceiptIssueNo()).toBe(3);
});
