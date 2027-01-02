import { files } from "../../testing/opfs";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { putLegacyReceipt } from "../../testing/legacyReceipts";
import { legacyReceipt, receiptInput, receivedInput, dummyReceivedFile, renderDummyReceipt, restoreStorage, saveStorage } from "../../testing/receiptFixtures";
import { issueReceipt, receiveDocument } from "../receipts";
import { receiptStates, verifyReceiptLog } from "../receiptLog";
import {
  createBook, deleteBook, joinBookByRoomId, loadBooks, loadReceiptEvents, receiptLogEvidence, setActiveBook,
} from "../store";
import { createVaultAdapter } from "./adapter";
import { createIndexVaultAdapter } from "./indexAdapter";
import { createLedgerSyncStore } from "./ledger";
import { readPart, VAULT_PART_PREFIX } from "./parts";
import { createLedgerVaults } from "./scopeManager";

const blobs = await vi.hoisted(async () => (await import("../../testing/receiptBlobs")).receiptBlobs());
vi.mock("../mistClient", () => blobs);
vi.mock("../receiptSigning", () => ({ receiptSigner: async () => null }));
vi.mock("../ledgerNetwork", () => ({ isWriter: () => true, broadcastVaultCfg() {}, setVaultCfgHandler() {} }));

beforeEach(() => {
  localStorage.clear();
  blobs.clear();
  files().clear();
});
afterEach(() => vi.useRealTimers());

it("merges two independent legacy migrations into one receipt event", async () => {
  const book = createBook("Dummy issuing ledger", "circle");
  setActiveBook(book.id);
  const legacy = legacyReceipt();
  putLegacyReceipt(legacy);
  const ledger = createLedgerSyncStore(book.id, book.roomId);
  const first = loadReceiptEvents(book.id);
  const snapshot = await ledger.snapshot();

  localStorage.clear();
  const peer = joinBookByRoomId(book.roomId, book.name)!;
  putLegacyReceipt(legacy);
  expect(loadReceiptEvents(peer.id)).toEqual(first);
  await createLedgerSyncStore(peer.id, peer.roomId).apply(snapshot);

  expect(peer.id).not.toBe(book.id);
  expect(loadReceiptEvents(peer.id)).toEqual(first);
  expect(first).toHaveLength(1);
  expect(receiptStates(loadReceiptEvents(peer.id)).map(state => state.receipt.id)).toEqual([legacy.id]);
});

it("restores a receipt and its original part from a Vault checkpoint on another device", async () => {
  const provider = new MemoryProvider();
  const book = createBook("Dummy issuing ledger", "circle");
  const issued = await issueReceipt(book.id, { input: receiptInput() }, renderDummyReceipt);
  const part = issued.original.imagePart;
  const writer = createLedgerVaults({ nodeId: "dummy-writer", transportFor: () => provider });
  const stopWriter = writer.start();
  const config = { mode: "custom", room: "dummy-receipt-vault" } as const;
  try {
    const scope = writer.manager.get(book.roomId)!;
    scope.configure(config.mode, config.room);
    await scope.saveNow();
    expect(scope.getView()).toMatchObject({ status: "saved", parts: { stored: 1, omitted: 0 } });
  } finally {
    stopWriter();
  }

  localStorage.clear();
  blobs.clear();
  files().clear();
  expect(await readPart(part)).toBeNull();
  const receiver = createLedgerVaults({ nodeId: "dummy-receiver", transportFor: () => provider });
  const stopReceiver = receiver.start();
  try {
    const joined = receiver.join(book.roomId, book.name, config)!;
    expect(joined.id).not.toBe(book.id);
    const scope = receiver.manager.get(book.roomId)!;
    await scope.restoreNow();
    expect(scope.getView().status).toBe("restored");
    expect(loadReceiptEvents(joined.id)).toEqual([issued]);
    expect(localStorage.getItem(VAULT_PART_PREFIX + part)).toBeNull();
    expect(await readPart(part)).toEqual(new TextEncoder().encode(issued.receipt.no));
    expect((await verifyReceiptLog(loadReceiptEvents(joined.id), receiptLogEvidence(joined.id))).problems).toEqual([]);
  } finally {
    stopReceiver();
  }
});

it("keeps an issued-receipt book when importing a later legacy book deletion", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-19T00:00:00Z"));
  const book = createBook("Dummy protected ledger", "circle");
  const baseline = saveStorage();
  const receipt = await issueReceipt(book.id, { input: receiptInput() }, renderDummyReceipt);
  const issued = saveStorage();

  restoreStorage(baseline);
  vi.setSystemTime(new Date("2026-11-20T00:00:00Z"));
  deleteBook(book.id);
  const deletion = await createVaultAdapter().snapshot();
  expect(deletion.tombstones).toContainEqual({
    kind: "book", bookId: "", id: book.id, deletedAt: expect.any(Number),
  });
  expect(deletion.tombstones.find(record => record.id === book.id)!.deletedAt).toBeGreaterThan(Date.parse(receipt.at));
  expect(loadBooks().map(item => item.id)).not.toContain(book.id);

  restoreStorage(issued);
  const index = createIndexVaultAdapter(async () => {});
  await index.apply(index.parse(deletion));

  expect(loadBooks()).toContainEqual(book);
  expect(loadReceiptEvents(book.id)).toEqual([receipt]);
});

it("restores a received document and its original from a Vault checkpoint", async () => {
  const provider = new MemoryProvider();
  const book = createBook("Dummy evidence ledger", "circle");
  const event = await receiveDocument(book.id, receivedInput(), dummyReceivedFile);
  const config = { mode: "custom", room: "dummy-evidence-vault" } as const;
  const writer = createLedgerVaults({ nodeId: "dummy-evidence-writer", transportFor: () => provider });
  const stopWriter = writer.start();
  try {
    const scope = writer.manager.get(book.roomId)!;
    scope.configure(config.mode, config.room);
    await scope.saveNow();
    expect(scope.getView()).toMatchObject({ status: "saved", parts: { stored: 1, omitted: 0 } });
  } finally {
    stopWriter();
  }

  localStorage.clear();
  blobs.clear();
  files().clear();
  const receiver = createLedgerVaults({ nodeId: "dummy-evidence-reader", transportFor: () => provider });
  const stopReceiver = receiver.start();
  try {
    const joined = receiver.join(book.roomId, book.name, config)!;
    expect(joined.id).not.toBe(book.id);
    expect(await readPart(event.original.imagePart)).toBeNull();
    await receiver.manager.get(book.roomId)!.restoreNow();
    expect(loadReceiptEvents(joined.id)).toEqual([event]);
    expect(await readPart(event.original.imagePart)).toEqual(dummyReceivedFile.bytes);
  } finally {
    stopReceiver();
  }
});
