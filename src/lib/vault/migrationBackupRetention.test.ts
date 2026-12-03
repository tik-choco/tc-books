import { expect, it, vi } from "vitest";
import { createVault, defaultSettings, deriveEscrowKeys, EscrowClient, generateVaultCode, saveSettings } from "@tik-choco/mistvault";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import { createBook, deleteBook, getActiveBook, loadBooks, loadEntries, renameBook, setBookSharing, upsertEntry } from "../store";
import { createVaultAdapter, LEGACY_VAULT_SCHEMA } from "./adapter";
import { createIndexVaultAdapter } from "./indexAdapter";
import { readIndexMetadata, writeIndexMetadata } from "./indexMetadata";
import { createLedgerVaults } from "./scopeManager";
import type { Book } from "../../types";

vi.mock("../ledgerNetwork", () => ({ isWriter: () => true, broadcastVaultCfg() {}, setVaultCfgHandler() {} }));

it("keeps a pre-rotation v1 journal entry recoverable when the personal index is its only backup", async () => {
  const provider = new MemoryProvider();
  provider.beforePut = async message => {
    if (message.head.schema === "tc-books/ledger-vault/1") provider.quota.add(message.head.slot);
  };
  const settings = { ...defaultSettings(), code: generateVaultCode(), mode: "custom", room: "personal" } as const;
  const stops: Array<() => void> = [];
  function closeDevice() {
    while (stops.length) stops.pop()!();
    localStorage.clear();
  }
  function openDevice(nodeId: string) {
    saveSettings(settings, localStorage);
    const ledgers = createLedgerVaults({ nodeId, transportFor: () => provider });
    stops.push(ledgers.start());
    const adapter = createIndexVaultAdapter(ledgers.publishMigratedScopes);
    const index = createVault({ adapter, transport: provider });
    stops.push(index.dispose);
    return { ledgers, index, adapter };
  }
  async function readPersonalHead() {
    const client = new EscrowClient(provider, settings.room);
    try {
      expect(await client.waitForProvider(1000)).toBe(true);
      const head = await client.fetchLatest("tc-books", settings.code);
      return JSON.parse(new TextDecoder().decode(head!.plaintext));
    } finally {
      client.dispose();
    }
  }

  localStorage.clear();
  try {
    saveSettings(settings, localStorage);
    const time = new Date().toISOString();
    upsertEntry({ id: "legacy-dues", date: time.slice(0, 10), description: "Legacy dues", lines: [],
      source: "manual", createdAt: time, updatedAt: time });
    const v1Adapter = createVaultAdapter();
    const v1 = createVault({ adapter: { ...v1Adapter, async snapshot() {
      const state = await v1Adapter.snapshot();
      // The released v1 writer had no roomId or shared flag on books.
      for (const record of state.records) {
        if (record.kind !== "book") continue;
        const { id, name, kind, createdAt } = record.value as Book;
        record.value = { id, name, kind, createdAt };
      }
      return state;
    } }, transport: provider });
    stops.push(v1.dispose);
    await v1.saveNow();
    expect(v1.getView().status).toBe("saved");
    const indexSlot = (await deriveEscrowKeys("tc-books", settings.code)).slot;
    expect(provider.heads.get(indexSlot)?.schema).toBe(LEGACY_VAULT_SCHEMA);
    closeDevice();

    const owner = openDevice("owner");
    await owner.index.restoreNow();
    expect(loadEntries().map(entry => entry.id)).toEqual(["legacy-dues"]);
    const original = getActiveBook();
    expect(setBookSharing(original.id, true)).toBe(true);
    await owner.index.saveNow();
    expect(owner.index.getView().status).toBe("saved");
    expect(owner.adapter.parse(await readPersonalHead()).records).toContainEqual(expect.objectContaining({ id: "legacy-dues" }));
    expect(provider.heads.has((await deriveEscrowKeys("tc-books", original.roomId)).slot)).toBe(false);
    expect(owner.ledgers.canRemove(original.roomId)).toBe(false);

    expect(owner.ledgers.stopSharing(getActiveBook())).toBe(false);
    createBook("Another ledger", "business");
    deleteBook(original.id);
    expect(loadBooks()).toContainEqual(expect.objectContaining({ id: original.id, roomId: original.roomId, shared: true }));
    await owner.index.saveNow();
    expect(owner.index.getView().status).toBe("saved");
    closeDevice();

    const fresh = openDevice("fresh");
    await fresh.index.restoreNow();
    expect(fresh.index.getView().status).toBe("restored");
    expect(getActiveBook().roomId).toBe(original.roomId);
    await fresh.ledgers.manager.get(original.roomId)!.restoreNow();
    expect(loadEntries().map(entry => entry.id)).toEqual(["legacy-dues"]);
    provider.beforePut = undefined;
    provider.quota.clear();
    await fresh.ledgers.manager.get(original.roomId)!.saveNow();
    expect(fresh.ledgers.canRemove(original.roomId)).toBe(true);
    expect((await fresh.adapter.snapshot()).records.some(r => r.id === "legacy-dues")).toBe(false);
  } finally {
    closeDevice();
  }
}, 10_000);

it("preserves the original inline backup if an older installation already rotated a migrating ledger", async () => {
  localStorage.clear();
  try {
    const book = getActiveBook();
    setBookSharing(book.id, true);
    const time = new Date().toISOString();
    const entry = { id: "dues", date: time.slice(0, 10), description: "Original", lines: [], source: "manual" as const,
      createdAt: time, updatedAt: time };
    upsertEntry(entry);
    const source = await createIndexVaultAdapter(async () => {}).snapshot();
    const previous = source.records.find(r => r.kind === "book" && r.id === book.id)!;
    const registry = JSON.parse(localStorage.getItem("tc-books:books-v1")!);
    registry.books = [{ ...book, roomId: "private-room", shared: false }];
    localStorage.setItem("tc-books:books-v1", JSON.stringify(registry));
    const meta = readIndexMetadata();
    meta.pendingRotations = [{ oldRoomId: book.roomId, newRoomId: "private-room", at: Date.now(), previous }];
    writeIndexMetadata(meta);
    renameBook(book.id, "Private title");
    upsertEntry({ ...entry, id: "private-entry" });
    const index = createIndexVaultAdapter(async () => {}, async () => source);
    const held = await index.snapshot();
    expect(held.records).toContainEqual(previous);
    expect(held.records.filter(r => r.bookId)).toEqual(source.records.filter(r => r.bookId));
    expect(JSON.stringify(held)).not.toContain("private-room");
    localStorage.clear();
    await index.apply(held);
    expect(getActiveBook().roomId).toBe(book.roomId);
    expect(loadEntries().map(e => e.id)).toEqual(["dues"]);
  } finally { localStorage.clear(); }
});
