import { beforeEach, describe, expect, it } from "vitest";
import { putLegacyReceipt } from "../testing/legacyReceipts";
import { issueEvent, journalChoice, legacyKey, legacyReceipt, receiptInput, returnOf } from "../testing/receiptFixtures";
import {
  includedTax, normalizeRegistrationNo, receiptInputErrors, receiptStates, stampDuty, type ReceiptInput,
} from "./receiptLog";
import { buildReceiptJournalEntry, formatPayerName, formatReceiptNo, formatYen } from "./receipts";
import {
  createBook, deleteBook, loadReceiptEvents, loadReceiptIssuerName, receiptNoOfEntry, saveReceiptIssuerName, setActiveBook,
} from "./store";

it("formats full receipt numbers including longer sequence numbers", () => {
  expect(formatReceiptNo("AB123-0001")).toBe("No. AB123-0001");
  expect(formatReceiptNo("AB123-12345")).toBe("No. AB123-12345");
});

it("formats yen with grouping", () => {
  expect([12345, 0, 1000000].map(formatYen)).toEqual(["¥12,345", "¥0", "¥1,000,000"]);
});

it("adds a payer honorific only when needed", () => {
  expect(["テスト", "上様", "テスト御中"].map(formatPayerName)).toEqual(["テスト 様", "上様", "テスト御中"]);
});

it("builds a balanced receipt entry on the transaction date", () => {
  const { receipt } = issueEvent([], { no: "AB123-0005", amount: 3000, issueDate: "2026-07-17", payerName: "上様" });
  const entry = buildReceiptJournalEntry(receipt, journalChoice);
  expect(entry).toMatchObject({
    date: "2026-07-16", source: "receipt", description: "領収書発行 No. AB123-0005 上様",
    lines: [{ accountId: "cash", debit: 3000, credit: 0 }, { accountId: "salary", debit: 0, credit: 3000 }],
  });
});

describe("receipt input", () => {
  const registrationNo = "T0000000000000";
  const invalid: [string, Partial<ReceiptInput>][] = [
    ["payer", { payerName: "" }], ["payer", { payerName: "  " }],
    ["amount", { amount: 0 }], ["amount", { amount: -100 }], ["amount", { amount: 100.5 }],
    ["issueDate", { issueDate: "2026/07/16" }], ["transactionDate", { transactionDate: "2026-02-29" }],
    ["note", { note: "" }], ["issuer", { issuerName: "" }],
    ["registrationNo", { registrationNo: "T123", taxLines: [{ rate: 0, amount: 5000, tax: 0 }] }],
    ["taxMissing", { registrationNo }],
    ["taxLine", { taxLines: [{ rate: 10, amount: 5000, tax: 0 }] }],
    ["taxTotal", { taxLines: [{ rate: 10, amount: 110, tax: 10 }] }],
    ["reducedLabel", { registrationNo, taxLines: [{ rate: 0, amount: 4892, tax: 0 }, { rate: 8, amount: 108, tax: 8 }] }],
  ];
  it("accepts a complete input", () => {
    expect(receiptInputErrors(receiptInput())).toEqual([]);
  });
  it.each(invalid)("reports %s for %j", (code, overrides) => {
    expect(receiptInputErrors(receiptInput(overrides))).toEqual([code]);
  });
  it.each([
    ["2027-03-31", ["taxPeriod"]], ["2027-04-01", []],
    ["2029-03-31", []], ["2029-04-01", ["taxPeriod"]],
  ])("checks the 1%% rate on %s", (transactionDate, errors) => {
    expect(receiptInputErrors(receiptInput({
      transactionDate, amount: 101, taxLines: [{ rate: 1, amount: 101, tax: 1 }],
    }))).toEqual(errors);
  });
  it("normalizes full-width registration characters and rejects a short number", () => {
    expect(normalizeRegistrationNo("　ｔ－０００００００００００００　")).toBe(registrationNo);
    expect(normalizeRegistrationNo("T000")).toBeNull();
  });
});

it.each([[10, 10], [8, 8], [1, 1], [0, 0]])("rounds included tax down at %i%%", (rate, tax) => {
  expect(includedTax(111, rate)).toBe(tax);
});

describe("stamp duty", () => {
  const paper = { method: "cash", delivery: "paper", business: true } as const;
  it.each([[49999, 0], [50000, 200], [1000000, 200], [1000001, 400]])("on a paper cash receipt of ¥%i is ¥%i", (amount, duty) => {
    expect(stampDuty({ ...paper, amount })).toBe(duty);
  });
  it.each([
    ["electronic delivery", { delivery: "electronic" }], ["card payment", { method: "card" }], ["non-business payment", { business: false }],
  ] as const)("is zero for %s", (_name, change) => {
    expect(stampDuty({ ...paper, amount: 50000, ...change })).toBe(0);
  });
  it("uses the tax-exclusive amount when a registration number is shown", () => {
    const receipt = { ...paper, amount: 54998, taxLines: [{ rate: 10, amount: 54998, tax: 4999 }] };
    expect(stampDuty(receipt)).toBe(200);
    expect(stampDuty({ ...receipt, registrationNo: "T0000000000000" })).toBe(0);
  });
});

