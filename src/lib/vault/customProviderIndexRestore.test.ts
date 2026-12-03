import { expect, it, vi } from "vitest";
import { createVault, defaultSettings, deriveEscrowKeys, generateVaultCode, saveSettings } from "@tik-choco/mistvault";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import { getActiveBook, loadEntries, upsertEntry } from "../store";
import { createIndexVaultAdapter } from "./indexAdapter";
import { createLedgerVaults } from "./scopeManager";

vi.mock("../ledgerNetwork", () => ({
  isWriter: () => true,
  broadcastVaultCfg() {},
  setVaultCfgHandler() {},
}));

it("restores ledgers saved in a custom provider room from the personal index alone", async () => {
  localStorage.clear();
  const settings = { ...defaultSettings(), code: generateVaultCode(), mode: "custom", room: "personal-provider" } as const;
  const personal = new MemoryProvider();
  const custom = new MemoryProvider();
  const transportFor = (room: string) => room === settings.room ? personal : custom;
  const startDevice = () => {
    saveSettings(settings, localStorage);
    const ledgers = createLedgerVaults({ nodeId: "device", transportFor });
    const stop = ledgers.start();
    const index = createVault({ adapter: createIndexVaultAdapter(ledgers.publishMigratedScopes), transport: personal });
    return { ledgers, index, dispose() { index.dispose(); stop(); } };
  };

  const owner = startDevice();
  const book = getActiveBook();
  try {
    const ledger = owner.ledgers.manager.get(book.roomId)!;
    expect(ledger.configure("custom", "ledger-provider")).toBe(true);
    const time = new Date().toISOString();
    upsertEntry({ id: "sale", description: "Sale", date: time.slice(0, 10), lines: [], source: "manual", createdAt: time, updatedAt: time });
    await ledger.saveNow();
    await owner.index.saveNow();
    const slot = (await deriveEscrowKeys("tc-books", book.roomId)).slot;
    expect(custom.heads.has(slot)).toBe(true);
    expect(owner.index.getView().status).toBe("saved");
  } finally {
    owner.dispose();
  }

  localStorage.clear();
  const restored = startDevice();
  try {
    await restored.index.restoreNow();
    expect(getActiveBook().roomId).toBe(book.roomId);
    await restored.ledgers.manager.get(book.roomId)!.restoreNow();
    expect(loadEntries().map(entry => entry.id)).toEqual(["sale"]);
  } finally {
    restored.dispose();
  }
}, 10000);
