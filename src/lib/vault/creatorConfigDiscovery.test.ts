import { expect, it, vi } from "vitest";
import { defaultSettings, generateVaultCode, saveSettings } from "@tik-choco/mistvault";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import type { VaultCfgHandler } from "../ledgerSync";
import { createBook } from "../store";
import { createLedgerVaults } from "./scopeManager";

const handlers = vi.hoisted(() => new Map<string, VaultCfgHandler>());
vi.mock("../ledgerNetwork", () => ({
  isWriter: () => true,
  broadcastVaultCfg() {},
  setVaultCfgHandler(roomId: string, handler: VaultCfgHandler | null) {
    if (handler) handlers.set(roomId, handler);
    else handlers.delete(roomId);
  },
}));

it("offers a newly created ledger's effective provider config to peers who join by ID", async () => {
  localStorage.clear();
  saveSettings({ ...defaultSettings(), code: generateVaultCode(), mode: "custom", room: "owner-provider" }, localStorage);
  const provider = new MemoryProvider();
  const ledgers = createLedgerVaults({ nodeId: "owner", transportFor: () => provider });
  const stop = ledgers.start();
  try {
    const book = createBook("Club", "circle");
    const vault = ledgers.manager.get(book.roomId)!;
    await vault.restoreNow();
    expect(vault.getView().config).toMatchObject({ mode: "custom", room: "owner-provider" });
    // A peer joining by the ledger ID has no invite config. This handler
    // supplies the authored config included in the live hello response.
    expect(handlers.get(book.roomId)!.current()).toMatchObject({ mode: "custom", room: "owner-provider", by: "owner" });
  } finally {
    stop();
  }
});
