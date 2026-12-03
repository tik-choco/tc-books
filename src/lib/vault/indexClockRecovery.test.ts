import { expect, it, vi } from "vitest";
import { createVault, defaultSettings, generateVaultCode, saveSettings } from "@tik-choco/mistvault";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import { createBook, getActiveBook, loadBooks, loadEntries, setActiveBook, upsertEntry } from "../store";
import { createIndexVaultAdapter } from "./indexAdapter";
import { FUTURE_WINDOW } from "./metadata";
import { createLedgerVaults } from "./scopeManager";
import { parseIndex } from "./indexRecords";

vi.mock("../ledgerNetwork", () => ({ isWriter: () => true, broadcastVaultCfg() {}, setVaultCfgHandler() {} }));

it("bounds registry, activity and deletion timestamps independently", () => {
  const date = new Date().toISOString();
  const future = Date.now() + 2 * FUTURE_WINDOW;
  const book = { id: "club", name: "Club", roomId: "club-room", kind: "circle", createdAt: new Date(future).toISOString() };
  const active = { kind: "active", id: "active", bookId: "", value: book.id, updatedAt: Date.parse(date) };
  const parsed = parseIndex({ v: 2, records: [active,
    { kind: "book", bookId: "", id: book.id, value: book, updatedAt: future, contentAt: -10 }],
    tombstones: [{ kind: "book", bookId: "", id: "retired", roomId: "retired-room", deletedAt: future }],
    rotations: [{ oldRoomId: "old", newRoomId: "new", at: future }] });
  const ceiling = Date.now() + FUTURE_WINDOW;
  expect(parsed.records).toContainEqual(active);
  const registry = parsed.records.find(r => r.id === book.id)!;
  expect(registry.contentAt).toBe(0);
  expect(registry.updatedAt).toBeLessThanOrEqual(ceiling);
  expect(Date.parse((registry.value as typeof book).createdAt)).toBeLessThanOrEqual(ceiling);
  expect(parsed.tombstones[0].deletedAt).toBeLessThanOrEqual(ceiling);
  expect(parsed.rotations[0].at).toBeLessThanOrEqual(ceiling);
});

it("restores an unaffected ledger when a different ledger was edited on a device with a fast clock", async () => {
  const provider = new MemoryProvider();
  const settings = { ...defaultSettings(), code: generateVaultCode(), mode: "custom", room: "personal" } as const;
  const stops: Array<() => void> = [];

  function open(nodeId: string) {
    localStorage.clear();
    saveSettings(settings, localStorage);
    const ledgers = createLedgerVaults({ nodeId, transportFor: () => provider });
    const stop = ledgers.start();
    const adapter = createIndexVaultAdapter(ledgers.publishMigratedScopes);
    const index = createVault({ adapter, transport: provider });
    stops.push(() => { index.dispose(); stop(); });
    return { ledgers, index, adapter };
  }

  function enter(id: string) {
    const time = new Date().toISOString();
    upsertEntry({ id, description: id, date: time.slice(0, 10), lines: [], source: "manual", createdAt: time, updatedAt: time });
  }

  vi.useFakeTimers({ toFake: ["Date"] });
  const now = Date.now();
  try {
    const owner = open("owner");
    const fastClockBook = getActiveBook();
    const unaffected = createBook("Club", "circle");
    setActiveBook(unaffected.id);
    enter("normal-entry");
    const normalScope = owner.ledgers.manager.get(unaffected.roomId)!;
    await normalScope.saveNow();
    expect(normalScope.getView()).toMatchObject({ status: "saved", lastSeq: 1 });
    setActiveBook(fastClockBook.id);
    await owner.ledgers.manager.get(fastClockBook.roomId)!.saveNow();
    await owner.index.saveNow();
    expect(owner.index.getView()).toMatchObject({ status: "saved", lastSeq: 1 });

    // Only a child revision advances while the system clock is wrong.
    vi.setSystemTime(now + FUTURE_WINDOW + 60_000);
    enter("fast-clock-entry");
    vi.setSystemTime(now);
    const payload = await owner.adapter.snapshot();
    expect(payload.records.find(record => record.id === fastClockBook.id)?.updatedAt).toBeLessThan(now + FUTURE_WINDOW);
    expect(payload.records.some(record => record.id === "fast-clock-entry")).toBe(false);
    await owner.index.saveNow();
    expect(owner.index.getView()).toMatchObject({ status: "saved", lastSeq: 2 });
    stops.pop()!();

    const fresh = open("fresh-device");
    await fresh.index.restoreNow();
    const recovered = loadBooks().find(book => book.roomId === unaffected.roomId);
    if (recovered) {
      setActiveBook(recovered.id);
      await fresh.ledgers.manager.get(recovered.roomId)!.restoreNow();
    }
    const { status, error } = fresh.index.getView();
    expect(loadEntries().map(entry => entry.id), `Personal restore ended as ${status} (${error ?? "no error"})`).toEqual(["normal-entry"]);
  } finally {
    for (const stop of stops.reverse()) stop();
    localStorage.clear();
    vi.useRealTimers();
  }
}, 10_000);
