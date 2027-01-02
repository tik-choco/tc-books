import { files } from "../../testing/opfs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createVault, EscrowClient, defaultSettings, deriveEscrowKeys, generateVaultCode, loadAppState, saveAppState, saveSettings } from "@tik-choco/mistvault";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import type { JournalEntry, ReceiptDraft } from "../../types";
import { bookInviteUrl, parseHash } from "../hashRoute";
import * as store from "../store";
import { createVaultAdapter, LEGACY_VAULT_SCHEMA } from "./adapter";
import { createIndexVaultAdapter, INDEX_VAULT_SCHEMA } from "./indexAdapter";
import { updateScopeInfo } from "./indexMetadata";
import { createLedgerSyncStore, createScopeVaultAdapter } from "./ledger";
import { createLedgerVaults } from "./scopeManager";

const mocks = vi.hoisted(() => ({
  blobs: new Map<string, Uint8Array>(),
  handlers: new Map<string, import("../ledgerSync").VaultCfgHandler>(),
  broadcast: vi.fn(),
  isWriter: vi.fn(() => true),
}));
vi.mock("../mistClient", () => ({
  storageAdd: async (bytes: Uint8Array) => {
    const cid = `cid-${mocks.blobs.size + 1}`;
    mocks.blobs.set(cid, bytes.slice());
    return cid;
  },
  storageGet: async (cid: string) => {
    const bytes = mocks.blobs.get(cid);
    if (!bytes) throw new Error("missing image");
    return bytes.slice();
  },
}));
vi.mock("../ledgerNetwork", () => ({
  broadcastVaultCfg: mocks.broadcast,
  isWriter: mocks.isWriter,
  setVaultCfgHandler: (room: string, handler: import("../ledgerSync").VaultCfgHandler | null) => {
    if (handler) mocks.handlers.set(room, handler);
    else mocks.handlers.delete(room);
  },
}));

const date = "2026-01-01T00:00:00.000Z";
const entry = (id: string, description = id): JournalEntry => ({
  id, description, date: "2026-01-01", source: "manual", lines: [], createdAt: date, updatedAt: date,
});
const draft: ReceiptDraft = {
  id: "draft", stage: "preview", imageName: "receipt.png", imageDataUrl: "data:image/png;base64,YWJj",
  form: null, createdAt: date, updatedAt: date,
};
const opts = { timeout: 8000, interval: 20 };
const stop: Array<() => void> = [];
beforeEach(() => {
  localStorage.clear();
  mocks.blobs.clear();
  files().clear();
  mocks.handlers.clear();
  mocks.broadcast.mockClear();
  mocks.isWriter.mockReturnValue(true);
});
afterEach(() => { for (const dispose of stop.splice(0).reverse()) dispose(); });

function startScopes(transportFor: (room: string) => MemoryProvider, nodeId = "local") {
  const scopes = createLedgerVaults({ nodeId, transportFor, storage: localStorage });
  stop.push(scopes.start());
  return scopes;
}

it.each(["off", "error", "noProvider", "unsupported schema"] as const)(
  "starts and saves a local ledger with the personal index in state %s", async state => {
    const personal = new MemoryProvider();
    const ledgerProvider = new MemoryProvider();
    const settings = { ...defaultSettings(), code: generateVaultCode(), mode: "custom", room: "personal" } as const;
    saveSettings(state === "off" ? { ...settings, mode: "off", room: "" } : settings, localStorage);
    const adapter = createIndexVaultAdapter(async () => { throw new Error("Unexpected index migration"); });
    if (state === "error" || state === "unsupported schema") {
      const schema = state === "unsupported schema" ? "tc-books/vault/3" : adapter.schema;
      const writer = createVault({ adapter: { ...adapter, schema }, transport: personal });
      try {
        await writer.saveNow();
        expect(writer.getView().status).toBe("saved");
      } finally { writer.dispose(); }
      localStorage.clear();
      saveSettings(settings, localStorage);
    }
    if (state === "error") personal.storageGet.mockRejectedValue(new Error("Personal backup download failed"));
    if (state === "noProvider") {
      personal.online = false;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      stop.push(() => vi.useRealTimers());
    }
    const index = createVault({ adapter, transport: personal });
    stop.push(index.dispose);
    if (state === "noProvider") {
      await vi.waitFor(() => expect(personal.join).toHaveBeenCalledWith(settings.room));
      await vi.advanceTimersByTimeAsync(20_000);
    } else if (state !== "off") {
      await index.restoreNow();
    }
    const status = state === "unsupported schema" ? "error" : state;
    expect(index.getView().status, index.getView().error).toBe(status);
    if (state === "error") expect(index.getView().error).toBe("Personal backup download failed");
    if (state === "unsupported schema") expect(index.getView().error).toBe("Unsupported vault schema");

    const book = store.createBook("Local ledger", "circle");
    store.setActiveBook(book.id);
    store.upsertEntry(entry("local-edit"));
    updateScopeInfo(book.roomId, info => { info.config = { mode: "custom", room: "ledger-provider", rev: 1, by: "local" }; });
    const scopes = startScopes(room => room === "ledger-provider" ? ledgerProvider : personal);
    const ledger = scopes.manager.get(book.roomId)!;
    await ledger.saveNow();
    expect(ledger.getView()).toMatchObject({ status: "saved", lastSeq: 1, room: "ledger-provider" });
    const { slot } = await deriveEscrowKeys("tc-books", book.roomId);
    expect(ledgerProvider.heads.get(slot)?.schema).toBe("tc-books/ledger-vault/1");
    expect(index.getView().lastSeq).toBe(0);
  }, 10_000,
);

