import { expect, it, vi } from "vitest";
import { createVault, deriveEscrowKeys, defaultSettings, generateVaultCode, saveSettings } from "@tik-choco/mistvault";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import { getActiveBook, loadEntries, upsertEntry } from "../store";
import { createVaultAdapter } from "./adapter";
import { createIndexVaultAdapter } from "./indexAdapter";
import { createLedgerVaults } from "./scopeManager";

vi.mock("../ledgerNetwork", () => ({
  isWriter: () => true,
  broadcastVaultCfg() {},
  setVaultCfgHandler() {},
}));

it("upgrades a v1 backup when personal vault linking happens after the existing ledger starts", async () => {
  localStorage.clear();
  const settings = { ...defaultSettings(), code: generateVaultCode(), mode: "custom", room: "personal-provider" } as const;
  const personal = new MemoryProvider();
  const unavailable = new MemoryProvider();
  unavailable.online = false;
  const legacy = createVaultAdapter();
  saveSettings(settings, localStorage);
  const time = new Date().toISOString();
  const entry = { id: "v1-entry", description: "Legacy entry", date: time.slice(0, 10), lines: [], source: "manual" as const, createdAt: time, updatedAt: time };
  upsertEntry(entry);
  const old = createVault({
    adapter: { ...legacy, async snapshot() {
      const state = await legacy.snapshot();
      for (const record of state.records) {
        if (record.kind === "book" && typeof record.value === "object" && "createdAt" in record.value) {
          const { id, name, kind, createdAt } = record.value as { id: string; name: string; kind: "household"; createdAt: string };
          record.value = { id, name, kind, createdAt };
        }
      }
      return state;
    } },
    transport: personal,
  });
  try {
    await old.saveNow();
    expect(old.getView().status).toBe("saved");
  } finally {
    old.dispose();
  }

  localStorage.clear();
  upsertEntry({ ...entry, id: "local-entry" });
  const roomId = getActiveBook().roomId;
  const ledgers = createLedgerVaults({
    nodeId: "upgraded-device",
    transportFor: room => room === settings.room ? personal : unavailable,
  });
  const stop = ledgers.start();
  const index = createVault({ adapter: createIndexVaultAdapter(ledgers.publishMigratedScopes), transport: personal });
  try {
    await vi.waitFor(() => expect(ledgers.manager.rooms()).toHaveLength(1));
    saveSettings(settings, localStorage);
    await index.saveNow();
    expect(loadEntries().map(item => item.id).sort()).toEqual(["local-entry", "v1-entry"]);
    expect(getActiveBook().roomId).toBe(roomId);
    expect(index.getView().status, index.getView().error).toBe("saved");
    expect(ledgers.manager.get(roomId)!.getView().config).toMatchObject({ mode: "custom", room: settings.room });
    expect(personal.heads.has((await deriveEscrowKeys("tc-books", roomId)).slot)).toBe(true);
  } finally {
    index.dispose();
    stop();
  }
}, 10000);
