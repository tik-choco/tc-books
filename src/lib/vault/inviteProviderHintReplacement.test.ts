import { expect, it, vi } from "vitest";
import { defaultSettings, generateVaultCode, saveSettings } from "@tik-choco/mistvault";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import { bookInviteUrl, parseHash } from "../hashRoute";
import { createLedgerVaults } from "./scopeManager";

vi.mock("../ledgerNetwork", () => ({ isWriter: () => true, broadcastVaultCfg() {}, setVaultCfgHandler() {} }));

it("uses the explicit provider in an invite after a previous ID-only join with no authored configuration", async () => {
  localStorage.clear();
  saveSettings({ ...defaultSettings(), code: generateVaultCode(), mode: "custom", room: "guest-provider" }, localStorage);
  const provider = new MemoryProvider();
  const ledgers = createLedgerVaults({ nodeId: "guest", transportFor: () => provider });
  const stop = ledgers.start();
  try {
    const roomId = "shared-ledger";
    const existing = ledgers.join(roomId, "Shared ledger")!;
    await vi.waitFor(() => expect(ledgers.manager.get(roomId)!.getView().config).toMatchObject({ room: "guest-provider", by: "" }));

    const { book, vaultSetting } = parseHash(new URL(bookInviteUrl(roomId, { mode: "custom", room: "owner-provider" })).hash);
    expect(ledgers.join(book!, "Shared ledger", vaultSetting)?.id).toBe(existing.id);
    await vi.waitFor(() => expect(ledgers.manager.get(roomId)!.getView().config.room).toBe("owner-provider"));
    const vault = ledgers.manager.get(roomId)!;
    const authored = { mode: "custom", room: "reconfigured", rev: 3, by: "owner" } as const;
    expect(vault.receiveConfig(authored, "owner")).toBe(true);
    ledgers.join(roomId, "Shared ledger", vaultSetting);
    expect(vault.getView().config).toEqual(authored);
  } finally {
    stop();
  }
});
