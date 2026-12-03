import { expect, it, vi } from "vitest";
import { createVault, defaultSettings, deriveEscrowKeys, generateVaultCode, saveSettings } from "@tik-choco/mistvault";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import type { Book } from "../../types";
import { getActiveBook, loadEntries, setActiveBook, upsertEntry } from "../store";
import { createVaultAdapter, LEGACY_VAULT_SCHEMA } from "./adapter";
import { createIndexVaultAdapter } from "./indexAdapter";
import { createLedgerVaults } from "./scopeManager";

vi.mock("../ledgerNetwork", () => ({ isWriter: () => true, broadcastVaultCfg() {}, setVaultCfgHandler() {} }));

it("retains v1 entries when linking to an already-backed-up ledger whose next checkpoint is rejected", async () => {
  const personal = new MemoryProvider(), scoped = new MemoryProvider();
  const settings = { ...defaultSettings(), code: generateVaultCode(), mode: "custom", room: "personal" } as const;
  const stops: Array<() => void> = [];
  const close = () => {
    while (stops.length) stops.pop()!();
    localStorage.clear();
  };
  function open(nodeId: string) {
    const ledgers = createLedgerVaults({ nodeId, transportFor: room => room === "scoped" ? scoped : personal });
    const adapter = createIndexVaultAdapter(ledgers.publishMigratedScopes, ledgers.readPreviousIndex);
    stops.push(ledgers.start());
    const index = createVault({ adapter, transport: personal });
    stops.push(index.dispose);
    return { index, ledgers };
  }
  function enter(id: string) {
    const time = new Date().toISOString();
    upsertEntry({ id, description: id, date: time.slice(0, 10), lines: [], source: "manual", createdAt: time, updatedAt: time });
  }

  close();
  try {
    saveSettings(settings, localStorage);
    enter("v1-entry");
    const legacy = createVaultAdapter();
    const v1 = createVault({ transport: personal, adapter: { ...legacy, async snapshot() {
      const state = await legacy.snapshot();
      for (const record of state.records) {
        if (record.kind !== "book") continue;
        const { id, name, kind, createdAt } = record.value as Book;
        record.value = { id, name, kind, createdAt };
      }
      return state;
    } } });
    stops.push(v1.dispose);
    await v1.saveNow();
    const personalSlot = (await deriveEscrowKeys("tc-books", settings.code)).slot;
    expect(personal.heads.get(personalSlot)?.schema).toBe(LEGACY_VAULT_SCHEMA);
    close();

    const owner = open("owner");
    const book = getActiveBook();
    const ledger = owner.ledgers.manager.get(book.roomId)!;
    expect(ledger.configure("custom", "scoped")).toBe(true);
    enter("local-entry");
    await ledger.saveNow();
    expect(ledger.getView().status).toBe("saved");
    const scopedSlot = (await deriveEscrowKeys("tc-books", book.roomId)).slot;
    expect(scoped.heads.get(scopedSlot)?.seq).toBe(1);
    scoped.quota.add(scopedSlot);

    saveSettings(settings, localStorage);
    await vi.waitFor(() => expect(owner.index.getView().status).toBe("restored"));
    expect(loadEntries().map(entry => entry.id).sort()).toEqual(["local-entry", "v1-entry"]);
    await owner.index.saveNow();
    const publishedSchema = personal.heads.get(personalSlot)?.schema;
    expect(scoped.heads.get(scopedSlot)?.seq).toBe(1);
    close();

    saveSettings(settings, localStorage);
    const fresh = open("fresh");
    await fresh.index.restoreNow();
    await fresh.ledgers.manager.get(book.roomId)!.restoreNow();
    setActiveBook(book.id);
    expect(loadEntries().map(entry => entry.id).sort(), `Restored from ${publishedSchema}`).toEqual(["local-entry", "v1-entry"]);
  } finally {
    close();
  }
}, 10_000);

it("keeps an import in the index when an in-flight ledger save acknowledges its earlier snapshot", async () => {
  localStorage.clear();
  const provider = new MemoryProvider();
  const index = createIndexVaultAdapter(async () => {});
  const ledgers = createLedgerVaults({ nodeId: "owner", transportFor: () => provider });
  const stop = ledgers.start();
  try {
    const book = getActiveBook();
    const scope = ledgers.manager.get(book.roomId)!;
    scope.configure("custom", "scoped");
    await scope.saveNow();
    const incoming = await createVaultAdapter().snapshot();
    const time = new Date().toISOString();
    incoming.records.push({ kind: "entry", id: "imported", bookId: book.id, updatedAt: Date.parse(time),
      value: { id: "imported", description: "Dues", date: time.slice(0, 10), lines: [], source: "manual", createdAt: time, updatedAt: time } });
    provider.beforePut = async () => {
      provider.beforePut = undefined;
      await index.apply(index.parse(incoming));
    };
    scope.changed();
    await scope.saveNow();
    expect(scope.getView()).toMatchObject({ status: "saved", lastSeq: 2 });
    expect(ledgers.canRemove(book.roomId)).toBe(false);
    expect((await index.snapshot()).records.some(r => r.id === "imported")).toBe(true);

    await scope.saveNow();
    expect(scope.getView()).toMatchObject({ status: "saved", lastSeq: 3 });
    expect(ledgers.canRemove(book.roomId)).toBe(true);
    expect((await index.snapshot()).records.some(r => r.id === "imported")).toBe(false);
  } finally {
    stop();
    localStorage.clear();
  }
});
