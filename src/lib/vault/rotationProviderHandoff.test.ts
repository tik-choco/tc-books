import { expect, it, vi } from "vitest";
import { createVault, defaultSettings, deriveEscrowKeys, generateVaultCode, saveSettings } from "@tik-choco/mistvault";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import { createBook, loadBooks, loadEntries, setActiveBook, setBookSharing, upsertEntry } from "../store";
import { createIndexVaultAdapter } from "./indexAdapter";
import { createLedgerVaults } from "./scopeManager";

vi.mock("../ledgerNetwork", () => ({ isWriter: () => true, broadcastVaultCfg() {}, setVaultCfgHandler() {} }));

it("keeps an acknowledged rotation recoverable when the provider changes before the index save", async () => {
  const personal = new MemoryProvider();
  const firstProvider = new MemoryProvider();
  const nextProvider = new MemoryProvider();
  const settings = { ...defaultSettings(), code: generateVaultCode(), mode: "custom", room: "personal" } as const;
  const stops: Array<() => void> = [];
  function closeDevice() {
    while (stops.length) stops.pop()!();
    localStorage.clear();
  }
  function openDevice(nodeId: string) {
    saveSettings(settings, localStorage);
    const ledgers = createLedgerVaults({ nodeId, transportFor: room => {
      if (room === "first-provider") return firstProvider;
      if (room === "next-provider") return nextProvider;
      return personal;
    } });
    stops.push(ledgers.start());
    const index = createVault({ adapter: createIndexVaultAdapter(ledgers.publishMigratedScopes), transport: personal });
    stops.push(index.dispose);
    return { ledgers, index };
  }

  localStorage.clear();
  try {
    const owner = openDevice("owner");
    const book = createBook("Club", "circle");
    setActiveBook(book.id);
    expect(setBookSharing(book.id, true)).toBe(true);
    const original = loadBooks().find(item => item.id === book.id)!;
    const oldVault = owner.ledgers.manager.get(original.roomId)!;
    expect(oldVault.configure("custom", "first-provider")).toBe(true);
    const time = new Date().toISOString();
    upsertEntry({ id: "dues", description: "Dues", date: time.slice(0, 10), lines: [], source: "manual", createdAt: time, updatedAt: time });
    await oldVault.saveNow();
    expect(oldVault.getView().status).toBe("saved");
    await owner.index.saveNow();
    expect(owner.index.getView().status).toBe("saved");

    expect(owner.ledgers.stopSharing(original)).toBe(true);
    const replacement = loadBooks().find(item => item.id === book.id)!;
    const replacementVault = owner.ledgers.manager.get(replacement.roomId)!;
    await replacementVault.saveNow();
    expect(replacementVault.getView()).toMatchObject({ status: "saved", lastSeq: 1, room: "first-provider" });
    const replacementSlot = (await deriveEscrowKeys("tc-books", replacement.roomId)).slot;
    expect(firstProvider.heads.has(replacementSlot)).toBe(true);

    expect(replacementVault.configure("custom", "next-provider")).toBe(true);
    await owner.index.saveNow();
    expect(owner.index.getView().status).toBe("saved");
    expect(nextProvider.heads.has(replacementSlot)).toBe(false);
    const originalSlot = (await deriveEscrowKeys("tc-books", original.roomId)).slot;
    await vi.waitFor(() => expect(firstProvider.tombstones.has(originalSlot)).toBe(true));
    closeDevice();

    const fresh = openDevice("fresh");
    await fresh.index.restoreNow();
    expect(fresh.index.getView().status).toBe("restored");
    const recovered = fresh.ledgers.manager.get(replacement.roomId)!;
    await recovered.restoreNow();
    setActiveBook(book.id);
    expect(loadEntries().map(entry => entry.id), `Restored via ${recovered.getView().room}`).toEqual(["dues"]);
  } finally {
    closeDevice();
  }
}, 10_000);