describe("book receipt data", () => {
  beforeEach(() => localStorage.clear());

  it("isolates receipts and issuer names by book", () => {
    putLegacyReceipt(legacyReceipt({ id: "default-receipt" }));
    saveReceiptIssuerName("Dummy default issuer");
    const other = createBook("Dummy second book", "circle");
    setActiveBook(other.id);
    expect(loadReceiptEvents()).toEqual([]);
    expect(loadReceiptIssuerName()).toBe("");

    putLegacyReceipt(legacyReceipt({ id: "other-receipt" }));
    saveReceiptIssuerName("Dummy second issuer");
    expect(receiptStates(loadReceiptEvents()).map(state => state.receipt.id)).toEqual(["other-receipt"]);
    expect(loadReceiptIssuerName()).toBe("Dummy second issuer");

    setActiveBook("default");
    expect(receiptStates(loadReceiptEvents()).map(state => state.receipt.id)).toEqual(["default-receipt"]);
    expect(loadReceiptIssuerName()).toBe("Dummy default issuer");
  });

  it("clears the issuer when deleting a book without receipts", () => {
    const book = createBook("Dummy other book", "circle");
    setActiveBook(book.id);
    saveReceiptIssuerName("Dummy issuer");
    const key = `tc-books:receipt-issuer-v1:${book.id}`;
    expect(localStorage.getItem(key)).not.toBeNull();
    setActiveBook("default");
    deleteBook(book.id);
    expect(localStorage.getItem(key)).toBeNull();
  });

  it("ignores malformed legacy JSON", () => {
    localStorage.setItem(legacyKey("default"), "{not valid json");
    expect(loadReceiptEvents()).toEqual([]);
  });

  it("skips invalid legacy records and preserves legacy normalization during migration", () => {
    localStorage.setItem(legacyKey("default"), JSON.stringify({ v: 1, receipts: [
      null, "not-an-object", { id: "", issueNo: 1 }, { id: "zero", issueNo: 0 },
      { id: "negative", issueNo: -3 }, { id: "valid", issueNo: 2.9 },
    ] }));
    const states = receiptStates(loadReceiptEvents());
    expect(states.map(({ receipt }) => receipt)).toEqual([
      expect.objectContaining({ id: "valid", no: "0002", amount: 0, payerName: "" }),
    ]);
  });

  it("links only nonempty legacy journal IDs", () => {
    localStorage.setItem(legacyKey("default"), JSON.stringify({ v: 1, receipts: [
      { id: "linked", issueNo: 1, journalEntryId: "entry" },
      { id: "empty", issueNo: 2, journalEntryId: "" },
      { id: "numeric", issueNo: 3, journalEntryId: 42 },
    ] }));
    expect(receiptStates(loadReceiptEvents()).map(state => [state.receipt.id, state.entryId]).sort()).toEqual([
      ["empty", undefined], ["linked", "entry"], ["numeric", undefined],
    ]);
    expect(receiptNoOfEntry("entry")).toBe("0001");
  });

  it("uses an empty issuer for missing or invalid data", () => {
    expect(loadReceiptIssuerName()).toBe("");
    for (const raw of ["{not valid json", JSON.stringify({ v: 1, name: 42 })]) {
      localStorage.setItem("tc-books:receipt-issuer-v1:default", raw);
      expect(loadReceiptIssuerName()).toBe("");
    }
  });

  it("round-trips an issuer name", () => {
    saveReceiptIssuerName("Dummy Issuer");
    expect(loadReceiptIssuerName()).toBe("Dummy Issuer");
  });
});

it("has zero stamp duty for a high-value paper refund document", () => {
  const original = issueEvent([], { amount: 500_000, delivery: "paper", method: "cash", business: true }).receipt;
  expect(stampDuty(original)).toBe(200);
  expect(stampDuty({ ...original, returnOf: returnOf(original) })).toBe(0);
});

it.each([
  ["2027-04-01", "2029-04-01", []],
  ["2027-03-31", "2027-04-01", ["taxPeriod"]],
] as const)("judges the refund's 1%% rate using the sale date %s (refund date %s)", (sold, refunded, errors) => {
  const original = issueEvent([], { transactionDate: sold }).receipt;
  const input = receiptInput({
    amount: 101, taxLines: [{ rate: 1, amount: 101, tax: 1 }],
    transactionDate: refunded, issueDate: refunded, returnOf: returnOf(original),
  });
  expect(receiptInputErrors(input)).toEqual(errors);
});
