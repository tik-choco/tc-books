import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createVault, defaultSettings, deriveEscrowKeys, generateVaultCode, saveSettings } from "@tik-choco/mistvault";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import { getActiveBook, loadEntries, upsertEntry } from "../store";
import { createIndexVaultAdapter } from "./indexAdapter";
import { updateScopeInfo } from "./indexMetadata";
import { createLedgerVaults } from "./scopeManager";

vi.mock("../ledgerNetwork", () => ({ isWriter: () => true, broadcastVaultCfg() {}, setVaultCfgHandler() {} }));

const settings = { ...defaultSettings(), code: generateVaultCode(), mode: "custom", room: "personal" } as const;
const stops: Array<() => void> = [];
function closeDevice() {
  while (stops.length) stops.pop()!();
  localStorage.clear();
}
beforeEach(closeDevice);
afterEach(closeDevice);

function providers() {
  const personal = new MemoryProvider(), first = new MemoryProvider(), second = new MemoryProvider();
  function open(nodeId: string) {
    saveSettings(settings, localStorage);
    const ledgers = createLedgerVaults({ nodeId, transportFor: room => room === "first" ? first : room === "second" ? second : personal });
    stops.push(ledgers.start());
    const adapter = createIndexVaultAdapter(ledgers.publishMigratedScopes, ledgers.readPreviousIndex);
    const index = createVault({ adapter, transport: personal });
    stops.push(index.dispose);
    return { index, adapter, ledgers };
  }
  return { personal, first, second, open };
}

function enter(id: string) {
  const time = new Date().toISOString();
  upsertEntry({ id, description: id, date: time.slice(0, 10), lines: [], source: "manual", createdAt: time, updatedAt: time });
}

it("keeps a newer source recoverable when the destination restores an older head or rejects a save", async () => {
  const { first, open } = providers();
  const { adapter, ledgers } = open("owner");
  const book = getActiveBook();
  const vault = ledgers.manager.get(book.roomId)!;
  const slot = (await deriveEscrowKeys("tc-books", book.roomId)).slot;
  vault.configure("custom", "first");
  enter("old");
  await vault.saveNow();
  vault.configure("custom", "second");
  for (const id of ["one", "two", "three"]) {
    enter(id);
    await vault.saveNow();
  }
  const record = (state: Awaited<ReturnType<typeof adapter.snapshot>>) => state.records.find(r => r.id === book.id);
  const source = await adapter.snapshot();
  expect(record(source)).toMatchObject({ cfg: { room: "second" }, checkpointSeq: 3 });
  vault.configure("custom", "first");
  await vault.restoreNow();
  expect(vault.getView()).toMatchObject({ status: "restored", lastSeq: 1 });
  first.quota.add(slot);
  await vault.saveNow();
  expect(vault.getView().status).toBe("error");
  expect(record(await adapter.snapshot())).toEqual(record(source));
  first.quota.clear();
  await vault.saveNow();
  expect(vault.getView()).toMatchObject({ status: "saved", lastSeq: 2 });
  expect(record(await adapter.snapshot())).toEqual(record(source));
  enter("new-at-destination");
  await vault.saveNow();
  const destination = await adapter.snapshot();
  for (const merged of [destination, adapter.merge(source, destination), adapter.merge(destination, source)]) {
    expect(record(merged)).toMatchObject({ cfg: { room: "first" }, checkpointSeq: 3 });
  }
});

it("copies a referenced ledger before switching providers on a device that has only downloaded its index", async () => {
  const { personal, second, open } = providers();
  const original = open("owner");
  const book = getActiveBook();
  const source = original.ledgers.manager.get(book.roomId)!;
  source.configure("custom", "first");
  enter("existing");
  await source.saveNow();
  await original.index.saveNow();
  closeDevice();

  saveSettings(settings, localStorage);
  const index = createVault({ adapter: createIndexVaultAdapter(async () => {}), transport: personal });
  stops.push(index.dispose);
  await index.restoreNow();
  expect(getActiveBook().roomId).toBe(book.roomId);
  expect(loadEntries()).toEqual([]);
  index.dispose();
  const device = open("new-device");
  const vault = device.ledgers.manager.get(book.roomId)!;
  vault.configure("custom", "second");
  enter("local");
  await vault.saveNow();
  expect(second.heads.get((await deriveEscrowKeys("tc-books", book.roomId)).slot)?.seq).toBe(1);
  expect(loadEntries().map(e => e.id).sort()).toEqual(["existing", "local"]);
  await device.index.saveNow();
  closeDevice();

  const fresh = open("reader");
  await fresh.index.restoreNow();
  const restored = fresh.ledgers.manager.get(book.roomId)!;
  await restored.restoreNow();
  expect(restored.getView().room).toBe("second");
  expect(loadEntries().map(e => e.id).sort()).toEqual(["existing", "local"]);
}, 10_000);

it("recovers the published provider when an older installation kept only a ledger-wide sequence", async () => {
  const { open } = providers();
  const { adapter, index, ledgers } = open("owner");
  const book = getActiveBook();
  const vault = ledgers.manager.get(book.roomId)!;
  vault.configure("custom", "first");
  enter("dues");
  await vault.saveNow();
  await index.saveNow();
  vault.configure("custom", "second");
  updateScopeInfo(book.roomId, info => {
    info.checkpointSeq = 1;
    delete info.checkpoint;
  });
  expect((await adapter.snapshot()).records.find(r => r.id === book.id)).toMatchObject({ cfg: { room: "first" }, checkpointSeq: 1 });
  await vault.saveNow();
  expect((await adapter.snapshot()).records.find(r => r.id === book.id)).toMatchObject({ cfg: { room: "second" }, checkpointSeq: 1 });
});