it("restores an offline owner's custom invite on the joiner's next device using only the personal index", async () => {
  const personal = new MemoryProvider();
  const ledgerProvider = new MemoryProvider();
  const settings = { ...defaultSettings(), code: generateVaultCode(), mode: "custom", room: "personal" } as const;
  const customRoom = "owner-provider";
  const transportFor = (room: string) => room === customRoom ? ledgerProvider : personal;
  const book = store.createBook("Club", "circle");
  store.setActiveBook(book.id);
  store.upsertEntry(entry("club-dues"));
  const owner = startScopes(transportFor, "owner");
  const original = owner.manager.get(book.roomId)!;
  original.configure("custom", customRoom);
  await original.saveNow();
  expect(original.getView().status).toBe("saved");
  const invite = new URL(bookInviteUrl(book.roomId, original.getView().config));
  expect(new URLSearchParams(invite.hash.slice(1)).get("mistl")).toBe(`c:${customRoom}`);
  stop.pop()!();

  localStorage.clear();
  saveSettings(settings, localStorage);
  const joiner = startScopes(transportFor, "joiner");
  const adapter = createIndexVaultAdapter(joiner.publishMigratedScopes);
  const joinerIndex = createVault({ adapter, transport: personal });
  stop.push(joinerIndex.dispose);
  const route = parseHash(invite.hash);
  const joined = joiner.join(route.book!, "Invited ledger", route.vaultSetting)!;
  await joiner.manager.get(joined.roomId)!.restoreNow();
  expect(store.loadEntries().map(item => item.id)).toEqual(["club-dues"]);
  await joinerIndex.saveNow();
  expect(joinerIndex.getView().status).toBe("saved");
  stop.pop()!();
  stop.pop()!();

  localStorage.clear();
  saveSettings(settings, localStorage);
  const fresh = startScopes(transportFor, "fresh");
  expect(fresh.manager.get(book.roomId)).toBeUndefined();
  const freshAdapter = createIndexVaultAdapter(fresh.publishMigratedScopes);
  const freshIndex = createVault({ adapter: freshAdapter, transport: personal });
  stop.push(freshIndex.dispose);
  await freshIndex.restoreNow();
  const restored = fresh.manager.get(book.roomId)!;
  expect(restored.getView().config).toEqual({ mode: "custom", room: customRoom, rev: 0, by: "" });
  await restored.restoreNow();
  expect(restored.getView()).toMatchObject({ status: "restored", room: customRoom });
  expect(store.loadEntries().map(item => item.id)).toEqual(["club-dues"]);
  const checkpoint = await freshAdapter.snapshot();
  const record = checkpoint.records.find(record => record.id === joined.id)!;
  expect(record.hint).toEqual({ mode: "custom", room: customRoom, verified: true, at: expect.any(Number) });
  expect(record.cfg).toBeUndefined();
  expect(checkpoint.records.some(record => record.id === "club-dues")).toBe(false);
}, 10_000);

