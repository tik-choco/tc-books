import { deleteLegacyReceipt, putLegacyReceipt } from "../../testing/legacyReceipts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, IssuedReceipt, JournalEntry, ReceiptDraft } from "../../types";

const blobs = vi.hoisted(() => ({ values: new Map<string, Uint8Array>(), next: 0, pause: null as null | (() => Promise<void>) }));
vi.mock("../mistClient", () => ({
  storageAdd: async (bytes: Uint8Array) => {
    if (blobs.pause) await blobs.pause();
    const cid = `cid-${++blobs.next}`;
    blobs.values.set(cid, bytes.slice());
    return cid;
  },
  storageGet: async (cid: string) => {
    const bytes = blobs.values.get(cid);
    if (!bytes) throw new Error("missing image");
    return bytes.slice();
  },
}));

import {
  createBook, deleteBook, deleteCustomAccount, deleteEntry, deleteReceiptDraft,
  getActiveBookId, loadBooks, loadCustomAccounts, loadEntries, loadLegacyReceipts, loadReceiptDrafts,
  loadReceiptIssuerName, renameBook, saveReceiptIssuerName, setActiveBook, subscribeBooks,
  updateBookKind, upsertCustomAccount, upsertEntry, upsertReceiptDraft,
} from "../store";
import { createVaultAdapter } from "./adapter";
import type { VaultRecord, VaultState } from "./adapter";
import { METADATA_KEY, TOMBSTONE_AGE } from "./metadata";

const date = "2026-01-01T00:00:00.000Z";
const entry = (id = "entry", description = "Lunch"): JournalEntry => ({
  id, date: "2026-01-01", description, lines: [{ accountId: "cash", debit: 100, credit: 0 }],
  source: "manual", createdAt: date, updatedAt: date,
});
const account = (id = "account", name = "Food"): Account => ({ id, code: "101", name, type: "expense", isCustom: true });
const receipt = (id = "receipt"): IssuedReceipt => ({
  id, issueNo: 1, amount: 100, payerName: "Customer", issueDate: "2026-01-01", note: "Goods", issuerName: "Shop", createdAt: date,
});
const draft = (id = "draft", payload = "image"): ReceiptDraft => ({
  id, stage: "result", imageName: "receipt.png", imageDataUrl: `data:image/png;base64,${btoa(payload)}`,
  form: { date: "2026-01-01", vendor: "Shop", amount: "100", categoryId: "food", methodId: "cash", memo: "" },
  createdAt: date, updatedAt: date,
});
const getRecord = (state: VaultState, kind: string, id: string): VaultRecord | undefined => state.records.find(record => record.kind === kind && record.id === id);

