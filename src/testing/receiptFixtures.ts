import type { IssuedReceipt } from "../types";
import { finishEvent, nextEventBase, nextReceiptNo, type ReceiptDocument, type ReceiptEvent, type ReceiptInput } from "../lib/receiptLog";
import type { ReceivedInput, RenderReceipt } from "../lib/receipts";

export const RECEIPT_DATE = "2026-07-16";
export const RECEIPT_AT = RECEIPT_DATE + "T00:00:00.000Z";
export const FIRST_LOG = "1".repeat(32);
export const SECOND_LOG = "2".repeat(32);
export const journalChoice = { methodAccountId: "cash", revenueAccountId: "salary" };
export const DUMMY_REGISTRATION_NO = "T0000000000000";
export const dummyReceivedFile = {
  name: "dummy-invoice.pdf", mime: "application/pdf", bytes: new Uint8Array([37, 80, 68, 70, 0, 255]),
};

export function receivedInput(overrides: Partial<ReceivedInput> = {}): ReceivedInput {
  return {
    partner: "Dummy Vendor", kind: "invoice", source: "electronic", amount: 1100,
    transactionDate: RECEIPT_DATE, note: "Dummy evidence", ...overrides,
  };
}

export function returnOf({ id, no, transactionDate }: ReceiptDocument) {
  return { id, no, transactionDate };
}

export function receiptInput(overrides: Partial<ReceiptInput> = {}): ReceiptInput {
  return {
    payerName: "Dummy Payer", issuerName: "Dummy Issuer", amount: 5000, note: "Dummy goods",
    transactionDate: RECEIPT_DATE, issueDate: RECEIPT_DATE, ...overrides,
  };
}

export function legacyReceipt(overrides: Partial<IssuedReceipt> = {}): IssuedReceipt {
  const { payerName, issuerName, amount, note, issueDate } = receiptInput();
  return { payerName, issuerName, amount, note, issueDate, id: "legacy", issueNo: 7, createdAt: RECEIPT_AT, ...overrides };
}

export function issueBody(events: ReceiptEvent[] = [], overrides: Partial<ReceiptDocument> = {}, log = FIRST_LOG) {
  const base = nextEventBase(events, log, RECEIPT_AT);
  const receipt = { ...receiptInput(), id: `dummy-${log}-${base.seq}`, no: nextReceiptNo(events, log), ...overrides };
  return { ...base, type: "issue" as const, receipt };
}

export function issueEvent(...args: Parameters<typeof issueBody>) {
  return finishEvent(issueBody(...args));
}

export const renderDummyReceipt: RenderReceipt = async receipt => ({
  bytes: new TextEncoder().encode(receipt.no), mime: "image/png",
});

export const eventKey = (bookId: string) => `tc-books:receipt-events-v1:${bookId}`;
export const deviceKey = (bookId: string) => `tc-books:receipt-device-v1:${bookId}`;
export const entryKey = (bookId: string) => `tc-books:journal-v1:${bookId}`;
export const legacyKey = (bookId: string) => `tc-books:issued-receipts-v1:${bookId}`;

export function saveStorage(): [string, string][] {
  return Array.from({ length: localStorage.length }, (_, i) => {
    const key = localStorage.key(i)!;
    return [key, localStorage.getItem(key)!];
  });
}

export function restoreStorage(saved: [string, string][]): void {
  localStorage.clear();
  for (const [key, value] of saved) localStorage.setItem(key, value);
}