it("round-trips a ledger across different local book IDs with its parts and a winning tombstone", async () => {
  const original = store.createBook("Circle", "circle");
  store.setActiveBook(original.id);
  store.upsertEntry(entry("kept"));
  store.upsertEntry(entry("deleted"));
  store.saveReceiptIssuerName("Circle issuer");
  await store.upsertReceiptDraft(draft);
  const source = createScopeVaultAdapter(original.id, original.roomId);
  const older = await source.snapshot();
  store.deleteEntry("deleted");
  const latest = source.parse(JSON.parse(JSON.stringify(await source.snapshot())));
  expect(source.merge(latest, older)).toEqual(source.merge(older, latest));
  expect(latest.records.every(record => record.bookId === "ledger" || record.kind === "book")).toBe(true);
  expect(latest.records.find(record => record.kind === "book")!.value).not.toHaveProperty("roomId");
  const parts = source.parts!.list(latest);
  expect(parts).toEqual([{ id: expect.stringMatching(/^f:/), size: 3 }]);
  const bytes = (await source.parts!.read(parts[0].id))!;

  localStorage.clear();
  const destination = store.joinBookByRoomId(original.roomId, "Joined")!;
  const target = createScopeVaultAdapter(destination.id, destination.roomId);
  await target.apply(latest);
  await target.apply(older);
  await target.parts!.write(parts[0].id, bytes);
  expect(await target.snapshot()).toEqual(latest);
  expect(store.loadBooks().find(book => book.id === destination.id)).toMatchObject({ name: "Circle", kind: "circle", shared: true });
  expect(store.loadEntries().map(item => item.id)).toEqual(["kept"]);
  expect(store.loadReceiptIssuerName()).toBe("Circle issuer");
  expect(await store.loadReceiptDrafts()).toMatchObject([{ imageDataUrl: draft.imageDataUrl }]);
});

it("isolates ledger vault writes, edits and configurations in a common provider room", async () => {
  const provider = new MemoryProvider();
  saveSettings({ ...defaultSettings(), code: generateVaultCode(), mode: "custom", room: "personal" }, localStorage);
  const left = store.getActiveBook();
  const right = store.createBook("Right", "business");
  const scopes = startScopes(() => provider);
  const a = scopes.manager.get(left.roomId)!;
  const b = scopes.manager.get(right.roomId)!;
  expect(a.getView().config.by).toBe("");
  await vi.waitFor(() => expect(scopes.manager.rooms()).toEqual(["personal"]), opts);
  expect(mocks.handlers.get(left.roomId)?.current()).toMatchObject({ mode: "custom", room: "personal", by: "local" });
  expect(a.configure("custom", "personal")).toBe(false);
  expect(mocks.broadcast).toHaveBeenCalledWith(left.roomId, a.getView().config);
  expect(mocks.handlers.get(right.roomId)?.receive({ mode: "off", room: "", rev: 2, by: "remote" }, "remote")).toBe(true);
  expect(b.getView().config.mode).toBe("off");
  const index = createIndexVaultAdapter(scopes.publishMigratedScopes);
  expect((await index.snapshot()).records.find(record => record.id === right.id)).toBeUndefined();
  b.configure("custom", "personal");

  store.upsertEntry(entry("only-left"));
  store.setActiveBook(right.id);
  store.upsertEntry(entry("only-right"));
  await Promise.all([a.saveNow(), b.saveNow()]);
  expect(a.getView().status).toBe("saved");
  expect(b.getView().status).toBe("saved");
  expect((await index.snapshot()).records.find(record => record.id === right.id)?.cfg).toEqual(b.getView().config);
  expect([...provider.heads.values()].filter(head => head.schema === "tc-books/ledger-vault/1")).toHaveLength(2);

  const leftAdapter = createScopeVaultAdapter(left.id, left.roomId);
  const rightChanges = vi.fn();
  stop.push(createScopeVaultAdapter(right.id, right.roomId).subscribe(rightChanges));
  const remote = await leftAdapter.snapshot();
  const record = remote.records.find(record => record.id === "only-left")!;
  record.updatedAt++;
  record.value = entry("only-left", "Changed by a live peer");
  // Scope and realtime share the same apply path and emit the same store change.
  await createLedgerSyncStore(left.id, left.roomId).apply({ state: remote, cids: new Map() });
  await a.saveNow();
  expect(a.getView().lastSeq).toBe(2);
  expect(b.getView().lastSeq).toBe(1);
  expect(rightChanges).not.toHaveBeenCalled();
  expect(store.loadEntries().map(item => item.id)).toEqual(["only-right"]);
}, 10000);

