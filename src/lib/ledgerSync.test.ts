import { deleteLegacyReceipt, putLegacyReceipt } from "../testing/legacyReceipts";
import { eventKey, dummyReceivedFile, FIRST_LOG, issueEvent, journalChoice, receiptInput, receivedInput, renderDummyReceipt, returnOf } from "../testing/receiptFixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, IssuedReceipt, JournalEntry, ReceiptDraft } from "../types";

const blocks = vi.hoisted(() => new Map<string, Uint8Array>());
vi.mock("./mistClient", () => ({
  storageAdd: async (bytes: Uint8Array) => {
    const cid = `cid-${[...bytes].join("-")}`;
    blocks.set(cid, bytes.slice());
    return cid;
  },
  storageGet: async (cid: string) => {
    if (!blocks.has(cid)) throw new Error("Missing block");
    return blocks.get(cid)!.slice();
  },
}));

vi.mock("./receiptSigning", () => ({ receiptSigner: async () => null }));

import { journalProblems, logPrefix, receiptStates, reversalId, verifyReceiptLog } from "./receiptLog";
import { issueReceipt, receiveDocument, voidReceipt } from "./receipts";
import { beforeWrite } from "../testing/opfs";
import { readPart } from "./vault/parts";
import { bookInviteUrl, parseHash } from "./hashRoute";
import { LedgerRoomSync, MAX_LEDGER_MESSAGE_BYTES } from "./ledgerSync";
import * as store from "./store";
import { createVaultAdapter } from "./vault/adapter";
import { createLedgerSyncStore, type LedgerSnapshot } from "./vault/ledger";
import { FUTURE_WINDOW } from "./vault/metadata";

const stamp = "2026-01-01T00:00:00.000Z";
const entry = (id: string, description = id): JournalEntry => ({
  id, description, date: "2026-01-01", lines: [{ accountId: "cash", debit: 25, credit: 0 }, { accountId: "food", debit: 0, credit: 25 }],
  source: "manual", createdAt: stamp, updatedAt: stamp,
});
const account = (name = "Lunch"): Account => ({ id: "custom", name, type: "expense", code: "801", isCustom: true });
const receipt = (note = "Lunch"): IssuedReceipt => ({
  id: "receipt", issueNo: 1, payerName: "Member", amount: 25, issueDate: "2026-01-01", note, issuerName: "Club", createdAt: stamp,
});
const draft: ReceiptDraft = {
  id: "draft", stage: "preview", imageName: "receipt.png", imageDataUrl: "data:image/png;base64,YWJj", form: null, createdAt: stamp, updatedAt: stamp,
};

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    key: index => [...values.keys()][index] ?? null,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: key => { values.delete(key); },
    clear: () => { values.clear(); },
  };
}

function inStorage<T>(storage: Storage, operation: () => T): T {
  vi.stubGlobal("localStorage", storage);
  return operation();
}

