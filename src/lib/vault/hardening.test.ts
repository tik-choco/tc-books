import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, JournalEntry, ReceiptDraft } from "../../types";

const blobs = vi.hoisted(() => ({ values: new Map<string, Uint8Array>(), next: 0 }));
vi.mock("../mistClient", () => ({
  storageAdd: async (bytes: Uint8Array) => {
    const cid = `blob-${++blobs.next}`;
    blobs.values.set(cid, bytes.slice());
    return cid;
  },
  storageGet: async (cid: string) => {
    const bytes = blobs.values.get(cid);
    if (!bytes) throw new Error("missing image");
    return bytes.slice();
  },
}));

import * as store from "../store";
import { createVaultAdapter } from "./adapter";
import { FUTURE_WINDOW, METADATA_KEY, readMetadata, TOMBSTONE_AGE } from "./metadata";

const date = "2026-01-01T00:00:00.000Z";
const journalKey = "tc-books:journal-v1:default";
const accountKey = "tc-books:accounts-v1:default";
const entry = (id = "entry", description = "original"): JournalEntry => ({
  id, description, date: "2026-01-01", lines: [], source: "manual", createdAt: date, updatedAt: date,
});
const account: Account = { id: "account", code: "100", name: "original", type: "expense" };
const draft: ReceiptDraft = { id: "draft", stage: "preview", imageName: "receipt.png", imageDataUrl: "data:image/png;base64,YWJj", form: null, createdAt: date, updatedAt: date };
const saved = () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!).sort().map(key => [key, localStorage.getItem(key)!] as const);

function intercept(write: (key: string, value: string, target: Storage) => void) {
  const storage = localStorage;
  vi.stubGlobal("localStorage", new Proxy(storage, {
    get(target, property) {
      if (property === "setItem") return (key: string, value: string) => write(key, value, target);
      const result: unknown = Reflect.get(target, property, target);
      return typeof result === "function" ? result.bind(target) : result;
    },
  }));
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-14T00:00:00Z"));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it("persists one legacy baseline before merging and honors later embedded edits", async () => {
  store.loadBooks();
  localStorage.removeItem(METADATA_KEY);
  const later = Date.now() + 86400000;
  localStorage.setItem(journalKey, JSON.stringify({ v: 1, entries: [{ ...entry(), updatedAt: new Date(later).toISOString() }] }));
  localStorage.setItem(accountKey, JSON.stringify({ v: 1, accounts: [account] }));
  const adapter = createVaultAdapter();
  const baseline = JSON.parse(localStorage.getItem(METADATA_KEY)!).baseline;
  expect(baseline).toBe(Date.now());
  vi.advanceTimersByTime(1000);
  const state = await adapter.snapshot();
  expect(state.records.find(record => record.kind === "account")!.updatedAt).toBe(baseline);
  expect(state.records.find(record => record.kind === "entry")!.updatedAt).toBe(later);
  expect(JSON.parse(localStorage.getItem(METADATA_KEY)!).baseline).toBe(baseline);
  vi.setSystemTime(baseline - 1000);
  store.upsertCustomAccount({ ...account, name: "edited after clock rollback" });
  expect((await adapter.snapshot()).records.find(record => record.kind === "account")!.updatedAt).toBeGreaterThan(baseline);
});

it("rejects unsafe, negative and distant future revisions and embedded timestamps", async () => {
  store.upsertEntry(entry());
  const adapter = createVaultAdapter(), state = await adapter.snapshot();
  for (const time of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Date.now() + FUTURE_WINDOW + 1]) {
    const invalid = structuredClone(state);
    invalid.records[0].updatedAt = time;
    expect(() => adapter.parse(invalid)).toThrow();
    expect(() => adapter.parse({ v: 1, records: [], tombstones: [{ kind: "entry", bookId: "default", id: "deleted", deletedAt: time }] })).toThrow();
  }
  for (const updatedAt of ["invalid", "1969-12-31T23:59:59Z", new Date(Date.now() + FUTURE_WINDOW + 1).toISOString()]) {
    const invalid = structuredClone(state);
    (invalid.records.find(record => record.kind === "entry")!.value as JournalEntry).updatedAt = updatedAt;
    expect(() => adapter.parse(invalid)).toThrow();
  }
  const valid = structuredClone(state);
  valid.records[0].updatedAt = Date.now() + FUTURE_WINDOW;
  expect(adapter.parse(valid)).toEqual(valid);
});