it("restores a signed v1 checkpoint with parts into scoped backups, then restores those scopes from a v2 index", async () => {
  const provider = new MemoryProvider();
  const code = generateVaultCode();
  const settings = { ...defaultSettings(), code, mode: "custom", room: "personal" } as const;
  saveSettings(settings, localStorage);
  const originalDefault = store.getActiveBook();
  store.upsertEntry(entry("default-entry"));
  const book = store.createBook("Legacy ledger", "circle");
  const retired = store.createBook("Retired ledger", "business");
  store.deleteBook(retired.id);
  store.setActiveBook(book.id);
  store.upsertEntry(entry("legacy"));
  const legacyDraft = { ...draft, imageDataUrl: "data:image/png;base64,dGVzdA==" };
  await store.upsertReceiptDraft(legacyDraft);
  const oldAdapter = createVaultAdapter();
  const old = createVault({
    adapter: { ...oldAdapter, async snapshot() {
      const state = await oldAdapter.snapshot();
      for (const record of state.records) {
        if (record.kind !== "book" || typeof record.value !== "object") continue;
        if ("roomId" in record.value) delete record.value.roomId;
        if ("shared" in record.value) delete record.value.shared;
      }
      const deletion = state.tombstones.find(record => record.kind === "book" && record.id === retired.id)!;
      state.records.push({ kind: "entry", bookId: retired.id, id: "offline-edit", updatedAt: deletion.deletedAt + 1, value: entry("offline-edit") });
      return state;
    } },
    transport: provider,
  });
  stop.push(old.dispose);
  await old.saveNow();
  expect(old.getView().status, old.getView().error).toBe("saved");
  const watermark = loadAppState("tc-books", localStorage);
  expect([...provider.heads.values()].map(head => head.schema)).toContain(LEGACY_VAULT_SCHEMA);
  old.dispose();

  localStorage.clear();
  mocks.blobs.clear();
  files().clear();
  saveSettings(settings, localStorage);
  saveAppState("tc-books", watermark, localStorage);
  const scopes = startScopes(() => provider);
  const index = createIndexVaultAdapter(scopes.publishMigratedScopes);
  const migration = createVault({ adapter: index, transport: provider });
  stop.push(migration.dispose);
  mocks.isWriter.mockReturnValue(false);
  await migration.restoreNow();
  expect(migration.getView().error).toBeUndefined();
  const pending = await index.snapshot();
  expect(pending.records.some(r => r.id === "legacy")).toBe(true);
  expect(index.parts!.list(pending)).toHaveLength(1);
  expect([...provider.heads.values()].map(head => head.schema)).toContain(LEGACY_VAULT_SCHEMA);
  expect(store.loadEntries().map(item => item.id)).toEqual(["legacy"]);
  await migration.saveNow();
  expect(migration.getView()).toMatchObject({ status: "saved", lastSeq: 2 });
  const reader = new EscrowClient(provider, settings.room);
  try {
    expect(await reader.waitForProvider(1000)).toBe(true);
    const saved = await reader.fetchLatest("tc-books", code);
    expect(saved?.head.schema).toBe(INDEX_VAULT_SCHEMA);
    const carried = index.parse(JSON.parse(new TextDecoder().decode(saved!.plaintext)), saved!.head.schema);
    expect(carried.records.some(r => r.id === "legacy")).toBe(true);
    expect(index.parts!.list(carried)).toHaveLength(1);
  } finally { reader.dispose(); }
  mocks.isWriter.mockReturnValue(true);
  // A scope ACK dirties the personal index. Flush the compacted index.
  await index.snapshot();
  await migration.saveNow();
  expect(migration.getView(), migration.getView().error).toMatchObject({ status: "saved", lastSeq: 3 });
  const restored = store.loadBooks().find(candidate => candidate.id === book.id)!;
  expect(restored.roomId).toMatch(/^[a-f0-9]{32}$/);
  expect(store.loadEntries().map(item => item.id)).toEqual(["legacy"]);
  expect(await store.loadReceiptDrafts()).toMatchObject([{ imageDataUrl: legacyDraft.imageDataUrl }]);
  const restoredDefault = store.loadBooks().find(item => item.id === originalDefault.id)!;
  const recovered = store.loadBooks().find(item => item.id === retired.id)!;
  expect(restoredDefault.createdAt).toBe(originalDefault.createdAt);
  const snapshot = await index.snapshot();
  expect(snapshot.v).toBe(2);
  expect(snapshot.records.map(record => record.kind).sort()).toEqual(["active", "book", "book", "book"]);
  expect([...provider.heads.values()].map(head => head.schema)).toContain(INDEX_VAULT_SCHEMA);
  stop.pop()!();
  stop.pop()!();

  localStorage.clear();
  mocks.blobs.clear();
  files().clear();
  saveSettings(settings, localStorage);
  const fresh = startScopes(() => provider);
  const controller = createVault({ adapter: createIndexVaultAdapter(fresh.publishMigratedScopes), transport: provider });
  stop.push(controller.dispose);
  await controller.restoreNow();
  expect(fresh.manager.get(restored.roomId)).toBeDefined();
  await vi.waitFor(() => expect(store.loadEntries().map(item => item.id)).toEqual(["legacy"]), opts);
  await vi.waitFor(async () => expect(await store.loadReceiptDrafts()).toMatchObject([{ imageDataUrl: legacyDraft.imageDataUrl }]), opts);
  expect(fresh.manager.get(restoredDefault.roomId)).toBeDefined();
  store.setActiveBook(restoredDefault.id);
  await vi.waitFor(() => expect(store.loadEntries().map(item => item.id)).toEqual(["default-entry"]), opts);
  expect(fresh.manager.get(recovered.roomId)).toBeDefined();
  store.setActiveBook(recovered.id);
  await vi.waitFor(() => expect(store.loadEntries().map(item => item.id)).toEqual(["offline-edit"]), opts);
}, 15000);