function twoPeers() {
  let online = false;
  const queued: { from: string; to: string; bytes: Uint8Array }[] = [];
  const sent: typeof queued = [];
  const leftStorage = memoryStorage(), rightStorage = memoryStorage();
  const [book, privateBook] = [
    inStorage(leftStorage, () => {
      const owner = store.getActiveBook();
      store.setBookSharing(owner.id, true);
      store.renameBook(owner.id, "Club ledger");
      store.updateBookKind(owner.id, "circle");
      return store.getActiveBook();
    }),
    inStorage(rightStorage, () => {
      store.upsertEntry(entry("private"));
      return store.getActiveBook();
    }),
  ];
  const joined = inStorage(rightStorage, () => store.joinBookByRoomId(book.roomId, "Shared ledger"))!;
  function peer(id: string, other: string, storage: Storage, bookId: string) {
    const db = createLedgerSyncStore(bookId, book.roomId);
    const sync = new LedgerRoomSync({
      nodeId: id,
      ...db,
      peersChanged: () => {},
      send(to, bytes) {
        if (!online) return;
        const frame = { from: id, to: to ?? other, bytes };
        queued.push(frame);
        sent.push(frame);
      },
    });
    return { id, bookId, sync, db, use: <T>(operation: () => T) => inStorage(storage, operation) };
  }
  const left = peer("node-a", "node-b", leftStorage, book.id);
  const right = peer("node-b", "node-a", rightStorage, joined.id);
  async function pump() {
    for (let n = 0; queued.length; n++) {
      if (n >= 1000) throw new Error("Ledger protocol did not settle");
      const frame = queued.shift()!;
      const target = frame.to === left.id ? left : right;
      await target.use(() => target.sync.receive(frame.from, frame.bytes));
    }
  }
  async function connect() {
    online = true;
    await left.use(() => left.sync.connected(right.id));
    await right.use(() => right.sync.connected(left.id));
    await pump();
  }
  function disconnect() {
    online = false;
    left.sync.disconnected(right.id);
    right.sync.disconnected(left.id);
  }
  async function flush() {
    await left.use(() => left.sync.flush());
    await right.use(() => right.sync.flush());
    await pump();
  }
  return { left, right, book, joined, privateBook, connect, disconnect, flush, pump, sent };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-19T00:00:00.000Z"));
  blocks.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("ledger realtime sync", () => {
  it("joins by ID, pulls the existing ledger, and syncs edits and deletions across different book IDs", async () => {
    const { left, right, book, joined, privateBook, connect, flush, sent } = twoPeers();
    expect(joined.id).not.toBe(book.id);
    await left.use(async () => {
      store.upsertEntry(entry("journal"));
      store.upsertCustomAccount(account());
      putLegacyReceipt(receipt());
      store.saveReceiptIssuerName("Club");
      await store.upsertReceiptDraft(draft);
    });
    await connect();
    await right.use(async () => {
      expect(store.getActiveBook()).toMatchObject({ id: joined.id, roomId: book.roomId, name: "Club ledger", kind: "circle", shared: true });
      expect(store.loadEntries()).toEqual([entry("journal")]);
      expect(store.loadCustomAccounts()).toEqual([account()]);
      expect(store.loadLegacyReceipts()).toEqual([receipt()]);
      expect(store.loadReceiptIssuerName()).toBe("Club");
      expect(await store.loadReceiptDrafts()).toEqual([draft]);
      store.setActiveBook(privateBook.id);
      expect(store.loadEntries()).toEqual([entry("private")]);
      expect(store.joinBookByRoomId(book.roomId, "Unused")).toMatchObject({ id: joined.id });
      expect(store.loadBooks()).toHaveLength(2);
      store.upsertEntry(entry("journal", "Edited on receiver"));
      store.upsertCustomAccount(account("Edited account"));
      putLegacyReceipt(receipt("Edited receipt"));
      store.renameBook(joined.id, "Renamed club");
    });
    await flush();
    left.use(() => {
      expect(store.getActiveBook().name).toBe("Renamed club");
      expect(store.loadEntries()).toEqual([entry("journal", "Edited on receiver")]);
      expect(store.loadCustomAccounts()).toEqual([account("Edited account")]);
      expect(store.loadLegacyReceipts()).toEqual([receipt("Edited receipt")]);
    });
    const dirty = vi.fn();
    const unsubscribe = left.use(() => store.subscribeVaultChanges(dirty));
    await right.use(async () => {
      store.deleteEntry("journal");
      store.deleteCustomAccount("custom");
      deleteLegacyReceipt("receipt");
      await store.deleteReceiptDraft("draft");
    });
    dirty.mockClear();
    await flush();
    expect(dirty).toHaveBeenCalled();
    unsubscribe();
    await left.use(async () => {
      expect(store.loadEntries()).toEqual([]);
      expect(store.loadCustomAccounts()).toEqual([]);
      expect(store.loadLegacyReceipts()).toEqual([]);
      expect(await store.loadReceiptDrafts()).toEqual([]);
    });
    expect(sent.some(frame => new TextDecoder().decode(frame.bytes).includes("imagePart"))).toBe(true);
    expect(sent.every(frame => !new TextDecoder().decode(frame.bytes).includes("data:image"))).toBe(true);
  });

  it("converges concurrent offline changes and gives an equal-time tombstone precedence", async () => {
    const { left, right, connect, disconnect, sent } = twoPeers();
    left.use(() => store.upsertEntry(entry("conflict")));
    await connect();
    disconnect();
    vi.setSystemTime(new Date("2026-11-19T00:01:00.000Z"));
    left.use(() => store.deleteEntry("conflict"));
    right.use(() => store.upsertEntry(entry("conflict", "Same revision")));
    left.use(() => {
      store.upsertEntry(entry("left-only"));
      store.renameBook(left.bookId, "Alpha ledger");
    });
    right.use(() => {
      store.upsertEntry(entry("right-only"));
      store.renameBook(right.bookId, "Zulu ledger");
    });
    await connect();
    const local = await left.use(left.db.snapshot);
    expect(await right.use(right.db.snapshot)).toEqual(local);
    expect(local.state.tombstones.map(record => record.id)).toEqual(["conflict"]);
    expect(left.use(store.getActiveBook).name).toBe("Zulu ledger");
    expect(right.use(store.loadEntries).map(item => item.id).sort()).toEqual(["left-only", "right-only"]);
    disconnect();
    sent.length = 0;
    await connect();
    expect(sent.every(frame => JSON.parse(new TextDecoder().decode(frame.bytes)).channel === "hello")).toBe(true);
  });

  it("assigns distinct prefixes to receipts issued independently while offline", async () => {
    const { left, right, connect } = twoPeers();
    const a = await left.use(() => issueReceipt(left.bookId, { input: receiptInput() }, renderDummyReceipt));
    const b = await right.use(() => issueReceipt(right.bookId, { input: receiptInput() }, renderDummyReceipt));
    expect(logPrefix(a.log)).not.toBe(logPrefix(b.log));
    expect(a.receipt.no).toBe(`${logPrefix(a.log)}-0001`);
    expect(b.receipt.no).toBe(`${logPrefix(b.log)}-0001`);
    await connect();
    for (const peer of [left, right]) {
      const states = peer.use(() => receiptStates(store.loadReceiptEvents(peer.bookId)));
      expect(states.map(state => state.receipt.no).sort()).toEqual([a.receipt.no, b.receipt.no].sort());
      expect(states.every(state => state.numberConflict === undefined)).toBe(true);
    }
  });

  it("reselects the receipt number when a prefix collision arrives during rendering", async () => {
    const { left, right } = twoPeers();
    const otherLog = FIRST_LOG.slice(0, -1) + "2";
    const local = issueEvent();
    const remote = issueEvent([], { payerName: "Other dummy payer" }, otherLog);
    const remoteNext = issueEvent([remote], {}, otherLog);
    expect(logPrefix(remote.log)).toBe(logPrefix(local.log));
    left.use(() => expect(store.appendReceiptEvent(left.bookId, local)).toBe(true));
    const snapshot = await right.use(async () => {
      for (const event of [remote, remoteNext]) expect(store.appendReceiptEvent(right.bookId, event)).toBe(true);
      return right.db.snapshot();
    });
    const render = vi.fn(renderDummyReceipt).mockImplementationOnce(async (receipt, url) => {
      expect(receipt.no).toBe(remoteNext.receipt.no);
      await left.db.apply(snapshot);
      return renderDummyReceipt(receipt, url);
    });

    const issued = await left.use(() => issueReceipt(left.bookId, { input: receiptInput() }, render));

    expect(issued.receipt.no).not.toBe(remoteNext.receipt.no);
    expect(issued.log).not.toBe(local.log);
    expect(issued.receipt.no).toBe(`${logPrefix(issued.log)}-0001`);
    expect(render.mock.calls.map(([receipt]) => receipt.no)).toEqual([remoteNext.receipt.no, issued.receipt.no]);
  });

  it("sends receipt events in separate record messages and delivers the original separately on request", async () => {
    const { left, right, connect, sent } = twoPeers();
    const event = await left.use(async () => {
      store.upsertEntry(entry("ordinary-journal"));
      return issueReceipt(left.bookId, { input: receiptInput() }, renderDummyReceipt);
    });
    await connect();
    const images = sent.map(frame => JSON.parse(new TextDecoder().decode(frame.bytes))).filter(m => m.channel === "images");
    expect(images[0].want).toEqual([event.original.imagePart]);
    expect(images.some(m => m.have?.[0][0] === event.original.imagePart)).toBe(true);
    expect([...blocks.values()].every(bytes => bytes.length === event.original.imageSize + 16)).toBe(true);
    const batches: { items: [{ kind: string }, string?][] }[] = sent.filter(frame => frame.from === left.id)
      .map(frame => JSON.parse(new TextDecoder().decode(frame.bytes)))
      .filter(frame => frame.channel === "records" && Array.isArray(frame.items));
    const receipts = batches.filter(frame => frame.items.some(([record]) => record.kind === "receiptEvent"));
    expect(receipts.length).toBeGreaterThan(0);
    for (const frame of receipts) {
      expect(frame.items).toEqual([[expect.objectContaining({ kind: "receiptEvent", id: event.id })]]);
    }
    expect(batches.some(frame => frame.items.some(([record]) => record.kind === "entry"))).toBe(true);
    await right.use(async () => {
      expect(store.loadReceiptEvents(right.bookId)).toEqual([event]);
      expect(store.loadEntries(right.bookId)).toEqual([entry("ordinary-journal")]);
      expect(await readPart(event.original.imagePart)).toEqual(new TextEncoder().encode(event.receipt.no));
    });
  });

  it("deduplicates the reversing entry when two peers void the same receipt offline", async () => {
    const { left, right, connect, disconnect } = twoPeers();
    const issued = await left.use(() => issueReceipt(left.bookId, { input: receiptInput(), journal: journalChoice }, renderDummyReceipt));
    await connect();
    disconnect();
    const leftVoid = await left.use(() => voidReceipt(left.bookId, { receiptId: issued.receipt.id, reason: "Dummy left refund", date: "2026-11-20" }));
    const rightVoid = await right.use(() => voidReceipt(right.bookId, { receiptId: issued.receipt.id, reason: "Dummy right refund", date: "2026-11-21" }));
    expect(leftVoid.id).not.toBe(rightVoid.id);
    await connect();
    for (const peer of [left, right]) {
      peer.use(() => {
        const [state] = receiptStates(store.loadReceiptEvents(peer.bookId));
        expect(state).toMatchObject({ status: "void", history: expect.arrayContaining([issued, leftVoid, rightVoid]) });
        expect(state.history).toHaveLength(3);
        expect(state.conflict).toBeUndefined();
        expect(store.loadEntries(peer.bookId).map(item => item.id).sort()).toEqual([issued.entry!.id, reversalId(issued.entry!.id)].sort());
      });
    }
  });

  it.each(["void", "correct"] as const)("resolves an offline correction versus %s when the extra receipt is voided", async otherAction => {
    const { left, right, connect, disconnect, flush } = twoPeers();
    const issued = await left.use(() => issueReceipt(left.bookId, { input: receiptInput() }, renderDummyReceipt));
    const target = issued.receipt.id;
    await connect();
    disconnect();
    const corrected = await left.use(() => issueReceipt(left.bookId, {
      input: receiptInput({ amount: 6000 }), replaces: { id: target, type: "correct", reason: "Dummy amount edit" },
    }, renderDummyReceipt));
    const other = await right.use(() => otherAction === "void"
      ? voidReceipt(right.bookId, { receiptId: target, reason: "Dummy refund" })
      : issueReceipt(right.bookId, {
        input: receiptInput({ amount: 7000 }), replaces: { id: target, type: "correct", reason: "Dummy second edit" },
      }, renderDummyReceipt));
    await connect();
    const state = (peer: typeof left, id: string) => peer.use(() =>
      receiptStates(store.loadReceiptEvents(peer.bookId)).find(item => item.receipt.id === id)!);
    expect(state(left, target).conflict).toBe(true);
    expect(state(right, target).conflict).toBe(true);
    await left.use(() => voidReceipt(left.bookId, { receiptId: corrected.receipt.id, reason: "Dummy conflict resolution" }));
    await flush();
    for (const peer of [left, right]) {
      expect(state(peer, target).conflict).toBeUndefined();
      expect(state(peer, corrected.receipt.id).status).toBe("void");
      if (other.type === "issue") {
        expect(state(peer, target).replacedBy).toBe(other.receipt.id);
        expect(state(peer, other.receipt.id).status).toBe("active");
      }
    }
  });

  it("keeps the shared journal entry effective when voiding a competing correction", async () => {
    const { left, right, connect, disconnect, flush } = twoPeers();
    const original = await left.use(() => issueReceipt(left.bookId, { input: receiptInput(), journal: journalChoice }, renderDummyReceipt));
    await connect();
    disconnect();
    const correct = (peer: typeof left, note: string) => peer.use(() => issueReceipt(peer.bookId, {
      input: receiptInput({ note }), journal: journalChoice,
      replaces: { type: "correct", id: original.receipt.id, reason: "Dummy note correction" },
    }, renderDummyReceipt));
    const a = await correct(left, "Dummy replacement A");
    const b = await correct(right, "Dummy replacement B");
    expect(a.entry?.id).toBe(original.entry!.id);
    expect(b.entry?.id).toBe(original.entry!.id);
    await connect();
    await left.use(() => voidReceipt(left.bookId, { receiptId: a.receipt.id, reason: "Dummy duplicate replacement" }));
    await flush();

    for (const peer of [left, right]) {
      peer.use(() => {
        const events = store.loadReceiptEvents(peer.bookId);
        const states = receiptStates(events);
        expect(states.find(state => state.receipt.id === b.receipt.id)?.status).toBe("active");
        expect(states.find(state => state.receipt.id === original.receipt.id)?.conflict).toBeUndefined();
        expect(journalProblems(events, store.loadEntries(peer.bookId))).toEqual([]);
        expect(store.loadEntries(peer.bookId)).toEqual([original.entry]);
      });
    }
  });

  it("repairs a damaged local event from the intact peer record", async () => {
    const { left, right, connect, disconnect } = twoPeers();
    const event = await left.use(() => issueReceipt(left.bookId, { input: receiptInput() }, renderDummyReceipt));
    await connect();
    disconnect();
    right.use(() => {
      localStorage.setItem(eventKey(right.bookId), JSON.stringify({ v: 1, events: [
        { ...event, receipt: { ...event.receipt, amount: 1 } },
      ] }));
      expect(store.receiptLogEvidence(right.bookId).damaged).toBe(1);
      expect(store.loadReceiptEvents(right.bookId)).toEqual([]);
    });
    await connect();
    await right.use(async () => {
      const events = store.loadReceiptEvents(right.bookId);
      expect(events).toEqual([event]);
      expect((await verifyReceiptLog(events, store.receiptLogEvidence(right.bookId))).problems).toEqual([]);
      expect(JSON.parse(localStorage.getItem(eventKey(right.bookId))!).events).toEqual([event]);
    });
  });

  it("keeps frames under the limit and reassembles large valid records", async () => {
    const { left, right, connect, sent } = twoPeers();
    const longMemo = "領収書\n".repeat(10_000);
    left.use(() => {
      store.upsertEntry({ ...entry("long"), memo: longMemo });
      for (let i = 0; i < 60; i++) store.upsertEntry(entry(`regular-${i}`, "記録".repeat(190)));
    });
    await connect();
    expect(right.use(store.loadEntries)).toHaveLength(61);
    expect(right.use(store.loadEntries).find(item => item.id === "long")?.memo).toBe(longMemo);
    expect(sent.some(frame => JSON.parse(new TextDecoder().decode(frame.bytes)).fragment)).toBe(true);
    expect(sent.every(frame => frame.bytes.byteLength <= MAX_LEDGER_MESSAGE_BYTES)).toBe(true);
  });

  it("rejects malformed, cross-ledger, oversized, and far-future messages", async () => {
    const { left, right, connect } = twoPeers();
    await connect();
    const encode = (data: object) => new TextEncoder().encode(JSON.stringify({ v: 1, ...data }));
    const good = { kind: "entry", bookId: "ledger", id: "bad", updatedAt: Date.now(), value: entry("bad") };
    await right.use(async () => {
      await right.sync.receive(left.id, new Uint8Array(MAX_LEDGER_MESSAGE_BYTES + 1));
      await right.sync.receive(left.id, encode({ channel: "records", items: [[{ ...good, bookId: "other" }]] }));
      await right.sync.receive(left.id, encode({ channel: "records", items: [[{ ...good, updatedAt: Date.now() + FUTURE_WINDOW + 1 }]] }));
      await right.sync.receive(left.id, encode({ channel: "records", items: [[{ ...good, value: null }]] }));
      await right.sync.receive(left.id, encode({ channel: "future", items: [[good]] }));
      expect(store.loadEntries()).toEqual([]);
    });
  });

  it("exposes peers and writer election and delivers vault config to a late handler", async () => {
    const { left, right, connect, disconnect, pump, sent } = twoPeers();
    const cfg = { mode: "custom", room: "vault.room", rev: 4, by: left.id };
    left.sync.setVaultCfgHandler({ current: () => cfg, receive: () => false });
    await connect();
    expect(left.sync.livePeers()).toEqual([right.id]);
    expect(right.sync.livePeers()).toEqual([left.id]);
    expect(left.sync.isWriter()).toBe(true);
    expect(right.sync.isWriter()).toBe(false);
    let adopted: unknown = null;
    const receive = vi.fn((value: unknown) => { adopted = value; return true; });
    right.sync.setVaultCfgHandler({ current: () => adopted, receive });
    expect(receive).toHaveBeenCalledWith(cfg, left.id);
    await pump();
    expect(sent.some(frame => frame.from === right.id && new TextDecoder().decode(frame.bytes).includes("vault-cfg"))).toBe(true);
    disconnect();
    expect(right.sync.livePeers()).toEqual([]);
    expect(right.sync.isWriter()).toBe(true);
  });

  it("rotates the room ID and refuses to apply data from the previous room", async () => {
    const { left, right, book, connect } = twoPeers();
    await connect();
    const stale: LedgerSnapshot = await right.use(async () => {
      store.upsertEntry(entry("stale"));
      return right.db.snapshot();
    });
    await left.use(async () => {
      store.upsertEntry(entry("keep"));
      expect(store.setBookSharing(left.bookId, false)).toBe(true);
      const rotated = store.getActiveBook();
      expect(rotated.roomId).not.toBe(book.roomId);
      expect(rotated.shared).toBe(false);
      await left.db.apply(stale);
      expect(store.loadEntries()).toEqual([entry("keep")]);
    });
  });
});

it("persists room IDs for the default and existing books, and accepts old full-vault snapshots", async () => {
  await inStorage(memoryStorage(), async () => {
    localStorage.setItem("tc-books:books-v1", JSON.stringify({
      v: 1, activeBookId: "default", books: [
        { id: "default", name: "Home", kind: "household", createdAt: stamp },
        { id: "second", name: "Club", kind: "circle", createdAt: stamp },
      ],
    }));
    const books = store.loadBooks();
    expect(books.every(book => /^[a-f0-9]{32}$/.test(book.roomId))).toBe(true);
    expect(new Set(books.map(book => book.roomId)).size).toBe(2);
    expect(store.loadBooks()).toEqual(books);
    expect(store.loadMultiBookBundle().books.every(item => !("roomId" in item.book))).toBe(true);
    const invite = bookInviteUrl(books[1].roomId);
    expect(parseHash(new URL(invite).hash)).toEqual({ tab: null, book: books[1].roomId, vaultSetting: { mode: "auto", room: "" } });
    expect(parseHash("#book=Short_ID-2")).toEqual({ tab: null, book: "Short_ID-2" });
    expect(parseHash("#book=not%20valid")).toEqual({ tab: null });
    expect(parseHash("#/receipts")).toEqual({ tab: "receipts" });
    const adapter = createVaultAdapter();
    await adapter.apply(adapter.parse({ v: 1, records: [{
      kind: "book", bookId: "", id: "default", updatedAt: Date.now() + 20,
      value: { id: "default", name: "Legacy restored", kind: "household", createdAt: stamp },
    }], tombstones: [] }));
    expect(store.getActiveBook()).toMatchObject({ roomId: books[0].roomId, name: "Legacy restored" });
  });
});

it("reveals the invite without creating a new ledger metadata revision", async () => {
  await inStorage(memoryStorage(), async () => {
    const book = store.getActiveBook();
    const scope = createLedgerSyncStore(book.id, book.roomId);
    const before = await scope.snapshot();
    expect(store.setBookSharing(book.id, true)).toBe(true);
    expect(store.getActiveBook().shared).toBe(true);
    expect(await scope.snapshot()).toEqual(before);
  });
});

it("delivers a received document and its original via ledger sync", async () => {
  const { left, right, connect } = twoPeers();
  const event = await left.use(() => receiveDocument(left.bookId, receivedInput(), dummyReceivedFile));
  await right.use(async () => {
    expect(await readPart(event.original.imagePart)).toBeNull();
  });
  await connect();
  await right.use(async () => {
    expect(store.loadReceiptEvents(right.bookId)).toEqual([event]);
    expect(await readPart(event.original.imagePart)).toEqual(dummyReceivedFile.bytes);
  });
});

it.each(["another refund", "voiding the sale"] as const)("flags an offline refund that conflicts with %s", async otherAction => {
  const { left, right, connect, disconnect } = twoPeers();
  const original = await left.use(() => issueReceipt(left.bookId, { input: receiptInput() }, renderDummyReceipt));
  await connect();
  disconnect();
  const refund = (bookId: string) => issueReceipt(bookId, {
    input: receiptInput({ amount: 3000, returnOf: returnOf(original.receipt) }),
  }, renderDummyReceipt);
  const returned = await left.use(() => refund(left.bookId));
  const competing = await right.use(() => otherAction === "another refund"
    ? refund(right.bookId)
    : voidReceipt(right.bookId, { receiptId: original.receipt.id, reason: "Dummy offline void" }));
  await connect();
  for (const peer of [left, right]) {
    peer.use(() => {
      const events = store.loadReceiptEvents(peer.bookId);
      expect(events).toEqual(expect.arrayContaining([original, returned, competing]));
      expect(receiptStates(events).find(state => state.receipt.id === original.receipt.id))
        .toMatchObject({ status: otherAction === "another refund" ? "active" : "void", returnConflict: true });
    });
  }
});

it("retries an interrupted original on reconnect even with identical ledger digests", async () => {
  const { left, right, connect, disconnect } = twoPeers();
  const event = await left.use(() => receiveDocument(left.bookId, receivedInput(), dummyReceivedFile));
  expect(blocks.size).toBe(0);
  beforeWrite.mockRejectedValue(new DOMException("dummy", "AbortError"));
  await connect();
  await right.use(async () => {
    expect(store.loadReceiptEvents(right.bookId)).toEqual([event]);
    expect(await readPart(event.original.imagePart)).toBeNull();
  });
  disconnect();
  beforeWrite.mockReset();
  await connect();
  await right.use(async () => {
    expect(await readPart(event.original.imagePart)).toEqual(dummyReceivedFile.bytes);
  });
});

it("accepts a legacy records frame but never sends its CID or serves an unrelated original", async () => {
  const { left, right, connect, sent, flush, privateBook } = twoPeers();
  const other = await right.use(() => receiveDocument(privateBook.id, receivedInput(), dummyReceivedFile));
  await connect();
  await left.use(() => store.upsertReceiptDraft(draft));
  const snapshot = await left.use(() => left.db.snapshot());
  const record = snapshot.state.records.find(item => item.kind === "draft")!;
  const encode = (body: object) => new TextEncoder().encode(JSON.stringify({ v: 1, ...body }));
  await right.use(() => right.sync.receive(left.id, encode({ channel: "records", items: [[record, "dummy-legacy-cid"]] })));
  await right.use(() => right.sync.receive(left.id, encode({ channel: "images", want: [other.original.imagePart] })));
  expect(blocks.size).toBe(0);
  await flush();
  expect(sent.every(frame => !new TextDecoder().decode(frame.bytes).includes("dummy-legacy-cid"))).toBe(true);
  expect(await right.use(() => store.loadReceiptDrafts())).toEqual([draft]);
});
