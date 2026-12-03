import { expect, it, vi } from "vitest";
import { createVault, defaultSettings, generateVaultCode, saveSettings } from "@tik-choco/mistvault";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import { bookInviteUrl, parseHash } from "../hashRoute";
import { createBook, loadEntries, setActiveBook, setBookSharing, upsertEntry } from "../store";
import { createIndexVaultAdapter } from "./indexAdapter";
import { createLedgerVaults } from "./scopeManager";
import { mergeIndex, parseIndex } from "./indexRecords";
import type { ScopeHint } from "./indexMetadata";

vi.mock("../ledgerNetwork", () => ({ isWriter: () => true, broadcastVaultCfg() {}, setVaultCfgHandler() {} }));

it("prefers verification, then the newer invite, in either merge order", () => {
  const record = { kind: "book", id: "club", bookId: "", updatedAt: 0,
    value: { id: "club", roomId: "club-room", name: "Club", kind: "circle", createdAt: new Date(0).toISOString() } };
  const index = (hint: ScopeHint) => parseIndex({ v: 2, records: [{ ...record, hint }], tombstones: [] });
  const first = { mode: "custom", room: "z", at: 10 } as const;
  const second = { mode: "custom", room: "a", at: 20 } as const;
  const off = { mode: "off", room: "", at: 30, verified: true } as const;
  function winner(left: ScopeHint, right: ScopeHint, expected: ScopeHint) {
    for (const [a, b] of [[left, right], [right, left]]) {
      expect(mergeIndex(index(a), index(b)).records[0].hint).toEqual(expected);
    }
  }
  winner(first, second, second);
  winner({ ...first, verified: true }, second, { ...first, verified: true });
  winner({ ...first, verified: true }, { ...second, verified: true }, { ...second, verified: true });
  winner({ ...first, verified: true }, off, { ...first, verified: true });
});

it("keeps a recoverable personal backup when a stale device restores with an old Off invite", async () => {
  const personal = new MemoryProvider();
  const ledger = new MemoryProvider();
  const settings = { ...defaultSettings(), code: generateVaultCode(), mode: "custom", room: "personal" } as const;
  const stops: Array<() => void> = [];

  function open(nodeId: string) {
    const ledgers = createLedgerVaults({ nodeId, transportFor: room => room === "personal" ? personal : ledger });
    stops.push(ledgers.start());
    return ledgers;
  }

  function openIndex(ledgers: ReturnType<typeof open>) {
    saveSettings(settings, localStorage);
    const index = createVault({ adapter: createIndexVaultAdapter(ledgers.publishMigratedScopes), transport: personal });
    stops.push(index.dispose);
    return index;
  }

  function closeDevice() {
    while (stops.length) stops.pop()!();
    localStorage.clear();
  }

  function follow(ledgers: ReturnType<typeof open>, link: string) {
    const route = parseHash(new URL(link).hash);
    const book = ledgers.join(route.book!, "Invited ledger", route.vaultSetting)!;
    return ledgers.manager.get(book.roomId)!;
  }

  localStorage.clear();
  try {
    const owner = open("owner");
    const book = createBook("Club", "circle");
    setActiveBook(book.id);
    setBookSharing(book.id, true);
    const scope = owner.manager.get(book.roomId)!;
    expect(scope.configure("off")).toBe(true);
    const oldInvite = bookInviteUrl(book.roomId, scope.getView().config);

    expect(scope.configure("custom", "club-provider")).toBe(true);
    const currentInvite = bookInviteUrl(book.roomId, scope.getView().config);
    const time = new Date().toISOString();
    upsertEntry({ id: "dues", description: "Dues", date: time.slice(0, 10), lines: [], source: "manual", createdAt: time, updatedAt: time });
    await scope.saveNow();
    expect(scope.getView()).toMatchObject({ status: "saved", lastSeq: 1 });
    closeDevice();

    const stale = open("guest-laptop");
    expect(follow(stale, oldInvite).getView().config.mode).toBe("off");
    const staleStorage = Object.keys(localStorage).map(key => [key, localStorage.getItem(key)!] as const);
    closeDevice();

    const current = open("guest-phone");
    const currentScope = follow(current, currentInvite);
    await currentScope.restoreNow();
    expect(loadEntries().map(entry => entry.id)).toEqual(["dues"]);
    const currentIndex = openIndex(current);
    await currentIndex.saveNow();
    expect(currentIndex.getView()).toMatchObject({ status: "saved", lastSeq: 1 });
    closeDevice();

    for (const [key, value] of staleStorage) localStorage.setItem(key, value);
    const returning = open("guest-laptop");
    const returningIndex = openIndex(returning);
    await returningIndex.restoreNow();
    expect(returningIndex.getView()).toMatchObject({ status: "restored", lastSeq: 1 });
    await returningIndex.saveNow();
    expect(returningIndex.getView()).toMatchObject({ status: "saved", lastSeq: 2 });
    closeDevice();

    const fresh = open("guest-new-device");
    const backup = openIndex(fresh);
    await backup.restoreNow();
    expect(backup.getView()).toMatchObject({ status: "restored", lastSeq: 2 });
    const restored = fresh.manager.get(book.roomId)!;
    await restored.restoreNow();

    expect(loadEntries().map(entry => entry.id), `Restore used ${JSON.stringify(restored.getView().config)}`).toEqual(["dues"]);
  } finally {
    closeDevice();
  }
}, 10_000);
