import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { putLegacyReceipt } from "../testing/legacyReceipts";
import {
  deviceKey, dummyReceivedFile, entryKey, eventKey, issueEvent, journalChoice, legacyKey, legacyReceipt, receiptInput,
  receivedInput, renderDummyReceipt, returnOf, saveStorage,
} from "../testing/receiptFixtures";
import { finishEvent, journalProblems, logPrefix, receiptStates, receivedStates, reversalId, verifyReceiptLog } from "./receiptLog";
import { buildReceiptJournalEntry, correctReceived, issueReceipt, receiveDocument, reissueInput, returnInput, voidReceipt, voidReceived } from "./receipts";
import {
  appendReceiptEvent, createBook, deleteBook, deleteEntry, getActiveBookId, hasIssuedReceipts, importMultiBookBundle,
  loadBooks, loadEntries, loadLegacyReceipts, loadMultiBookBundle, loadReceiptEvents, ownReceiptLog, receiptLogEvidence,
  receiptNoOfEntry, restoreReceiptEntries, subscribeBooks, upsertEntry,
} from "./store";
import { METADATA_KEY } from "./vault/metadata";
import { beforeWrite } from "../testing/opfs";
import { readPart } from "./vault/parts";

const blobs = await vi.hoisted(async () => (await import("../testing/receiptBlobs")).receiptBlobs());
vi.mock("./mistClient", () => blobs);
vi.mock("./receiptSigning", () => ({ receiptSigner: async () => null }));