it("keeps the app available when vault metadata cannot be initialized", async () => {
  const storage = localStorage;
  vi.stubGlobal("localStorage", new Proxy(storage, {
    get(target, property) {
      if (property === "setItem") return (key: string, value: string) => {
        if (key === METADATA_KEY) throw new Error("quota");
        target.setItem(key, value);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }));
  const adapter = createVaultAdapter();
  await expect(adapter.snapshot()).rejects.toThrow("quota");
});

function saveStorage(): [string, string][] {
  return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!).map(key => [key, localStorage.getItem(key)!]);
}

function restoreStorage(saved: [string, string][]): void {
  localStorage.clear();
  for (const [key, value] of saved) localStorage.setItem(key, value);
}

beforeEach(() => {
  localStorage.clear();
  blobs.pause = null;
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-14T00:00:00.000Z"));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); blobs.pause = null; });

function failMetadataWrite(failAt: number): void {
  const storage = localStorage;
  let count = 0;
  vi.stubGlobal("localStorage", new Proxy(storage, {
    get(target, property) {
      if (property === "setItem") return (key: string, value: string) => {
        if (key === METADATA_KEY && ++count === failAt) throw new Error("quota");
        target.setItem(key, value);
      };
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }));
}

describe("books vault adapter", () => {
  it("round-trips all books and receipt images through the real stores", async () => {
    const adapter = createVaultAdapter();
    renameBook("default", "Personal");
    upsertEntry(entry());
    upsertCustomAccount(account());
    putLegacyReceipt(receipt());
    saveReceiptIssuerName("First issuer");
    await upsertReceiptDraft(draft());
    const other = createBook("Circle", "circle");
    setActiveBook(other.id);
    upsertEntry(entry("other-entry", "Travel"));
    upsertCustomAccount(account("other-account", "Travel"));
    putLegacyReceipt(receipt("other-receipt"));
    saveReceiptIssuerName("Second issuer");
    await upsertReceiptDraft(draft("other-draft", "other-image"));

    const original = await adapter.snapshot();
    const parsed = adapter.parse(JSON.parse(JSON.stringify(original)));
    expect(adapter.parts!.list(parsed)).toHaveLength(2);
    expect(getRecord(parsed, "draft", "draft")?.value).toMatchObject({ imagePart: expect.stringMatching(/^f:[a-f0-9]{64}$/) });
    const parts = await Promise.all(adapter.parts!.list(parsed).map(async part => ({ ...part, bytes: (await adapter.parts!.read(part.id))! })));
    localStorage.clear();
    localStorage.setItem("tc-vault:settings-v1", "keep-secret");
    const localChanges = vi.fn(), uiChanges = vi.fn();
    const unsubscribe = adapter.subscribe(localChanges), unsubscribeUi = subscribeBooks(uiChanges);
    await adapter.apply(parsed);
    expect(localChanges).not.toHaveBeenCalled();
    expect(uiChanges).toHaveBeenCalledTimes(1);
    expect(await adapter.snapshot()).toEqual(original);
    expect(await loadReceiptDrafts()).toEqual([]);
    for (const part of parts) await adapter.parts!.write(part.id, part.bytes);
    expect(localStorage.getItem("tc-vault:settings-v1")).toBe("keep-secret");
    expect(getActiveBookId()).toBe(other.id);
    expect(loadBooks().map(book => book.name).sort()).toEqual(["Circle", "Personal"]);
    expect(loadEntries().map(item => item.id)).toEqual(["other-entry"]);
    expect(loadCustomAccounts().map(item => item.id)).toEqual(["other-account"]);
    expect(loadLegacyReceipts().map(item => item.id)).toEqual(["other-receipt"]);
    expect(loadReceiptIssuerName()).toBe("Second issuer");
    expect((await loadReceiptDrafts())[0].imageDataUrl).toBe(draft("other-draft", "other-image").imageDataUrl);
    setActiveBook("default");
    expect(loadReceiptIssuerName()).toBe("First issuer");
    expect((await loadReceiptDrafts())[0].imageDataUrl).toBe(draft().imageDataUrl);
    expect(localChanges).toHaveBeenCalled();
    unsubscribe(); unsubscribeUi();
  });

  it("merges disjoint edits commutatively and is idempotent", async () => {
    const adapter = createVaultAdapter();
    upsertEntry(entry());
    const baseline = saveStorage();
    vi.advanceTimersByTime(1000);
    upsertEntry(entry("left", "Left"));
    upsertCustomAccount(account("left-account"));
    const left = await adapter.snapshot();
    restoreStorage(baseline);
    vi.advanceTimersByTime(1000);
    upsertEntry(entry("right", "Right"));
    saveReceiptIssuerName("Right issuer");
    const right = await adapter.snapshot();
    const merged = adapter.merge(left, right);
    expect(adapter.merge(right, left)).toEqual(merged);
    expect(adapter.merge(merged, merged)).toEqual(merged);
    expect(merged.records.filter(item => item.kind === "entry").map(item => item.id).sort()).toEqual(["entry", "left", "right"]);
    expect(getRecord(merged, "account", "left-account")).toBeDefined();
    expect(getRecord(merged, "issuer", "issuer")?.value).toBe("Right issuer");
    await adapter.apply(merged);
    expect(await adapter.snapshot()).toEqual(merged);
  });

  it("uses per-record revisions for changes without embedded timestamps and resolves equal times deterministically", async () => {
    const adapter = createVaultAdapter();
    upsertCustomAccount(account());
    saveReceiptIssuerName("Original");
    const baseline = saveStorage();
    vi.advanceTimersByTime(1000);
    upsertCustomAccount(account("account", "Older"));
    saveReceiptIssuerName("Older issuer");
    const older = await adapter.snapshot();
    restoreStorage(baseline);
    vi.advanceTimersByTime(1000);
    upsertCustomAccount(account("account", "Newer"));
    saveReceiptIssuerName("Newer issuer");
    const newer = await adapter.snapshot();
    const merged = adapter.merge(older, newer);
    expect(getRecord(merged, "account", "account")?.value).toMatchObject({ name: "Newer" });
    expect(getRecord(merged, "issuer", "issuer")?.value).toBe("Newer issuer");
    const tied = structuredClone(older);
    getRecord(tied, "account", "account")!.updatedAt = getRecord(newer, "account", "account")!.updatedAt;
    expect(adapter.merge(tied, newer)).toEqual(adapter.merge(newer, tied));
  });

  it("records deletions and prevents stale entries, accounts, receipts and drafts from returning", async () => {
    const adapter = createVaultAdapter();
    upsertEntry(entry()); upsertCustomAccount(account()); putLegacyReceipt(receipt());
    await upsertReceiptDraft(draft());
    const stale = await adapter.snapshot();
    vi.advanceTimersByTime(1000);
    deleteEntry("entry"); deleteCustomAccount("account"); deleteLegacyReceipt("receipt"); await deleteReceiptDraft("draft");
    const deleted = await adapter.snapshot();
    expect(deleted.tombstones.map(item => item.kind).sort()).toEqual(["account", "draft", "entry", "receipt"]);
    const merged = adapter.merge(stale, deleted);
    for (const kind of ["entry", "account", "receipt", "draft"]) expect(merged.records.some(item => item.kind === kind)).toBe(false);
    await adapter.apply(merged);
    expect(await adapter.snapshot()).toEqual(merged);
    expect(adapter.merge(await adapter.snapshot(), stale)).toEqual(merged);
  });

  it("lets a deletion win an equal-time conflict and advances past legacy future timestamps", async () => {
    const adapter = createVaultAdapter();
    const future = "2027-01-01T00:00:00.000Z";
    localStorage.setItem("tc-books:journal-v1", JSON.stringify({ v: 1, entries: [{ ...entry("entry", "Old"), updatedAt: future }] }));
    const old = await adapter.snapshot();
    upsertEntry(entry("entry", "Edited"));
    const edited = await adapter.snapshot();
    expect(getRecord(edited, "entry", "entry")!.updatedAt).toBeGreaterThan(getRecord(old, "entry", "entry")!.updatedAt);
    expect(getRecord(adapter.merge(old, edited), "entry", "entry")?.value).toMatchObject({ description: "Edited" });
    deleteEntry("entry");
    const deleted = await adapter.snapshot();
    const tied = structuredClone(edited);
    getRecord(tied, "entry", "entry")!.updatedAt = deleted.tombstones.find(item => item.id === "entry")!.deletedAt;
    expect(getRecord(adapter.merge(tied, deleted), "entry", "entry")).toBeUndefined();
    expect(adapter.merge(tied, deleted)).toEqual(adapter.merge(deleted, tied));
  });

  it("tombstones a deleted book and its records while retaining newer independent edits", async () => {
    const adapter = createVaultAdapter();
    const book = createBook("Other", "business");
    setActiveBook(book.id);
    upsertEntry(entry("inside"));
    upsertCustomAccount(account("inside-account"));
    saveReceiptIssuerName("Inside");
    const baseline = saveStorage();
    const stale = await adapter.snapshot();
    vi.advanceTimersByTime(1000);
    deleteBook(book.id);
    const deleted = await adapter.snapshot();
    expect(deleted.tombstones).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "book", id: book.id }),
      expect.objectContaining({ kind: "entry", bookId: book.id, id: "inside" }),
      expect.objectContaining({ kind: "account", bookId: book.id, id: "inside-account" }),
      expect.objectContaining({ kind: "issuer", bookId: book.id }),
    ]));
    expect(adapter.merge(deleted, stale).records.some(item => item.bookId === book.id || (item.kind === "book" && item.id === book.id))).toBe(false);
    restoreStorage(baseline);
    vi.advanceTimersByTime(1000);
    upsertEntry(entry("inside", "Newer offline edit"));
    const edited = await adapter.snapshot();
    const merged = adapter.merge(deleted, edited);
    expect(getRecord(merged, "entry", "inside")?.value).toMatchObject({ description: "Newer offline edit" });
    await adapter.apply(merged);
    expect((await adapter.snapshot()).records).toContainEqual(expect.objectContaining({ kind: "entry", bookId: book.id, id: "inside" }));
    expect(loadBooks().some(item => item.id === book.id)).toBe(true);
    setActiveBook(book.id);
    expect(loadEntries()[0].description).toBe("Newer offline edit");
  });

  it("creates a usable book when concurrent deletions remove every registered book", async () => {
    const adapter = createVaultAdapter();
    const other = createBook("Other", "circle");
    const baseline = saveStorage();
    vi.advanceTimersByTime(1000);
    deleteBook("default");
    const left = await adapter.snapshot();
    restoreStorage(baseline);
    vi.advanceTimersByTime(1000);
    deleteBook(other.id);
    const right = await adapter.snapshot();
    const merged = adapter.merge(left, right);
    expect(merged.records.some(item => item.kind === "book")).toBe(false);
    await adapter.apply(merged);
    const books = loadBooks();
    expect(books).toHaveLength(1);
    expect(books[0].id).not.toBe("default");
    expect(books[0].id).not.toBe(other.id);
    const restored = await adapter.snapshot();
    expect(restored.tombstones.filter(item => item.kind === "book")).toHaveLength(2);
    expect(getActiveBookId()).toBe(books[0].id);
  });

  it("ages out tombstones after 90 days and accepts a later recreation", async () => {
    const adapter = createVaultAdapter();
    upsertEntry(entry());
    deleteEntry("entry");
    const deleted = await adapter.snapshot();
    expect(deleted.tombstones).toHaveLength(1);
    vi.advanceTimersByTime(TOMBSTONE_AGE + 100);
    expect(adapter.merge(deleted, deleted)).toEqual(deleted);
    expect((await adapter.snapshot()).tombstones).toEqual([]);
    expect(adapter.parse(deleted).tombstones).toEqual(deleted.tombstones);
    upsertEntry(entry("entry", "Recreated"));
    expect(getRecord(adapter.merge(deleted, await adapter.snapshot()), "entry", "entry")?.value).toMatchObject({ description: "Recreated" });
  });

  it("loads and tracks pre-registry data without changing its on-disk format", async () => {
    localStorage.setItem("tc-books:journal-v1", JSON.stringify({ v: 1, entries: [entry("legacy")] }));
    localStorage.setItem("tc-books:accounts-v1", JSON.stringify({ v: 1, accounts: [account("legacy-account")] }));
    localStorage.setItem("tc-books:receipt-drafts-v1", JSON.stringify({ v: 1, drafts: [draft("legacy-draft", "legacy")] }));
    const adapter = createVaultAdapter();
    const legacy = await adapter.snapshot();
    expect(getRecord(legacy, "entry", "legacy")).toBeDefined();
    expect(getRecord(legacy, "account", "legacy-account")).toBeDefined();
    const legacyImage = getRecord(legacy, "draft", "legacy-draft")!.value as { imagePart: string };
    expect(new TextDecoder().decode((await adapter.parts!.read(legacyImage.imagePart))!)).toBe("legacy");
    expect((await loadReceiptDrafts())[0].imageDataUrl).toBe(draft("legacy-draft", "legacy").imageDataUrl);
    expect(JSON.parse(localStorage.getItem("tc-books:journal-v1:default")!).v).toBe(1);
    deleteEntry("legacy");
    const deleted = await adapter.snapshot();
    expect(adapter.merge(legacy, deleted).tombstones).toContainEqual(expect.objectContaining({ kind: "entry", id: "legacy" }));
  });

  it("keeps a record if its deletion revision cannot be saved", async () => {
    const adapter = createVaultAdapter();
    upsertEntry(entry());
    const before = await adapter.snapshot();
    failMetadataWrite(1);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    deleteEntry("entry");
    expect(loadEntries()).toHaveLength(1);
    expect(await adapter.snapshot()).toEqual(before);
  });

  it("rolls back a book deletion if a child tombstone cannot be saved", async () => {
    const adapter = createVaultAdapter();
    const book = createBook("Other", "circle");
    setActiveBook(book.id);
    upsertEntry(entry());
    const before = await adapter.snapshot();
    failMetadataWrite(3);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    deleteBook(book.id);
    expect(loadBooks().some(item => item.id === book.id)).toBe(true);
    expect(loadEntries()).toHaveLength(1);
    expect(await adapter.snapshot()).toEqual(before);
  });

  it("rejects invalid, oversized, duplicate and secret-bearing input", async () => {
    const adapter = createVaultAdapter();
    upsertEntry(entry());
    await upsertReceiptDraft(draft());
    const state = await adapter.snapshot();
    const invalid: unknown[] = [null, {}, { ...state, secret: "x" }, { ...state, v: 2 },
      { ...state, records: [...state.records, state.records[0]] },
      { ...state, tombstones: [{ kind: "entry", bookId: "default", id: "entry", deletedAt: -1 }] },
      { ...state, records: [{ ...state.records[0], updatedAt: Infinity }] },
      { ...state, records: new Array(100001).fill(null) },
    ];
    const badEntry = structuredClone(state);
    Object.assign(getRecord(badEntry, "entry", "entry")!.value, { apiKey: "secret" });
    invalid.push(badEntry);
    const badImage = structuredClone(state);
    (getRecord(badImage, "draft", "draft")!.value as ReceiptDraft).imageDataUrl = "data:image/png;base64,!!";
    invalid.push(badImage);
    const huge = structuredClone(state);
    (getRecord(huge, "entry", "entry")!.value as JournalEntry).description = "a".repeat(65537);
    invalid.push(huge);
    for (const value of invalid) expect(() => adapter.parse(value)).toThrow();
  });

  it("never collects settings, secrets, backup pointers or foreign fields", async () => {
    localStorage.setItem("tc-vault:settings-v1", "vault-code-secret");
    localStorage.setItem("tc-shared-llm-config-v1", "llm-secret");
    localStorage.setItem("tc-books:settings-v1", "task-settings-secret");
    localStorage.setItem("tc-books:node-id", "node-secret");
    localStorage.setItem("tc-books:backup-publish-state-v1", "backup-secret");
    localStorage.setItem("tc-shared-books-backup-v1", "pointer-secret");
    localStorage.setItem("tc-books:theme", "theme-secret");
    localStorage.setItem("tc-books:onboarding-done", "onboarding-secret");
    upsertEntry(entry());
    const key = "tc-books:journal-v1:default";
    const stored = JSON.parse(localStorage.getItem(key)!);
    stored.entries[0].apiKey = "foreign-secret";
    localStorage.setItem(key, JSON.stringify(stored));
    const serialized = JSON.stringify(await createVaultAdapter().snapshot());
    for (const secret of ["vault-code-secret", "llm-secret", "task-settings-secret", "node-secret", "backup-secret", "pointer-secret", "theme-secret", "onboarding-secret", "foreign-secret", "apiKey"]) expect(serialized).not.toContain(secret);
  });

  it("reports a missing draft image instead of silently omitting it", async () => {
    const adapter = createVaultAdapter();
    loadBooks();
    localStorage.setItem("tc-books:receipt-drafts-v1:default", JSON.stringify({ v: 1, drafts: [{ ...draft(), imageDataUrl: undefined, imageCid: "missing", imageMime: "image/png" }] }));
    await expect(adapter.snapshot()).rejects.toThrow("image could not be read");
  });

  it("notifies for cross-tab local edits but ignores restore writes", () => {
    const adapter = createVaultAdapter(), callback = vi.fn();
    const unsubscribe = adapter.subscribe(callback);
    window.dispatchEvent(new StorageEvent("storage", { key: "tc-books:journal-v1:default", newValue: "{}" }));
    window.dispatchEvent(new StorageEvent("storage", { key: METADATA_KEY, newValue: JSON.stringify({ change: "restore" }) }));
    expect(callback).not.toHaveBeenCalled();
    window.dispatchEvent(new StorageEvent("storage", { key: METADATA_KEY, newValue: JSON.stringify({ change: "local" }) }));
    expect(callback).toHaveBeenCalledTimes(1);
    unsubscribe();
    window.dispatchEvent(new StorageEvent("storage", { key: METADATA_KEY, newValue: JSON.stringify({ change: "local" }) }));
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("keeps local edits made while a draft image is being restored", async () => {
    const adapter = createVaultAdapter();
    upsertEntry(entry());
    await upsertReceiptDraft(draft());
    const incoming = await adapter.snapshot();
    getRecord(incoming, "draft", "draft")!.value = draft();
    getRecord(incoming, "draft", "draft")!.updatedAt++;
    let release!: () => void, started!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const uploadStarted = new Promise<void>(resolve => { started = resolve; });
    let once = true;
    blobs.pause = () => {
      if (!once) return Promise.resolve();
      once = false;
      started();
      return waiting;
    };
    const applying = adapter.apply(incoming);
    await uploadStarted;
    vi.advanceTimersByTime(1000);
    upsertEntry(entry("entry", "Edited during restore"));
    release();
    await applying;
    expect(loadEntries()[0].description).toBe("Edited during restore");
  });

  it("leaves the stores intact if restoring an image fails", async () => {
    const adapter = createVaultAdapter();
    upsertEntry(entry());
    await upsertReceiptDraft(draft());
    const incoming = await adapter.snapshot();
    getRecord(incoming, "draft", "draft")!.value = draft();
    getRecord(incoming, "draft", "draft")!.updatedAt++;
    const before = saveStorage();
    blobs.pause = async () => { throw new Error("upload failed"); };
    await expect(adapter.apply(incoming)).rejects.toThrow("upload failed");
    expect(saveStorage()).toEqual(before);
  });

  it("rolls back restore writes if revision persistence fails", async () => {
    const adapter = createVaultAdapter();
    upsertEntry(entry());
    const before = saveStorage();
    vi.advanceTimersByTime(1000);
    upsertEntry(entry("entry", "Incoming"));
    const incoming = await adapter.snapshot();
    restoreStorage(before);
    const uiChanges = vi.fn();
    const unsubscribe = subscribeBooks(uiChanges);
    failMetadataWrite(1);
    await expect(adapter.apply(incoming)).rejects.toThrow("quota");
    expect(saveStorage()).toEqual(before);
    expect(loadEntries()[0].description).toBe("Lunch");
    expect(uiChanges).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("tracks book and account edits made before an adapter is created", async () => {
    const book = createBook("Original", "circle");
    renameBook(book.id, "Renamed");
    updateBookKind(book.id, "business");
    setActiveBook(book.id);
    upsertCustomAccount(account());
    deleteCustomAccount("account");
    const state = await createVaultAdapter().snapshot();
    expect(getRecord(state, "book", book.id)?.value).toMatchObject({ name: "Renamed", kind: "business" });
    expect(state.tombstones).toContainEqual(expect.objectContaining({ kind: "account", bookId: book.id, id: "account" }));
  });
});
