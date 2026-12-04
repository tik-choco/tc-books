import { render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { createVault, defaultSettings, deriveEscrowKeys, EscrowClient, generateVaultCode, headHash, saveSettings } from "@tik-choco/mistvault";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import { startLedgerSync } from "../lib/ledgerNetwork";
import { setLocale } from "../lib/locale";
import { getActiveBook, loadEntries, setBookSharing, upsertEntry } from "../lib/store";
import { getLedgerVaults } from "../lib/vault";
import { createIndexVaultAdapter } from "../lib/vault/indexAdapter";
import { parseLedgerState } from "../lib/vault/ledger";
import { createLedgerVaults } from "../lib/vault/scopeManager";
import { SettingsView } from "./SettingsView";

const openRooms = new Set<string>();
vi.mock("../lib/network", () => ({
  ledgerRoomTransport: (room: string) => ({
    async join() { openRooms.add(room); },
    send() {},
    close() { openRooms.delete(room); },
  }),
}));
vi.mock("../lib/vault", () => ({ getLedgerVaults: vi.fn() }));

it("keeps Stop sharing pending until a fresh device can restore the private ledger", async () => {
  localStorage.clear();
  const personal = new MemoryProvider();
  const ledger = new MemoryProvider();
  const settings = { ...defaultSettings(), code: generateVaultCode(), mode: "custom", room: "personal" } as const;
  const open = (nodeId: string) => {
    saveSettings(settings);
    const ledgers = createLedgerVaults({ nodeId, transportFor: room => room === settings.room ? personal : ledger });
    const stop = ledgers.start();
    const index = createVault({ adapter: createIndexVaultAdapter(ledgers.publishMigratedScopes, ledgers.readPreviousIndex,
      ledgers.readCheckpoint), transport: personal });
    return { ledgers, index, close() { index.dispose(); stop(); } };
  };
  const host = document.createElement("div");
  document.body.append(host);
  const previousLang = document.documentElement.lang;
  const entry = (id: string, description: string) => ({
    id, description, date: "2026-01-01", lines: [], source: "manual" as const,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const fixture = [entry("dues", "Dues"), entry("private", "Private edit")];
  function button(label: string, root: ParentNode = host) {
    return [...root.querySelectorAll("button")].find(item => item.textContent.trim() === label)!;
  }
  const owner = open("owner");
  const stopSync = startLedgerSync();
  let replacementRoom: string;
  try {
    const book = getActiveBook();
    setBookSharing(book.id, true);
    const original = getActiveBook();
    const originalVault = owner.ledgers.manager.get(original.roomId)!;
    originalVault.configure("custom", "ledger-provider");
    upsertEntry(fixture[0]);
    await originalVault.saveNow();
    await owner.index.saveNow();
    expect(originalVault.getView().status).toBe("saved");
    expect(owner.index.getView().status).toBe("saved");

    const oldSlot = (await deriveEscrowKeys("tc-books", original.roomId)).slot;
    ledger.beforePut = async ({ head }) => { if (head.slot !== oldSlot) ledger.quota.add(head.slot); };
    vi.mocked(getLedgerVaults).mockReturnValue(owner.ledgers);
    vi.stubGlobal("confirm", () => true);
    setLocale("en");
    act(() => render(<SettingsView vault={owner.index} pendingVaultCode={null} onVaultLinkHandled={() => {}} />, host));
    act(() => button("Ledgers").click());
    expect(openRooms.has(original.roomId)).toBe(true);
    act(() => button("Stop sharing").click());
    const replacement = getActiveBook();
    replacementRoom = replacement.roomId;
    expect(replacement).toMatchObject({ id: original.id, shared: false });
    expect(replacementRoom).not.toBe(original.roomId);
    expect(openRooms.has(original.roomId)).toBe(false);
    expect(openRooms.has(replacementRoom)).toBe(true);
    expect(owner.ledgers.manager.get(original.roomId)).toBeUndefined();

    const privateVault = owner.ledgers.manager.get(replacementRoom)!;
    await vi.waitFor(() => expect(privateVault.getView().status).toBe("error"));
    for (const [locale, label] of [["ja", "共有を停止しています…"], ["zh-CN", "正在停止共享…"], ["en", "Stopping sharing…"]]) {
      act(() => setLocale(locale));
      expect(button(label).disabled).toBe(true);
    }
    const personalReference = async () => (await owner.ledgers.readPreviousIndex())?.records.find(record =>
      record.kind === "book" && record.id === book.id)?.value;
    expect(await personalReference()).toMatchObject({ roomId: original.roomId });

    const collaborator = new EscrowClient(ledger, "ledger-provider");
    try {
      expect(await collaborator.waitForProvider(1000)).toBe(true);
      const latest = (await collaborator.fetchLatest("tc-books", original.roomId))!;
      const state = parseLedgerState(JSON.parse(new TextDecoder().decode(latest.plaintext)));
      const sharedEntry = state.records.find(record => record.kind === "entry")!;
      state.records.push({ ...sharedEntry, id: "former-collaborator", value: entry("former-collaborator", "Later shared edit") });
      const result = await collaborator.saveCheckpoint("tc-books", original.roomId, new TextEncoder().encode(JSON.stringify(state)),
        { schema: latest.head.schema, seq: latest.head.seq + 1, parent: await headHash(latest.head) });
      expect(result.type).toBe("ack");
    } finally { collaborator.dispose(); }

    act(() => { upsertEntry(fixture[1]); });
    ledger.beforePut = undefined;
    ledger.quota.clear();
    const personalSlot = (await deriveEscrowKeys("tc-books", settings.code)).slot;
    personal.quota.add(personalSlot);
    act(() => button("Save now", host.querySelector("mistvault-scope-panel")!).click());
    await vi.waitFor(() => expect(privateVault.getView().status).toBe("saved"));
    expect(button("Stopping sharing…").disabled).toBe(true);

    act(() => button("Backup").click());
    act(() => button("Save now", host.querySelector("mistvault-panel")!).click());
    await vi.waitFor(() => expect(owner.index.getView().status).toBe("error"));
    act(() => button("Ledgers").click());
    expect(button("Stopping sharing…").disabled).toBe(true);
    expect(await personalReference()).toMatchObject({ roomId: original.roomId });

    personal.quota.delete(personalSlot);
    act(() => button("Backup").click());
    act(() => button("Save now", host.querySelector("mistvault-panel")!).click());
    act(() => button("Ledgers").click());
    await vi.waitFor(() => expect(button("Share this ledger").disabled).toBe(false));
    expect(await personalReference()).toMatchObject({ roomId: replacementRoom, shared: false });
  } finally {
    act(() => render(null, host));
    host.remove();
    stopSync();
    owner.close();
    document.documentElement.lang = previousLang;
    vi.unstubAllGlobals();
    localStorage.clear();
  }

  const fresh = open("fresh");
  try {
    await fresh.index.restoreNow();
    expect(getActiveBook()).toMatchObject({ roomId: replacementRoom, shared: false });
    await fresh.ledgers.manager.get(replacementRoom)!.restoreNow();
    expect(loadEntries().sort((a, b) => a.id.localeCompare(b.id))).toEqual(fixture);
  } finally {
    fresh.close();
    localStorage.clear();
  }
}, 10_000);
