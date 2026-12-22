import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { putLegacyReceipt } from "../testing/legacyReceipts";
import {
  deviceKey, entryKey, eventKey, issueEvent, journalChoice, legacyKey, legacyReceipt, receiptInput,
  renderDummyReceipt, saveStorage,
} from "../testing/receiptFixtures";
import { finishEvent, journalProblems, logPrefix, receiptStates, reversalId, verifyReceiptLog } from "./receiptLog";
import { buildReceiptJournalEntry, issueReceipt, reissueInput, voidReceipt } from "./receipts";
import {
  appendReceiptEvent, createBook, deleteBook, deleteEntry, getActiveBookId, hasIssuedReceipts, importMultiBookBundle,
  loadBooks, loadEntries, loadLegacyReceipts, loadMultiBookBundle, loadReceiptEvents, ownReceiptLog, receiptLogEvidence,
  receiptNoOfEntry, restoreReceiptEntries, subscribeBooks, upsertEntry,
} from "./store";
import { METADATA_KEY } from "./vault/metadata";
import { VAULT_PART_PREFIX } from "./vault/parts";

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
    const failed = stage === "original storage" ? failWrite(key => key.startsWith(VAULT_PART_PREFIX)) : undefined;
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
