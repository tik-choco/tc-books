import { expect, it, vi } from "vitest";
import { defaultSettings, deriveAutoRoom, deriveEscrowKeys, generateVaultCode, saveSettings } from "@tik-choco/mistvault";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import { bookInviteUrl, parseHash } from "../hashRoute";
import { getActiveBook, loadEntries, upsertEntry } from "../store";
import { createLedgerVaults } from "./scopeManager";

vi.mock("../ledgerNetwork", () => ({
  isWriter: () => true,
  broadcastVaultCfg() {},
  setVaultCfgHandler() {},
}));

it("restores an Auto-backed ledger from its invite when the owner is offline", async () => {
  localStorage.clear();
  const book = getActiveBook();
  const room = await deriveAutoRoom("tc-books", book.roomId);
  const auto = new MemoryProvider();
  const personal = new MemoryProvider();
  const transportFor = (id: string) => id === room ? auto : personal;
  const owner = createLedgerVaults({ nodeId: "owner", transportFor });
  const stopOwner = owner.start();
  let invite: string;
  try {
    const ledger = owner.manager.get(book.roomId)!;
    expect(ledger.configure("auto")).toBe(true);
    const date = new Date().toISOString();
    upsertEntry({ id: "invited-entry", description: "Dues", date: date.slice(0, 10), lines: [], source: "manual", createdAt: date, updatedAt: date });
    await ledger.saveNow();
    expect(auto.heads.has((await deriveEscrowKeys("tc-books", book.roomId)).slot)).toBe(true);
    invite = bookInviteUrl(book.roomId, ledger.getView().config);
  } finally {
    stopOwner();
  }

  localStorage.clear();
  saveSettings({ ...defaultSettings(), code: generateVaultCode(), mode: "custom", room: "joiners-personal-provider" }, localStorage);
  const guest = createLedgerVaults({ nodeId: "guest", transportFor });
  const stopGuest = guest.start();
  try {
    const hash = new URL(invite).hash;
    expect(hash).toBe(`#book=${book.roomId}&mistl=auto`);
    const route = parseHash(hash);
    const joined = guest.join(route.book!, "Invite", route.vaultSetting)!;
    await guest.manager.get(joined.roomId)!.restoreNow();
    expect(loadEntries().map(entry => entry.id)).toEqual(["invited-entry"]);
  } finally {
    stopGuest();
  }
}, 10000);