let bookId: string;
beforeEach(() => {
  localStorage.clear();
  blobs.clear();
  bookId = getActiveBookId();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const issueWithJournal = () => issueReceipt(bookId, { input: receiptInput(), journal: journalChoice }, renderDummyReceipt);

function failWrite(matches: (key: string) => boolean) {
  const storage = localStorage;
  const failed = vi.fn();
  vi.stubGlobal("localStorage", new Proxy(storage, {
    get(target, property) {
      if (property === "setItem") return (key: string, value: string) => {
        if (matches(key) && !failed.mock.calls.length) {
          failed(key);
          throw new Error("dummy quota failure");
        }
        target.setItem(key, value);
      };
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }));
  return failed;
}

function seedLegacyWithEntry() {
  const entry = buildReceiptJournalEntry(issueEvent().receipt, journalChoice);
  const legacy = legacyReceipt({ journalEntryId: entry.id });
  expect(upsertEntry(entry, bookId)).toBe(true);
  putLegacyReceipt(legacy);
  return { entry, legacy };
}

describe("legacy migration", () => {
  it("stores one import with the same ID on every read and keeps the old storage bytes", () => {
    const legacy = legacyReceipt();
    putLegacyReceipt(legacy);
    const key = legacyKey(bookId);
    const before = localStorage.getItem(key);
    const first = loadReceiptEvents(bookId);
    expect(first).toEqual([expect.objectContaining({ type: "import", seq: 0, legacy })]);
    expect(first[0].id).toMatch(/^[a-f0-9]{64}$/);
    expect(loadReceiptEvents(bookId)).toEqual(first);
    expect(JSON.parse(localStorage.getItem(eventKey(bookId))!).events).toEqual(first);
    expect(localStorage.getItem(key)).toBe(before);
  });

  it("still lists the legacy receipt if persisting the import fails", () => {
    const legacy = legacyReceipt();
    putLegacyReceipt(legacy);
    const before = localStorage.getItem(legacyKey(bookId));
    const failed = failWrite(key => key === eventKey(bookId));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const events = loadReceiptEvents(bookId);
    expect(failed).toHaveBeenCalledOnce();
    expect(receiptStates(events)).toMatchObject([{ receipt: { id: legacy.id, no: "0007" }, status: "active" }]);
    expect(localStorage.getItem(legacyKey(bookId))).toBe(before);
    expect(localStorage.getItem(eventKey(bookId))).toBeNull();
    expect(loadReceiptEvents(bookId)).toEqual(events);
  });

  it("protects a legacy journal entry before the first receipt log read", () => {
    const { entry } = seedLegacyWithEntry();
    expect(localStorage.getItem(eventKey(bookId))).toBeNull();
    expect(deleteEntry(entry.id, bookId)).toBe(false);
    expect(loadEntries(bookId)).toEqual([entry]);
  });

  it.each(["void", "correct", "reissue"] as const)("supports %s after migration", async type => {
    const { legacy, entry } = seedLegacyWithEntry();
    const [imported] = loadReceiptEvents(bookId);
    if (type === "void") {
      const closed = await voidReceipt(bookId, { receiptId: legacy.id, reason: "Dummy refund" });
      expect(closed.reversal?.id).toBe(reversalId(entry.id));
    } else {
      const original = receiptStates([imported])[0];
      const issued = await issueReceipt(bookId, {
        input: reissueInput(original.receipt), journal: journalChoice,
        replaces: { id: legacy.id, type, reason: "Dummy replacement" },
      }, renderDummyReceipt);
      expect(issued.receipt.relation).toEqual({ id: legacy.id, type, reason: "Dummy replacement", no: "0007" });
      expect(issued.entry?.id).toBe(entry.id);
    }
    expect(loadReceiptEvents(bookId)).toHaveLength(2);
    expect(loadReceiptEvents(bookId)).toContainEqual(imported);
    expect(receiptStates(loadReceiptEvents(bookId)).find(state => state.receipt.id === legacy.id)?.status)
      .toBe({ void: "void", correct: "corrected", reissue: "reissued" }[type]);
    expect(loadLegacyReceipts(bookId)).toEqual([legacy]);
  });
});

describe("receipt numbering", () => {
  it("issues unique IDs, preserves the input and never reuses a voided number", async () => {
    const input = receiptInput();
    const first = await issueReceipt(bookId, { input }, renderDummyReceipt);
    await voidReceipt(bookId, { receiptId: first.receipt.id, reason: "Dummy refund" });
    const second = await issueReceipt(bookId, { input }, renderDummyReceipt);
    expect(first.receipt).toEqual({ ...input, id: expect.any(String), no: `${logPrefix(first.log)}-0001` });
    expect(second.receipt).toEqual({ ...input, id: expect.any(String), no: `${logPrefix(first.log)}-0002` });
    expect(second.receipt.id).not.toBe(first.receipt.id);
    expect(new Date(second.at).toISOString()).toBe(second.at);
    expect(receiptStates(loadReceiptEvents(bookId)).map(state => [state.receipt.id, state.status])).toEqual([
      [second.receipt.id, "active"], [first.receipt.id, "void"],
    ]);
  });

  it.each(["prefix collision", "fork", "lost tail"])("switches the local log after a %s", cause => {
    const first = issueEvent();
    expect(appendReceiptEvent(bookId, first)).toBe(true);
    expect(ownReceiptLog(bookId, [first], null)).toBe(first.log);
    const events = cause === "lost tail" ? [] : [
      first, issueEvent([], { payerName: "Dummy conflict" },
        cause === "prefix collision" ? first.log.slice(0, -1) + "2" : first.log),
    ];
    if (events.length) expect(logPrefix(events[1].log)).toBe(logPrefix(first.log));
    localStorage.setItem(eventKey(bookId), JSON.stringify({ v: 1, events }));
    const log = ownReceiptLog(bookId, loadReceiptEvents(bookId), null);
    expect(log).toMatch(/^[a-f0-9]{32}$/);
    expect(log).not.toBe(first.log);
    expect(events.map(event => logPrefix(event.log))).not.toContain(logPrefix(log));
    expect(appendReceiptEvent(bookId, issueEvent(events, {}, log))).toBe(true);
    expect(ownReceiptLog(bookId, loadReceiptEvents(bookId), null)).toBe(log);
  });

  it("keeps one signer per log, so a pause in signing is not reported as tampering", () => {
    const seal = (did: string) => ({ did, at: "2026-12-22T00:00:00.000Z", sig: "dummy" });
    const { id: _id, ...body } = issueEvent();
    const first = finishEvent({ ...body, seal: seal("did:key:dummy-a") });
    expect(appendReceiptEvent(bookId, first)).toBe(true);
    expect(ownReceiptLog(bookId, [first], "did:key:dummy-a")).toBe(first.log);
    expect(ownReceiptLog(bookId, [first], null)).not.toBe(first.log);
    expect(ownReceiptLog(bookId, [first], "did:key:dummy-b")).not.toBe(first.log);
  });

  it("rejects a prepared event whose predecessor has changed", () => {
    const first = issueEvent();
    expect(appendReceiptEvent(bookId, first)).toBe(true);
    const stale = issueEvent([], { payerName: "Dummy stale" });
    expect(appendReceiptEvent(bookId, stale)).toBe(false);
    expect(loadReceiptEvents(bookId)).toEqual([first]);
  });

  it("re-renders with the next number when the log advances during preparation", async () => {
    const render = vi.fn(renderDummyReceipt).mockImplementationOnce(async (receipt, url) => {
      const events = loadReceiptEvents(bookId);
      const log = ownReceiptLog(bookId, events, null);
      expect(appendReceiptEvent(bookId, issueEvent(events, { payerName: "Other dummy payer" }, log))).toBe(true);
      return renderDummyReceipt(receipt, url);
    });
    const first = await issueReceipt(bookId, { input: receiptInput() }, renderDummyReceipt);
    const result = await issueReceipt(bookId, { input: receiptInput() }, render);
    const prefix = logPrefix(first.log);
    expect(render.mock.calls.map(([receipt]) => receipt.no)).toEqual([`${prefix}-0002`, `${prefix}-0003`]);
    expect(result.receipt.no).toBe(`${prefix}-0003`);
    expect(loadReceiptEvents(bookId)).toHaveLength(3);
  });
});

describe("receipt journal", () => {
  it("publishes the event and its journal entry in the same update", async () => {
    const updates = vi.fn(() => ({ events: loadReceiptEvents(bookId), entries: loadEntries(bookId) }));
    const stop = subscribeBooks(updates);
    try {
      const event = await issueWithJournal();
      // The image cache also notifies the view before either record exists.
      expect(updates.mock.results.map(result => result.value)).toEqual([
        { events: [], entries: [] }, { events: [event], entries: [event.entry] },
      ]);
      expect(receiptNoOfEntry(event.entry!.id, bookId)).toBe(event.receipt.no);
    } finally {
      stop();
    }
  });

  it.each([
    ["journal", (): string => entryKey(bookId)], ["revision", (): string => METADATA_KEY],
    ["event", (): string => eventKey(bookId)], ["device head", (): string => deviceKey(bookId)],
  ] as const)("rolls back both records if the %s write fails", async (_stage, key) => {
    const previous = await issueWithJournal();
    const before = new Map(saveStorage());
    const failure = failWrite(name => name === key());
    await expect(issueWithJournal()).rejects.toThrow("dummy quota failure");
    expect(failure).toHaveBeenCalledExactlyOnceWith(key());
    expect(loadReceiptEvents(bookId)).toEqual([previous]);
    expect(loadEntries(bookId)).toEqual([previous.entry]);
    for (const name of [entryKey(bookId), METADATA_KEY, eventKey(bookId), deviceKey(bookId)]) {
      expect(localStorage.getItem(name), name).toBe(before.get(name));
    }
  });

  it("adds a reversing entry when voiding a receipt", async () => {
    const event = await issueWithJournal();
    const closed = await voidReceipt(bookId, { receiptId: event.receipt.id, reason: " Dummy refund ", date: "2026-07-20" });
    expect(closed).toMatchObject({ reason: "Dummy refund", reversal: {
      id: reversalId(event.entry!.id), date: "2026-07-20", lines: [
        { accountId: "cash", debit: 0, credit: 5000 }, { accountId: "salary", debit: 5000, credit: 0 },
      ],
    } });
    expect(loadEntries(bookId)).toEqual([closed.reversal, event.entry]);
  });

  it.each(["same amount", "different amount", "different accounts"] as const)("corrects a receipt with %s", async change => {
    const original = await issueWithJournal();
    const amount = change === "different amount" ? 6000 : 5000;
    const journal = change === "different accounts" ? { ...journalChoice, methodAccountId: "bank" } : journalChoice;
    const corrected = await issueReceipt(bookId, {
      input: receiptInput({ note: "Dummy correction", amount }), journal,
      replaces: { id: original.receipt.id, type: "correct", reason: "Dummy mistake" },
    }, renderDummyReceipt);
    expect(corrected.receipt.note).toBe("Dummy correction");
    expect(receiptStates(loadReceiptEvents(bookId)).find(state => state.receipt.id === original.receipt.id)).toMatchObject({
      status: "corrected", replacedBy: corrected.receipt.id, receipt: original.receipt, event: original,
    });
    if (change === "same amount") {
      expect(corrected.entry).toEqual(original.entry);
      expect(corrected.reversal).toBeUndefined();
      expect(loadEntries(bookId)).toEqual([original.entry]);
    } else {
      expect(corrected.entry?.id).not.toBe(original.entry!.id);
      expect(corrected.entry?.lines).toEqual([
        { accountId: journal.methodAccountId, debit: amount, credit: 0 }, { accountId: "salary", debit: 0, credit: amount },
      ]);
      expect(corrected.reversal).toMatchObject({ id: reversalId(original.entry!.id), date: original.entry!.date, lines: [
        { accountId: "cash", debit: 0, credit: 5000 }, { accountId: "salary", debit: 5000, credit: 0 },
      ] });
      expect(loadEntries(bookId)).toHaveLength(3);
      expect(loadEntries(bookId)).toEqual(expect.arrayContaining([original.entry, corrected.entry, corrected.reversal]));
    }
  });

  it("carries the entry forward unchanged when reissuing", async () => {
    const original = await issueWithJournal();
    const reissued = await issueReceipt(bookId, {
      input: reissueInput(original.receipt), replaces: { id: original.receipt.id, type: "reissue", reason: "Dummy lost copy" },
    }, renderDummyReceipt);
    expect(reissued.receipt.no).not.toBe(original.receipt.no);
    expect(reissued.entry).toEqual(original.entry);
    expect(reissued.reversal).toBeUndefined();
    expect(loadEntries(bookId)).toEqual([original.entry]);
  });

  it.each(["delete", "date", "total"] as const)("rejects a linked entry's %s operation", async operation => {
    const { entry } = await issueWithJournal();
    const changed = operation === "date" ? { ...entry!, date: "2026-07-17" } : {
      ...entry!, lines: [{ accountId: "cash", debit: 100, credit: 0 }, { accountId: "salary", debit: 0, credit: 100 }],
    };
    expect(operation === "delete" ? deleteEntry(entry!.id, bookId) : upsertEntry(changed, bookId)).toBe(false);
    expect(loadEntries(bookId)).toEqual([entry]);
  });

  it("allows changes to a linked entry's accounts and description", async () => {
    const { entry } = await issueWithJournal();
    const edited = { ...entry!, description: "Dummy updated description", lines: entry!.lines.map(line =>
      line.accountId === "cash" ? { ...line, accountId: "bank" } : line) };
    expect(upsertEntry(edited, bookId)).toBe(true);
    expect(loadEntries(bookId)).toEqual([edited]);
    expect(journalProblems(loadReceiptEvents(bookId), loadEntries(bookId))).toEqual([]);
  });

  it.each(["missingEntry", "changedEntry", "missingReversal"] as const)("diagnoses and restores %s from the log", async kind => {
    const issued = await issueWithJournal();
    const closed = kind === "missingReversal" ? await voidReceipt(bookId, { receiptId: issued.receipt.id, reason: "Dummy refund" }) : undefined;
    const snapshot = closed?.reversal ?? issued.entry!;
    const remaining = kind === "missingReversal" ? [issued.entry] : kind === "changedEntry" ? [{ ...snapshot, date: "2026-07-17" }] : [];
    localStorage.setItem(entryKey(bookId), JSON.stringify({ v: 1, entries: remaining }));
    const events = loadReceiptEvents(bookId);
    const problems = journalProblems(events, loadEntries(bookId));
    expect(problems).toEqual([{ kind, entryId: snapshot.id, no: issued.receipt.no, receiptId: issued.receipt.id, restore: snapshot }]);
    restoreReceiptEntries([problems[0].restore!], bookId);
    expect(loadEntries(bookId).find(entry => entry.id === snapshot.id)).toMatchObject({
      date: snapshot.date, lines: snapshot.lines, description: snapshot.description,
    });
    expect(journalProblems(events, loadEntries(bookId))).toEqual([]);
  });

  it.each(["render", "original storage"] as const)("publishes nothing when %s fails", async stage => {
    const failed = stage === "original storage" ? beforeWrite.mockClear().mockRejectedValueOnce(new Error("dummy quota failure")) : undefined;
    const render = stage === "render" ? vi.fn().mockRejectedValue(new Error("dummy render failure")) : renderDummyReceipt;
    await expect(issueReceipt(bookId, { input: receiptInput(), journal: journalChoice }, render))
      .rejects.toThrow(stage === "render" ? "dummy render failure" : "dummy quota failure");
    expect(stage === "render" ? render : failed).toHaveBeenCalledOnce();
    expect(loadReceiptEvents(bookId)).toEqual([]);
    expect(loadEntries(bookId)).toEqual([]);
    expect(localStorage.getItem(deviceKey(bookId))).toBeNull();
  });
});

it("keeps a corrupted record as evidence when appending a new event", async () => {
  const original = await issueWithJournal();
  const damaged = { ...original, receipt: { ...original.receipt, amount: original.receipt.amount + 1 } };
  localStorage.setItem(eventKey(bookId), JSON.stringify({ v: 1, events: [damaged] }));
  expect(loadReceiptEvents(bookId)).toEqual([]);
  expect((await verifyReceiptLog(loadReceiptEvents(bookId), receiptLogEvidence(bookId))).problems).toEqual([
    { kind: "damaged" }, { kind: "missing", id: original.id, log: original.log, seq: 1 },
  ]);
  const second = await issueWithJournal();
  expect(loadReceiptEvents(bookId)).toEqual([second]);
  expect(JSON.parse(localStorage.getItem(eventKey(bookId))!).events).toEqual([second, damaged]);
  expect(receiptLogEvidence(bookId).damaged).toBe(1);
});

it("restores a JSON bundle without duplicating receipts or entries on re-import", async () => {
  const book = createBook("Dummy backup ledger", "circle");
  const issue = await issueReceipt(book.id, { input: receiptInput(), journal: journalChoice }, renderDummyReceipt);
  const voided = await voidReceipt(book.id, { receiptId: issue.receipt.id, reason: "Dummy refund" });
  const backup = JSON.stringify(loadMultiBookBundle());
  localStorage.clear();
  expect(importMultiBookBundle(JSON.parse(backup))).toMatchObject({ receiptEventsAdded: 2, entriesAdded: 2 });
  const restored = loadBooks().find(item => item.name === book.name)!;
  expect(importMultiBookBundle(JSON.parse(backup))).toMatchObject({ booksCreated: 0, receiptEventsAdded: 0, entriesAdded: 0, entriesUpdated: 0 });
  expect(loadReceiptEvents(restored.id)).toEqual([issue, voided]);
  expect(loadEntries(restored.id)).toHaveLength(2);
  expect(journalProblems(loadReceiptEvents(restored.id), loadEntries(restored.id))).toEqual([]);
});

it("refuses to delete a book even after its receipt is voided", async () => {
  const book = createBook("Dummy protected ledger", "circle");
  const event = await issueReceipt(book.id, { input: receiptInput() }, renderDummyReceipt);
  const closed = await voidReceipt(book.id, { receiptId: event.receipt.id, reason: "Dummy refund" });
  expect(hasIssuedReceipts(book.id)).toBe(true);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  deleteBook(book.id);
  expect(warning).toHaveBeenCalledWith(expect.stringContaining("issued receipts"));
  expect(loadBooks()).toContainEqual(book);
  expect(loadReceiptEvents(book.id)).toEqual([event, closed]);
});

describe("refunds", () => {
  function refund(original: Awaited<ReturnType<typeof issueReceipt>>, amount: number, taxLines?: typeof original.receipt.taxLines) {
    return issueReceipt(bookId, {
      input: receiptInput({ amount, taxLines, returnOf: returnOf(original.receipt) }), journal: journalChoice,
    }, renderDummyReceipt);
  }

  it("publishes the refund and its opposite journal lines together", async () => {
    const original = await issueWithJournal();
    const updates: { events: number; entries: number }[] = [];
    const stop = subscribeBooks(() => updates.push({
      events: loadReceiptEvents(bookId).length, entries: loadEntries(bookId).length,
    }));
    try {
      const returned = await refund(original, 1100);
      expect(returned.entry?.lines).toEqual([
        { accountId: "cash", debit: 0, credit: 1100 },
        { accountId: "salary", debit: 1100, credit: 0 },
      ]);
      expect(updates).toEqual([{ events: 1, entries: 1 }, { events: 2, entries: 2 }]);
      expect(loadEntries(bookId)).toEqual(expect.arrayContaining([original.entry, returned.entry]));
    } finally {
      stop();
    }
  });

  it("limits the total of two successive refunds to the sale amount", async () => {
    const original = await issueWithJournal();
    await refund(original, 3000);
    await expect(refund(original, 2001)).rejects.toMatchObject({ code: "tooMuch" });
    await refund(original, 2000);
    expect(loadReceiptEvents(bookId)).toHaveLength(3);
  });

  async function issueMixedRates() {
    return issueReceipt(bookId, {
      input: receiptInput({ amount: 2180, taxLines: [
        { rate: 10, amount: 1100, tax: 100 }, { rate: 8, amount: 1080, tax: 80 },
      ] }),
    }, renderDummyReceipt);
  }

  it("limits the cumulative amount refunded at a single rate even when the total fits", async () => {
    const original = await issueMixedRates();
    await refund(original, 550, [{ rate: 10, amount: 550, tax: 50 }]);
    await expect(refund(original, 561, [{ rate: 10, amount: 561, tax: 51 }])).rejects.toMatchObject({ code: "tooMuch" });
    await refund(original, 550, [{ rate: 10, amount: 550, tax: 50 }]);
  });

  it("rejects a refund at a rate absent from the original breakdown", async () => {
    const original = await issueMixedRates();
    await expect(refund(original, 100, [{ rate: 0, amount: 100, tax: 0 }])).rejects.toMatchObject({ code: "tooMuch" });
  });

  it.each(["void", "correct"] as const)("blocks %s of the sale until its refund is voided", async action => {
    const original = await issueWithJournal();
    const returned = await refund(original, 1100);
    const close = () => action === "void"
      ? voidReceipt(bookId, { receiptId: original.receipt.id, reason: "Dummy void" })
      : issueReceipt(bookId, {
        input: receiptInput(), replaces: { id: original.receipt.id, type: action, reason: "Dummy correction" },
      }, renderDummyReceipt);
    await expect(close()).rejects.toMatchObject({ code: "returned" });
    await voidReceipt(bookId, { receiptId: returned.receipt.id, reason: "Dummy mistaken refund" });
    await close();
    expect(receiptStates(loadReceiptEvents(bookId)).find(state => state.receipt.id === original.receipt.id)?.status)
      .toBe(action === "void" ? "void" : "corrected");
  });

  it("carries previous refunds to a reissued receipt and calculates its remaining balance", async () => {
    const original = await issueMixedRates();
    const returned = await refund(original, 550, [{ rate: 10, amount: 550, tax: 50 }]);
    const reissued = await issueReceipt(bookId, {
      input: reissueInput(original.receipt), replaces: { id: original.receipt.id, type: "reissue", reason: "Dummy reissue" },
    }, renderDummyReceipt);
    const states = receiptStates(loadReceiptEvents(bookId));
    const replacement = states.find(state => state.receipt.id === reissued.receipt.id)!;
    expect(replacement.returns).toEqual([returned.receipt]);
    expect(returnInput(replacement)).toMatchObject({
      amount: 1630, returnOf: returnOf(reissued.receipt), taxLines: [
        { rate: 10, amount: 550, tax: 50 }, { rate: 8, amount: 1080, tax: 80 },
      ],
    });
    expect(states.find(state => state.receipt.id === original.receipt.id)?.returns).toBeUndefined();
  });

  it("posts the opposite of a refund entry when voiding the refund", async () => {
    const original = await issueWithJournal();
    const returned = await refund(original, 1100);
    const voided = await voidReceipt(bookId, { receiptId: returned.receipt.id, reason: "Dummy mistaken refund", date: "2026-07-20" });
    expect(voided.reversal).toMatchObject({ id: reversalId(returned.entry!.id), date: "2026-07-20", lines: [
      { accountId: "cash", debit: 1100, credit: 0 },
      { accountId: "salary", debit: 0, credit: 1100 },
    ] });
    expect(loadEntries(bookId)).toContainEqual(voided.reversal);
  });

  it("rejects a correction of a refund document", async () => {
    const original = await issueWithJournal();
    const returned = await refund(original, 1100);
    await expect(issueReceipt(bookId, {
      input: reissueInput(returned.receipt), replaces: { id: returned.receipt.id, type: "correct", reason: "Dummy correction" },
    }, renderDummyReceipt)).rejects.toMatchObject({ code: "closed" });
  });

  it("reissues a refund document without adding a journal entry", async () => {
    const original = await issueWithJournal();
    const returned = await refund(original, 1100);
    const before = loadEntries(bookId);
    const reissued = await issueReceipt(bookId, {
      input: reissueInput(returned.receipt), replaces: { id: returned.receipt.id, type: "reissue", reason: "Dummy reissue" },
    }, renderDummyReceipt);
    expect(reissued.receipt).toMatchObject({ returnOf: returnOf(original.receipt), relation: { type: "reissue", id: returned.receipt.id } });
    expect(reissued.entry).toEqual(returned.entry);
    expect(loadEntries(bookId)).toEqual(before);
  });
});

describe("received documents", () => {
  const receive = () => receiveDocument(bookId, receivedInput(), dummyReceivedFile);

  it("preserves the received file name, MIME type and exact bytes", async () => {
    const event = await receive();
    expect(loadReceiptEvents(bookId)).toEqual([event]);
    expect(event.original).toMatchObject({
      name: dummyReceivedFile.name, imageMime: dummyReceivedFile.mime, imageSize: dummyReceivedFile.bytes.length,
    });
    expect(await readPart(event.original.imagePart)).toEqual(dummyReceivedFile.bytes);
  });

  it("does not append a receive event if the original cannot be stored", async () => {
    const failed = beforeWrite.mockClear().mockRejectedValueOnce(new Error("dummy quota failure"));
    await expect(receive()).rejects.toThrow("dummy quota failure");
    expect(failed).toHaveBeenCalledOnce();
    expect(loadReceiptEvents(bookId)).toEqual([]);
  });

  it("keeps the original record and its file after a correction", async () => {
    const first = await receive();
    const corrected = await correctReceived(bookId, first.document.id, receivedInput({ amount: 2200 }), " Dummy updated amount ");
    const events = loadReceiptEvents(bookId);
    expect(events).toEqual([first, corrected]);
    expect(receivedStates(events)).toEqual(expect.arrayContaining([
      expect.objectContaining({ document: first.document, status: "corrected", replacedBy: corrected.document.id }),
      expect.objectContaining({ document: expect.objectContaining({
        amount: 2200, relation: { id: first.document.id, reason: "Dummy updated amount" },
      }), status: "active" }),
    ]));
    expect(corrected.original).toEqual(first.original);
    expect(await readPart(first.original.imagePart)).toEqual(dummyReceivedFile.bytes);
  });

  it("keeps the document and file after voiding its record", async () => {
    const first = await receive();
    const closed = await voidReceived(bookId, first.document.id, "Dummy recorded by mistake");
    expect(receivedStates(loadReceiptEvents(bookId))).toMatchObject([{
      event: first, status: "void", history: [first, closed],
    }]);
    expect(await readPart(first.original.imagePart)).toEqual(dummyReceivedFile.bytes);
  });

  it.each(["correct", "void"] as const)("answers closed on a second %s operation", async action => {
    const first = await receive();
    const close = () => action === "correct"
      ? correctReceived(bookId, first.document.id, receivedInput({ amount: 2200 }), "Dummy corrected")
      : voidReceived(bookId, first.document.id, "Dummy voided");
    const closed = await close();
    await expect(close()).rejects.toMatchObject({ code: "closed" });
    expect(loadReceiptEvents(bookId)).toEqual([first, closed]);
  });

  it("leaves issued states and journal diagnostics unchanged on receipt of a linked file", async () => {
    await issueWithJournal();
    const before = loadReceiptEvents(bookId);
    await receiveDocument(bookId, receivedInput({ entryId: "dummy-missing-journal-entry" }), dummyReceivedFile);
    const events = loadReceiptEvents(bookId);
    expect(receiptStates(events)).toEqual(receiptStates(before));
    expect(journalProblems(events, loadEntries(bookId))).toEqual([]);
  });

  it("does not use an issue number when appending a receive event", async () => {
    const first = await receive();
    const issued = await issueWithJournal();
    expect(issued).toMatchObject({ seq: 2, prev: first.id, receipt: { no: `${logPrefix(first.log)}-0001` } });
  });

  it("protects a book containing only a received document from deletion", async () => {
    const book = createBook("Dummy evidence ledger", "circle");
    const first = await receiveDocument(book.id, receivedInput(), dummyReceivedFile);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    deleteBook(book.id);
    expect(warn).toHaveBeenCalledOnce();
    expect(loadBooks()).toContainEqual(book);
    expect(loadReceiptEvents(book.id)).toEqual([first]);
  });

  it("includes received documents in verification and reports an edited stored record", async () => {
    const first = await receive();
    expect(await verifyReceiptLog(loadReceiptEvents(bookId), receiptLogEvidence(bookId)))
      .toMatchObject({ events: 1, problems: [] });
    localStorage.setItem(eventKey(bookId), JSON.stringify({
      v: 1, events: [{ ...first, document: { ...first.document, amount: 1 } }],
    }));
    const report = await verifyReceiptLog(loadReceiptEvents(bookId), receiptLogEvidence(bookId));
    expect(report.problems).toContainEqual({ kind: "damaged" });
  });
});
