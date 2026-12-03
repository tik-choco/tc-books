import { expect, it, vi } from "vitest";
import { createVault, defaultSettings, deriveEscrowKeys, generateVaultCode, saveSettings } from "@tik-choco/mistvault";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import { getActiveBook, loadEntries, setActiveBook, upsertEntry } from "../store";
import { createIndexVaultAdapter } from "./indexAdapter";
import { createLedgerVaults } from "./scopeManager";

vi.mock("../ledgerNetwork", () => ({ isWriter: () => true, broadcastVaultCfg() {}, setVaultCfgHandler() {} }));

it.each(["stamped", "unstamped"])("recovers the newer entry from a %s index after a stale device switches providers", async format => {
  const personal = new MemoryProvider(), source = new MemoryProvider(), destination = new MemoryProvider();
  const settings = { ...defaultSettings(), code: generateVaultCode(), mode: "custom", room: "personal" } as const;
  const stops: Array<() => void> = [];
  const close = () => {
    while (stops.length) stops.pop()!();
    localStorage.clear();
  };
  const disk = () => Object.entries(localStorage).filter(([, value]) => typeof value === "string");
  function open(nodeId: string, persisted: [string, string][] = [], writeOlderIndex = false) {
    for (const [key, value] of persisted) localStorage.setItem(key, value);
    saveSettings(settings, localStorage);
    const ledgers = createLedgerVaults({ nodeId, transportFor: room =>
      room === "source" ? source : room === "destination" ? destination : personal });
    const adapter = createIndexVaultAdapter(ledgers.publishMigratedScopes, ledgers.readPreviousIndex, ledgers.readCheckpoint);
    stops.push(ledgers.start());
    const index = createVault({ transport: personal, adapter: writeOlderIndex ? { ...adapter, async snapshot() {
      const state = await adapter.snapshot();
      for (const record of state.records) delete record.checkpointAt;
      return state;
    } } : adapter });
    stops.push(index.dispose);
    return { index, ledgers };
  }
  function enter(id: string) {
    const time = new Date().toISOString();
    upsertEntry({ id, description: id, date: time.slice(0, 10), lines: [], source: "manual", createdAt: time, updatedAt: time });
  }

  close();
  try {
    const owner = open("owner");
    const book = getActiveBook();
    const slot = (await deriveEscrowKeys("tc-books", book.roomId)).slot;
    const personalSlot = (await deriveEscrowKeys("tc-books", settings.code)).slot;
    const scope = owner.ledgers.manager.get(book.roomId)!;
    expect(scope.configure("custom", "source")).toBe(true);
    enter("initial-entry");
    await scope.saveNow();
    await owner.index.saveNow();
    expect(source.heads.get(slot)?.seq).toBe(1);
    expect(personal.heads.get(personalSlot)?.seq).toBe(1);
    const ownerDisk = disk();
    close();

    const linked = open("linked");
    await linked.index.restoreNow();
    await linked.ledgers.manager.get(book.roomId)!.restoreNow();
    setActiveBook(book.id);
    expect(loadEntries().map(entry => entry.id)).toEqual(["initial-entry"]);
    const linkedDisk = disk();
    close();

    const writer = open("owner", ownerDisk, format === "unstamped");
    enter("newer-backed-up-entry");
    await writer.ledgers.manager.get(book.roomId)!.saveNow();
    await writer.index.saveNow();
    expect(source.heads.get(slot)?.seq).toBe(2);
    expect(personal.heads.get(personalSlot)?.seq).toBe(2);
    close();

    // The linked device can reach the new provider while the source and
    // personal providers are offline. Its baseline predates the second entry.
    source.online = false;
    personal.online = false;
    const stale = open("linked", linkedDisk);
    const staleScope = stale.ledgers.manager.get(book.roomId)!;
    expect(staleScope.configure("custom", "destination")).toBe(true);
    await staleScope.saveNow();
    for (let seq = 2; seq <= 3; seq++) {
      staleScope.changed();
      await staleScope.saveNow();
    }
    expect(destination.heads.get(slot)?.seq).toBe(3);
    destination.quota.add(slot);
    setActiveBook(book.id);
    enter("unpublished-entry");
    source.online = true;
    personal.online = true;
    personal.advertise();
    await stale.index.restoreNow();
    await stale.index.saveNow();
    close();

    const fresh = open("fresh");
    await fresh.index.restoreNow();
    const recovered = fresh.ledgers.manager.get(book.roomId)!;
    await recovered.restoreNow();
    setActiveBook(book.id);
    expect(recovered.getView().status).toBe("restored");
    expect(loadEntries().map(entry => entry.id).sort(), `Personal restore opened ${recovered.getView().room}`).toEqual([
      "initial-entry", "newer-backed-up-entry",
    ]);
  } finally {
    close();
  }
}, 10_000);
