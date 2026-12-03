import { expect, it, vi } from "vitest";
import { deriveEscrowKeys } from "@tik-choco/mistvault";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import { getActiveBook, setBookSharing, upsertEntry } from "../store";
import { createLedgerVaults } from "./scopeManager";

vi.mock("../ledgerNetwork", () => ({
  isWriter: () => true,
  broadcastVaultCfg() {},
  setVaultCfgHandler() {},
}));

it("retains a recoverable checkpoint when the replacement scope cannot be backed up", async () => {
  localStorage.clear();
  const provider = new MemoryProvider();
  const unavailable = new MemoryProvider();
  unavailable.online = false;
  const ledgers = createLedgerVaults({
    nodeId: "owner",
    transportFor: room => room === "configured-provider" ? provider : unavailable,
  });
  let allowSave = () => {};
  const gate = new Promise<void>(resolve => { allowSave = resolve; });
  const stop = ledgers.start();
  try {
    const time = new Date().toISOString();
    upsertEntry({ id: "paid", description: "Paid", date: time.slice(0, 10), lines: [], source: "manual", createdAt: time, updatedAt: time });
    setBookSharing(getActiveBook().id, true);
    const original = getActiveBook();
    const originalVault = ledgers.manager.get(original.roomId)!;
    expect(originalVault.configure("custom", "configured-provider")).toBe(true);
    await originalVault.saveNow();
    expect(originalVault.getView().status).toBe("saved");
    const oldSlot = (await deriveEscrowKeys("tc-books", original.roomId)).slot;
    expect(provider.heads.has(oldSlot)).toBe(true);

    provider.beforePut = async () => gate;
    expect(ledgers.stopSharing(original)).toBe(true);
    const replacement = getActiveBook();
    expect(replacement.roomId).not.toBe(original.roomId);
    const newSlot = (await deriveEscrowKeys("tc-books", replacement.roomId)).slot;
    expect(ledgers.manager.get(replacement.roomId)?.getView().config).toMatchObject({ mode: "custom", room: "configured-provider", by: "owner" });
    await vi.waitFor(() => expect(provider.requests.some(request =>
      request.type === "escrow_delete" || (request.type === "escrow_put" && request.head.slot === newSlot),
    )).toBe(true), { timeout: 1000 }).catch(() => {});
    expect(provider.heads.has(oldSlot)).toBe(true);
    expect(provider.heads.has(newSlot)).toBe(false);
    allowSave();
    await vi.waitFor(() => expect(provider.heads.has(newSlot)).toBe(true));
    expect(provider.heads.has(oldSlot) || provider.heads.has(newSlot) || unavailable.heads.has(newSlot)).toBe(true);
  } finally {
    allowSave();
    stop();
  }
}, 10000);
