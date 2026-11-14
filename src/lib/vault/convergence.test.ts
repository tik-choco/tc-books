import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { JournalEntry, ReceiptDraft } from "../../types";

const blobs = vi.hoisted(() => ({
  values: new Map<string, Uint8Array>(),
  pause: null as null | (() => Promise<void>),
}));
vi.mock("../mistClient", () => ({
  storageAdd: async (bytes: Uint8Array) => {
    await blobs.pause?.();
    const cid = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
    blobs.values.set(cid, bytes.slice());
    return cid;
  },
  storageGet: async (cid: string) => {
    const bytes = blobs.values.get(cid);
    if (!bytes) throw new Error("local image was evicted");
    return bytes.slice();
  },
}));

import * as store from "../store";
import { createVaultAdapter } from "./adapter";

const date = "2026-11-01T00:00:00.000Z";
const entry = (description: string): JournalEntry => ({
  id: "entry", date: "2026-11-01", description, lines: [], source: "manual",
  createdAt: date, updatedAt: date,
});
const draft = (id: string): ReceiptDraft => ({
  id, stage: "preview", imageName: `${id}.png`,
  imageDataUrl: `data:image/png;base64,${btoa(id)}`, form: null,
  createdAt: date, updatedAt: date,
});

beforeEach(() => {
  localStorage.clear();
  blobs.values.clear();
  blobs.pause = null;
});
afterEach(() => { blobs.pause = null; vi.restoreAllMocks(); });

it("keeps accounting data and an already known image reference snapshotable after image eviction", async () => {
  store.upsertEntry(entry("before eviction"));
  await store.upsertReceiptDraft(draft("evicted-save"));
  const adapter = createVaultAdapter();
  const saved = await adapter.snapshot();
  const parts = adapter.parts!.list(saved);
  expect(parts).toHaveLength(1);
  blobs.values.clear();
  store.upsertEntry(entry("journal edit after eviction"));

  await expect(adapter.snapshot()).resolves.toMatchObject({
    records: expect.arrayContaining([
      expect.objectContaining({ kind: "entry", value: expect.objectContaining({ description: "journal edit after eviction" }) }),
      expect.objectContaining({ kind: "draft", value: expect.objectContaining({ imagePart: parts[0].id }) }),
    ]),
  });
});

it("can apply a valid remote checkpoint when a local receipt image has been evicted", async () => {
  store.upsertEntry(entry("local"));
  await store.upsertReceiptDraft(draft("evicted-restore"));
  const adapter = createVaultAdapter();
  const remote = await adapter.snapshot();
  const record = remote.records.find(record => record.kind === "entry")!;
  record.updatedAt += 1000;
  (record.value as JournalEntry).description = "remote newer entry";
  blobs.values.clear();

  await expect(adapter.apply(remote)).resolves.toBeUndefined();
  expect(store.loadEntries()[0].description).toBe("remote newer entry");
});

it("does not let an in-flight legacy image migration erase a completed restore", async () => {
  const bookId = store.getActiveBookId();
  const key = `tc-books:receipt-drafts-v1:${bookId}`;
  const legacy = draft("legacy-migration");
  localStorage.setItem(key, JSON.stringify({ v: 1, drafts: [legacy] }));
  const adapter = createVaultAdapter();
  const remote = await adapter.snapshot();
  const old = remote.records.find(record => record.kind === "draft")!;
  remote.records.push({
    ...structuredClone(old), id: "restored-draft", updatedAt: old.updatedAt + 1000,
    value: { ...structuredClone(old.value as ReceiptDraft), id: "restored-draft", imageName: "restored.png" },
  });

  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const uploading = new Promise<void>(resolve => { started = resolve; });
  let first = true;
  blobs.pause = async () => {
    if (!first) return;
    first = false;
    started();
    await waiting;
  };
  const loading = store.loadReceiptDrafts();
  await uploading;
  try {
    await adapter.apply(remote);
    expect(JSON.parse(localStorage.getItem(key)!).drafts.map((item: ReceiptDraft) => item.id)).toContain("restored-draft");
  } finally {
    release();
    await loading;
  }

  expect(JSON.parse(localStorage.getItem(key)!).drafts.map((item: ReceiptDraft) => item.id)).toContain("restored-draft");
});

it("notifies the vault when an unchanged legacy draft is migrated", async () => {
  const bookId = store.getActiveBookId();
  const key = `tc-books:receipt-drafts-v1:${bookId}`;
  const legacy = draft("migration-notification");
  localStorage.setItem(key, JSON.stringify({ v: 1, drafts: [legacy] }));
  const adapter = createVaultAdapter();
  const changed = vi.fn();
  const unsubscribe = adapter.subscribe(changed);
  try {
    expect(await store.loadReceiptDrafts()).toEqual([legacy]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem(key)!).drafts[0]).toMatchObject({ imageCid: expect.any(String) });
    await store.loadReceiptDrafts();
    expect(changed).toHaveBeenCalledTimes(1);
  } finally { unsubscribe(); }
});

it.each(["edit", "delete", "insert"])("preserves a concurrent %s while migrating a legacy image", async action => {
  const bookId = store.getActiveBookId();
  const key = `tc-books:receipt-drafts-v1:${bookId}`;
  const legacy = draft(`migration-${action}`);
  localStorage.setItem(key, JSON.stringify({ v: 1, drafts: [legacy] }));
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const uploading = new Promise<void>(resolve => { started = resolve; });
  blobs.pause = async () => { started(); await waiting; };
  const loading = store.loadReceiptDrafts();
  await uploading;
  const current = action === "delete" ? [] : action === "edit"
    ? [{ ...legacy, imageName: "edited.png" }]
    : [legacy, draft("concurrent-insert")];
  localStorage.setItem(key, JSON.stringify({ v: 1, drafts: current }));
  release();
  expect(await loading).toEqual(current);
  expect(JSON.parse(localStorage.getItem(key)!).drafts.map((item: ReceiptDraft) => item.id)).toEqual(current.map(item => item.id));
});

it("can still load a CID image if its vault cache reference is missing", async () => {
  const local = draft("cid-fallback");
  await store.upsertReceiptDraft(local);
  const adapter = createVaultAdapter();
  const state = await adapter.snapshot();
  const part = adapter.parts!.list(state)[0];
  localStorage.removeItem(`tc-books:vault-part-v1:${part.id}`);
  expect(await store.loadReceiptDrafts()).toEqual([local]);
});

it("retains a known part through draft edits and a new adapter after image eviction", async () => {
  const local = draft("edited-evicted");
  await store.upsertReceiptDraft(local);
  const adapter = createVaultAdapter();
  const saved = await adapter.snapshot();
  const parts = adapter.parts!.list(saved);
  const edited = { ...local, imageName: "renamed.png" };
  await store.upsertReceiptDraft(edited);
  blobs.values.clear();
  const reopened = createVaultAdapter();
  const state = await reopened.snapshot();
  expect(reopened.parts!.list(state)).toEqual(parts);
  expect(state.records.find(record => record.kind === "draft")!.value).toMatchObject({ imageName: edited.imageName, imagePart: parts[0].id });
});
