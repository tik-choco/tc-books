// Writes receipts the way the app did before the receipt log, as a device
// with an older version still does. For tests of the import and of syncing.
import type { IssuedReceipt } from "../types";
import { getActiveBookId, loadLegacyReceipts } from "../lib/store";
import { recordChanges } from "../lib/vault/metadata";

function write(change: (receipts: IssuedReceipt[]) => IssuedReceipt[]): void {
  const bookId = getActiveBookId();
  const before = loadLegacyReceipts(bookId);
  const after = change(before);
  localStorage.setItem(`tc-books:issued-receipts-v1:${bookId}`, JSON.stringify({ v: 1, receipts: after }));
  recordChanges("receipt", bookId, before.map(value => ({ id: value.id, value })), after.map(value => ({ id: value.id, value })));
  window.dispatchEvent(new CustomEvent("tc-books-data-changed", { detail: { source: "local" } }));
}

export function putLegacyReceipt(receipt: IssuedReceipt): void {
  write(receipts => [...receipts.filter(item => item.id !== receipt.id), receipt]);
}

export function deleteLegacyReceipt(id: string): void {
  write(receipts => receipts.filter(item => item.id !== id));
}