it("adopts an invite setting and keeps an existing authored setting", () => {
  const provider = new MemoryProvider();
  const scopes = startScopes(() => provider);
  const link = bookInviteUrl("shared-room", { mode: "custom", room: "provider.room/branch" });
  expect(parseHash(new URL(link).hash)).toEqual({ tab: null, book: "shared-room", vaultSetting: { mode: "custom", room: "provider.room/branch" } });
  const route = parseHash(new URL(link).hash);
  scopes.join(route.book!, "Joined", route.vaultSetting);
  const vault = scopes.manager.get(route.book!)!;
  expect(vault.getView().config).toEqual({ mode: "custom", room: "provider.room/branch", rev: 0, by: "" });
  expect(mocks.handlers.get(route.book!)?.current()).toBeNull();
  expect(mocks.broadcast.mock.calls.some(([room]) => room === route.book)).toBe(false);
  expect(mocks.handlers.get(route.book!)?.receive({ mode: "off", room: "", rev: 1, by: "owner" }, "owner")).toBe(true);
  expect(new URL(bookInviteUrl(route.book!, vault.getView().config)).hash).toContain("mistl=off");
  expect(new URL(bookInviteUrl(route.book!, { mode: "auto", room: "" })).hash).toBe("#book=shared-room&mistl=auto");
  scopes.join(route.book!, "Joined", route.vaultSetting);
  expect(vault.getView().config.mode).toBe("off");
});

it("rotates sharing, saves the replacement scope and deletes its own old head", async () => {
  const provider = new MemoryProvider();
  saveSettings({ ...defaultSettings(), code: generateVaultCode(), mode: "custom", room: "personal" }, localStorage);
  const scopes = startScopes(() => provider);
  store.upsertEntry(entry("retained"));
  const id = store.getActiveBookId();
  store.setBookSharing(id, true);
  const old = store.getActiveBook();
  await scopes.manager.get(old.roomId)!.saveNow();
  const key = await deriveEscrowKeys("tc-books", old.roomId);
  expect(provider.heads.has(key.slot)).toBe(true);
  expect(scopes.stopSharing(old)).toBe(true);
  const replacement = store.getActiveBook();
  expect(replacement.roomId).not.toBe(old.roomId);
  expect(replacement.shared).toBe(false);
  expect(scopes.manager.get(old.roomId)).toBeUndefined();
  const vault = scopes.manager.get(replacement.roomId)!;
  await vault.saveNow();
  expect(vault.getView().status).toBe("saved");
  expect(store.loadEntries().map(item => item.id)).toEqual(["retained"]);
  expect(provider.heads.has(key.slot)).toBe(true);
  const index = createVault({ adapter: createIndexVaultAdapter(scopes.publishMigratedScopes), transport: provider });
  stop.push(index.dispose);
  await index.saveNow();
  await vi.waitFor(() => expect(provider.tombstones.has(key.slot)).toBe(true), opts);
}, 10000);
