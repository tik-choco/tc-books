import { expect, it, vi } from "vitest";
import { createVault, defaultSettings, deriveEscrowKeys, EscrowClient, generateVaultCode, saveSettings } from "@tik-choco/mistvault";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import { createBook, renameBook, loadBooks, loadEntries, setActiveBook, setBookSharing, upsertEntry } from "../store";
import { createIndexVaultAdapter } from "./indexAdapter";
import { createLedgerVaults } from "./scopeManager";

vi.mock("../ledgerNetwork", () => ({ isWriter: () => true, broadcastVaultCfg() {}, setVaultCfgHandler() {} }));

it("keeps the previous registry record until the replacement checkpoint is acknowledged", async () => {
  localStorage.clear();
  const settings = { ...defaultSettings(), code: generateVaultCode(), mode: "custom", room: "personal" } as const;
  const personal = new MemoryProvider();
  const ledgerProvider = new MemoryProvider();
  const open = (nodeId: string) => {
    saveSettings(settings, localStorage);
    const ledgers = createLedgerVaults({ nodeId, transportFor: room => room === "personal" ? personal : ledgerProvider });
    const stop = ledgers.start();
    const adapter = createIndexVaultAdapter(ledgers.publishMigratedScopes);
    const index = createVault({ adapter, transport: personal });
    return { ledgers, index, adapter, close() { index.dispose(); stop(); } };
  };

  const owner = open("owner");
  let oldIndex: Awaited<ReturnType<typeof owner.adapter.snapshot>>;
  let bookId: string;
  let originalRoom: string;
  let replacementRoom: string;
  let ownerStorage: [string, string][];
  try {
    const book = createBook("Club", "circle");
    bookId = book.id;
    setActiveBook(bookId);
    setBookSharing(bookId, true);
    const original = loadBooks().find(item => item.id === bookId)!;
    const oldScope = owner.ledgers.manager.get(original.roomId)!;
    oldScope.configure("custom", "ledger-provider");
    const time = new Date().toISOString();
    upsertEntry({ id: "dues", description: "Dues", date: time.slice(0, 10), lines: [], source: "manual", createdAt: time, updatedAt: time });
    await oldScope.saveNow();
    await owner.index.saveNow();
    expect(oldScope.getView().status).toBe("saved");

    originalRoom = original.roomId;
    oldIndex = await owner.adapter.snapshot();
    const previous = oldIndex.records.find(r => r.id === bookId);
    ledgerProvider.online = false;
    expect(owner.ledgers.stopSharing(original)).toBe(true);
    replacementRoom = loadBooks().find(item => item.id === bookId)!.roomId;
    renameBook(bookId, "Private title");
    upsertEntry({ id: "private", description: "Private edit", date: time.slice(0, 10), lines: [], source: "manual", createdAt: time, updatedAt: time });
    await owner.index.saveNow();
    expect(owner.index.getView().status).toBe("saved");
    expect(ledgerProvider.heads.has((await deriveEscrowKeys("tc-books", original.roomId)).slot)).toBe(true);
    expect(ledgerProvider.heads.has((await deriveEscrowKeys("tc-books", replacementRoom)).slot)).toBe(false);
    const reader = new EscrowClient(personal, settings.room);
    try {
      expect(await reader.waitForProvider(1000)).toBe(true);
      const head = await reader.fetchLatest("tc-books", settings.code);
      const published = JSON.parse(new TextDecoder().decode(head!.plaintext));
      expect(published).not.toHaveProperty("pendingRotations");
      expect(owner.adapter.parse(published).records.find(r => r.id === bookId)).toEqual(previous);
      expect(JSON.stringify(published)).not.toContain(replacementRoom);
      expect(owner.adapter.parse(published).records.filter(r => r.bookId === bookId)).toEqual([]);
      expect(published.rotations).toEqual([]);
    } finally { reader.dispose(); }
    await owner.index.restoreNow();
    expect(loadBooks().find(b => b.id === bookId)).toMatchObject({ roomId: replacementRoom, name: "Private title", shared: false });
    ownerStorage = Object.keys(localStorage).map(k => [k, localStorage.getItem(k)!]);
  } finally {
    owner.close();
  }

  localStorage.clear();
  ledgerProvider.online = true;
  const restored = open("restored");
  try {
    await restored.index.restoreNow();
    expect(loadBooks().find(book => book.id === bookId)?.roomId).toBe(originalRoom);
    await restored.ledgers.manager.get(originalRoom)!.restoreNow();
    setActiveBook(bookId);
    expect(loadEntries().map(entry => entry.id)).toEqual(["dues"]);
  } finally { restored.close(); }

  localStorage.clear();
  for (const [key, value] of ownerStorage) localStorage.setItem(key, value);
  const returning = open("owner");
  try {
    await returning.ledgers.manager.get(replacementRoom)!.saveNow();
    const confirmed = await returning.adapter.snapshot();
    expect(confirmed.records.find(r => r.id === bookId)?.value).toMatchObject({ roomId: replacementRoom });
    expect(confirmed.rotations).toContainEqual(expect.objectContaining({ newRoomId: replacementRoom }));
    expect(confirmed.records.filter(r => r.bookId === bookId)).toEqual([]);
    await returning.adapter.apply(oldIndex);
    expect(loadBooks().find(b => b.id === bookId)).toMatchObject({ roomId: replacementRoom, shared: false });
    setActiveBook(bookId);
    expect(loadEntries().map(e => e.id).sort()).toEqual(["dues", "private"]);
  } finally {
    returning.close();
  }
}, 10_000);

it("retains the old head until the personal index acknowledges the confirmed rotation", async () => {
  localStorage.clear();
  const provider = new MemoryProvider();
  saveSettings({ ...defaultSettings(), code: generateVaultCode(), mode: "custom", room: "personal" }, localStorage);
  const ledgers = createLedgerVaults({ nodeId: "owner", transportFor: () => provider });
  const stop = ledgers.start();
  const index = createVault({ adapter: createIndexVaultAdapter(ledgers.publishMigratedScopes), transport: provider });
  try {
    const book = createBook("Club", "circle");
    setBookSharing(book.id, true);
    const original = loadBooks().find(b => b.id === book.id)!;
    await ledgers.manager.get(original.roomId)!.saveNow();
    await index.saveNow();
    const oldSlot = (await deriveEscrowKeys("tc-books", original.roomId)).slot;
    expect(ledgers.stopSharing(original)).toBe(true);
    const replacement = loadBooks().find(b => b.id === book.id)!;
    await ledgers.manager.get(replacement.roomId)!.saveNow();
    expect(provider.heads.has(oldSlot)).toBe(true);
    await index.saveNow();
    await vi.waitFor(() => expect(provider.tombstones.has(oldSlot)).toBe(true));
  } finally {
    index.dispose();
    stop();
  }
}, 10_000);