it("advances a valid stored revision monotonically at the remote clock limit", async () => {
  store.upsertEntry(entry());
  const adapter = createVaultAdapter(), state = await adapter.snapshot();
  const record = state.records.find(item => item.kind === "entry")!;
  record.updatedAt = Date.now() + FUTURE_WINDOW;
  await adapter.apply(state);
  store.upsertEntry(entry("entry", "later edit"));
  expect(readMetadata().records.find(item => item.kind === "entry")!.updatedAt).toBe(record.updatedAt + 1);
  expect((await adapter.snapshot()).records.find(item => item.kind === "entry")!.updatedAt).toBe(record.updatedAt + 1);
});

it("keeps merge independent of the clock and prunes persisted tombstones only on snapshot", async () => {
  store.upsertEntry(entry());
  const adapter = createVaultAdapter(), live = await adapter.snapshot();
  store.deleteEntry("entry");
  const deleted = await adapter.snapshot(), expected = adapter.merge(live, deleted);
  vi.setSystemTime(new Date("2020-01-01T00:00:00Z"));
  expect(adapter.merge(live, deleted)).toEqual(expected);
  vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
  expect(adapter.merge(live, deleted)).toEqual(expected);
  expect(adapter.parse(deleted)).toEqual(deleted);
  expect(readMetadata().records.some(record => record.deleted)).toBe(true);
  expect((await adapter.snapshot()).tombstones).toEqual([]);
  expect(readMetadata().records.some(record => record.deleted)).toBe(false);
  expect(TOMBSTONE_AGE).toBe(90 * 86400000);
});

it("does not prune local tombstones while applying an incoming checkpoint", async () => {
  store.upsertEntry(entry());
  store.deleteEntry("entry");
  const adapter = createVaultAdapter();
  const tombstone = readMetadata().records.find(record => record.deleted)!;
  vi.advanceTimersByTime(TOMBSTONE_AGE + 1000);
  await adapter.apply({ v: 1, records: [], tombstones: [] });
  expect(readMetadata().records).toContainEqual(tombstone);
});

describe("per-record restore checks", () => {
  it.each([false, true])("preserves a concurrent edit or deletion while applying its sibling (delete=%s)", async remove => {
    store.upsertEntry(entry());
    store.upsertEntry(entry("sibling"));
    const adapter = createVaultAdapter(), incoming = await adapter.snapshot();
    const sibling = incoming.records.find(record => record.id === "sibling")!;
    (sibling.value as JournalEntry).description = "remote sibling";
    sibling.updatedAt += 100;
    let injected = false;
    intercept((key, value, target) => {
      if (key === "tc-books:books-v1" && !injected) {
        injected = true;
        vi.advanceTimersByTime(1000);
        if (remove) store.deleteEntry("entry");
        else store.upsertEntry(entry("entry", "concurrent edit"));
      }
      target.setItem(key, value);
    });
    await adapter.apply(incoming);
    expect(injected).toBe(true);
    expect(store.loadEntries().find(item => item.id === "sibling")!.description).toBe("remote sibling");
    if (remove) {
      expect(store.loadEntries().some(item => item.id === "entry")).toBe(false);
      expect((await adapter.snapshot()).tombstones).toContainEqual(expect.objectContaining({ kind: "entry", id: "entry" }));
    } else expect(store.loadEntries().find(item => item.id === "entry")!.description).toBe("concurrent edit");
  });
});

