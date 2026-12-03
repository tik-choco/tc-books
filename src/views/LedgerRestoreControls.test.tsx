import { render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import { LEDGER_MESSAGES } from "../lib/ledgerMessages";
import { getLocale } from "../lib/locale";
import { messages } from "../lib/messages";
import { createBook, loadBooks, setBookSharing } from "../lib/store";
import * as vaults from "../lib/vault";
import { createLedgerVaults } from "../lib/vault/scopeManager";
import { updateScopeInfo } from "../lib/vault/indexMetadata";
import { SettingsView } from "./SettingsView";

it("guards Stop sharing and Delete until the first restore finishes, including on a returning device", async () => {
  localStorage.clear();
  const provider = new MemoryProvider();
  const other = new MemoryProvider();
  const ledgers = createLedgerVaults({ nodeId: "owner", transportFor: room => room === "club-provider" ? provider : other });
  const book = createBook("Club", "circle");
  setBookSharing(book.id, true);
  const shared = loadBooks().find(b => b.id === book.id)!;
  let stop = ledgers.start();
  const host = document.createElement("div");
  const locale = getLocale();
  const t = LEDGER_MESSAGES[locale];
  const controls = () => {
    const card = [...host.querySelectorAll(".settings-card")].find(c => c.querySelector(".settings-card-label")?.textContent === book.name)!;
    return [card.querySelector<HTMLButtonElement>(`button[aria-label="${messages[locale].delete}"]`)!,
      [...card.querySelectorAll("button")].find(b => b.textContent.includes(t.stop))!];
  };
  const disabled = () => controls().map(button => button.disabled);
  let release = () => {};
  const download = new Promise<void>(resolve => { release = resolve; });
  try {
    const original = ledgers.manager.get(shared.roomId)!;
    original.configure("custom", "club-provider");
    await original.saveNow();
    expect(original.getView().lastSeq).toBe(1);
    stop();

    provider.online = false;
    provider.join.mockClear();
    provider.storageGet.mockImplementationOnce(async cid => {
      await download;
      return provider.blobs.get(cid)!;
    });
    stop = ledgers.start();
    vi.spyOn(vaults, "getLedgerVaults").mockReturnValue(ledgers);
    localStorage.setItem("tc-books:settings-tab", "books");
    act(() => render(<SettingsView vault={vaults.vault} pendingVaultCode={null} onVaultLinkHandled={() => {}} />, host));
    const ledger = ledgers.manager.get(shared.roomId)!;
    expect(disabled()).toEqual([true, true]);
    expect(ledgers.stopSharing(shared)).toBe(false);
    await vi.waitFor(() => expect(provider.join).toHaveBeenCalledWith("club-provider"));
    provider.online = true;
    provider.advertise();
    await vi.waitFor(() => expect(ledger.getView().status).toBe("restoring"));
    expect(disabled()).toEqual([true, true]);
    for (const button of controls()) {
      expect(host.querySelector(`[id="${button.getAttribute("aria-describedby")}"]`)?.textContent).toBe(t.waitForRestore);
    }
    release();
    await vi.waitFor(() => expect(disabled()).toEqual([false, false]));

    provider.online = false;
    act(() => { ledger.configure("custom", "another-provider"); });
    expect(disabled()).toEqual([true, true]);
    act(() => { ledger.configure("off"); });
    expect(disabled()).toEqual([false, false]);
    act(() => updateScopeInfo(shared.roomId, info => { info.pendingMigration = true; }));
    expect(disabled()).toEqual([true, true]);
    expect(ledgers.stopSharing(shared)).toBe(false);
    act(() => { ledger.configure("custom", "club-provider"); });
    provider.online = true;
    provider.advertise();
    await ledger.saveNow();
    await vi.waitFor(() => expect(disabled()).toEqual([false, false]));
  } finally {
    release();
    act(() => render(null, host));
    stop();
    vi.restoreAllMocks();
    localStorage.clear();
  }
});

it("allows destructive actions after the provider confirms an empty ledger slot", async () => {
  localStorage.clear();
  const provider = new MemoryProvider();
  const ledgers = createLedgerVaults({ nodeId: "guest", transportFor: () => provider });
  const stop = ledgers.start();
  try {
    const book = ledgers.join("new-ledger", "Club", { mode: "custom", room: "club-provider" })!;
    expect(ledgers.canRemove(book.roomId)).toBe(false);
    const vault = ledgers.manager.get(book.roomId)!;
    await vault.restoreNow();
    expect(vault.getView()).toMatchObject({ status: "upToDate", lastSeq: 0 });
    expect(ledgers.canRemove(book.roomId)).toBe(true);
  } finally {
    stop();
    localStorage.clear();
  }
});