it("retries a failed rollback key after reversing the other restore writes", async () => {
  store.upsertEntry(entry());
  store.upsertCustomAccount(account);
  const adapter = createVaultAdapter(), incoming = await adapter.snapshot();
  const before = saved(), oldEntry = localStorage.getItem(journalKey)!;
  for (const record of incoming.records) {
    if (record.kind === "entry") (record.value as JournalEntry).description = "remote changed entry";
    if (record.kind === "account") (record.value as Account).name = "remote changed account";
    record.updatedAt += 1000;
  }
  let failed = false, rollbackAttempts = 0;
  intercept((key, value, target) => {
    if (key === METADATA_KEY && !failed) { failed = true; throw new DOMException("quota", "QuotaExceededError"); }
    if (failed && key === journalKey && value === oldEntry && ++rollbackAttempts === 1) throw new DOMException("quota", "QuotaExceededError");
    target.setItem(key, value);
  });
  await expect(adapter.apply(incoming)).rejects.toThrow("quota");
  expect(rollbackAttempts).toBe(2);
  expect(saved()).toEqual(before);
});

it("restores a local deletion and its revisions when tombstone persistence fails", async () => {
  store.upsertEntry(entry());
  const adapter = createVaultAdapter();
  await adapter.snapshot();
  const before = saved(), oldEntry = localStorage.getItem(journalKey)!;
  let failed = false, rollbackAttempts = 0;
  intercept((key, value, target) => {
    if (key === METADATA_KEY && !failed) { failed = true; throw new DOMException("quota", "QuotaExceededError"); }
    if (failed && key === journalKey && value === oldEntry && ++rollbackAttempts === 1) throw new DOMException("quota", "QuotaExceededError");
    target.setItem(key, value);
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  store.deleteEntry("entry");
  expect(rollbackAttempts).toBe(2);
  expect(saved()).toEqual(before);
  expect(store.loadEntries()).toHaveLength(1);
});

it("preserves deleted-book tombstones while making surviving contents exportable", async () => {
  const book = store.createBook("Business", "business");
  store.setActiveBook(book.id);
  store.upsertEntry(entry());
  const adapter = createVaultAdapter(), live = await adapter.snapshot();
  vi.advanceTimersByTime(1000);
  store.deleteBook(book.id);
  const deleted = await adapter.snapshot();
  const remoteEntry = live.records.find(record => record.kind === "entry")!;
  remoteEntry.updatedAt = Date.now() + 1000;
  await adapter.apply(adapter.merge(deleted, live));
  const state = await adapter.snapshot();
  expect(state.tombstones).toContainEqual(deleted.tombstones.find(record => record.kind === "book")!);
  expect(store.loadMultiBookBundle().books.find(item => item.book.id === book.id)!.entries).toHaveLength(1);
});

it("stores missing image references until verified parts arrive and refreshes the UI", async () => {
  await store.upsertReceiptDraft(draft);
  const adapter = createVaultAdapter(), state = await adapter.snapshot();
  const part = adapter.parts!.list(state)[0], bytes = (await adapter.parts!.read(part.id))!;
  localStorage.clear();
  await adapter.apply(state);
  expect(await adapter.parts!.has(part.id)).toBe(false);
  expect(await store.loadReceiptDrafts()).toEqual([]);
  expect(adapter.parts!.list(await adapter.snapshot())).toEqual([part]);
  await expect(adapter.parts!.write(part.id, new Uint8Array([0]))).rejects.toThrow("Invalid");
  const ui = vi.fn(), changes = vi.fn();
  const stopUi = store.subscribeBooks(ui), stopChanges = adapter.subscribe(changes);
  await adapter.parts!.write(part.id, bytes);
  expect(ui).toHaveBeenCalledTimes(1);
  expect(changes).not.toHaveBeenCalled();
  expect((await store.loadReceiptDrafts())[0].imageDataUrl).toBe(draft.imageDataUrl);
  stopUi(); stopChanges();
});

it("can snapshot accounting data when the image cache has no quota", async () => {
  await store.upsertReceiptDraft(draft);
  const adapter = createVaultAdapter();
  intercept((key, value, target) => {
    if (key.startsWith("tc-books:vault-part-v1:")) throw new DOMException("quota", "QuotaExceededError");
    target.setItem(key, value);
  });
  const state = await adapter.snapshot(), parts = adapter.parts!.list(state);
  expect(parts).toHaveLength(1);
  expect(await adapter.parts!.read(parts[0].id)).toEqual(new Uint8Array([97, 98, 99]));
  expect(JSON.stringify(state)).not.toContain("data:image");
});
