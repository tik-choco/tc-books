import { createDidIdentity, SHARED_IDENTITY_CID_KEY } from "@tik-choco/mistseed/identity";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { moveOldSharedIdentity, resolveSharedIdentity, SHARED_IDENTITY_KV_KEY, SHARED_IDENTITY_POINTER } from "./sharedIdentity";

const mist = vi.hoisted(() => ({
  storage_add: vi.fn(), storage_get: vi.fn(), storage_kv_get: vi.fn(), storage_kv_set: vi.fn(), init: vi.fn(),
}));
vi.mock("@tik-choco/mistlib-web", async importOriginal => ({
  ...await importOriginal<typeof import("@tik-choco/mistlib-web")>(), ...mist,
  MistNode: class { init = mist.init; onEvent() {} onMediaEvent() {} },
}));

const MIRROR = "tc-books-did-identity-v1";
const manifest = `bafyrei${"b".repeat(52)}`;
const chunk = `bafkrei${"a".repeat(52)}`;
const kv = new Map<string, Uint8Array>();
const files = new Map<string, Uint8Array>();
const removeEntry = vi.fn();
const listDatabases = vi.fn();
const getFileHandle = vi.fn();
const request = vi.fn();
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const stored = () => JSON.parse(new TextDecoder().decode(kv.get(SHARED_IDENTITY_KV_KEY)));
const pointer = () => localStorage.getItem(SHARED_IDENTITY_CID_KEY);
const mirror = () => JSON.parse(localStorage.getItem(MIRROR) ?? "null");

/** Stores `value` as an earlier version did: a manifest and its only chunk. */
function storeBlocks(value: unknown) {
  files.set(chunk, encode(value));
  files.set(manifest, new Uint8Array([0xa3, ...new TextEncoder().encode(`dnameitc-sharedfchunks;${chunk}`)]));
  localStorage.setItem(SHARED_IDENTITY_CID_KEY, manifest);
}

/** Everything that an unreadable store must leave as it was. */
const snapshot = () => ({ kv: new Map(kv), files: new Map(files), local: { ...localStorage } });

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  localStorage.clear();
  localStorage.setItem("tc-books:node-id", "dummy-node");
  kv.clear();
  files.clear();
  getFileHandle.mockImplementation(async (name: string) => {
    const content = files.get(name);
    if (!content) throw new DOMException("missing", "NotFoundError");
    return { getFile: async () => new File([content.slice()], name, { lastModified: 0 }) };
  });
  removeEntry.mockImplementation(async (name: string) => { files.delete(name); });
  const keys = async function* () { yield* [...files.keys()]; };
  const blocks = { keys, getFileHandle, removeEntry };
  const meta = { keys: async function* () {} };
  const root = { getDirectoryHandle: async (name: string) => name === "mistlib-meta" ? meta : blocks };
  listDatabases.mockResolvedValue([]);
  vi.stubGlobal("indexedDB", { databases: listDatabases });
  const queues = new Map<string, Promise<unknown>>();
  request.mockImplementation((name: string, _: LockOptions, run: () => Promise<unknown>) => {
    const next = (queues.get(name) ?? Promise.resolve()).then(run, run);
    queues.set(name, next);
    return next;
  });
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => root }, locks: { request } });
  mist.init.mockResolvedValue(undefined);
  mist.storage_kv_get.mockImplementation(async (key: string) => kv.get(key));
  mist.storage_kv_set.mockImplementation(async (key: string, bytes: Uint8Array) => { kv.set(key, bytes); });
});

afterEach(() => {
  // The key must never reach the storage that peers can read or be asked for.
  expect(mist.storage_add).not.toHaveBeenCalled();
  expect(mist.storage_get).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("keeps a new identity in the key-value store", async () => {
  const identity = await resolveSharedIdentity();
  expect(identity).toBeDefined();
  expect(stored()).toEqual(identity);
  expect(mirror()).toEqual(identity);
  expect(pointer()).toBe(SHARED_IDENTITY_POINTER);
});

it("creates only one identity when resolutions overlap", async () => {
  const [first, second] = await Promise.all([resolveSharedIdentity(), resolveSharedIdentity()]);
  expect(second).toEqual(first);
  expect(stored()).toEqual(first);
  expect(mist.storage_kv_set).toHaveBeenCalledOnce();
  expect(new Set(request.mock.calls.map(([name]) => name))).toEqual(new Set([SHARED_IDENTITY_KV_KEY, SHARED_IDENTITY_CID_KEY]));
});

it("shares the copy that another app left", async () => {
  const copy = await createDidIdentity();
  localStorage.setItem("tc-chat-did-identity-v1", JSON.stringify(copy));
  expect(await resolveSharedIdentity()).toEqual(copy);
  expect(stored()).toEqual(copy);
});

it("reads the record that another app stored behind the kv: pointer", async () => {
  const shared = await createDidIdentity();
  kv.set(SHARED_IDENTITY_KV_KEY, encode(shared));
  localStorage.setItem(SHARED_IDENTITY_CID_KEY, SHARED_IDENTITY_POINTER);
  expect(await resolveSharedIdentity()).toEqual(shared);
  expect(mist.storage_kv_set).not.toHaveBeenCalled();
});

it("moves an old record under the same DID and deletes its blocks, the chunk first", async () => {
  const old = await createDidIdentity();
  storeBlocks(old);
  localStorage.setItem(MIRROR, JSON.stringify(await createDidIdentity()));
  expect(await resolveSharedIdentity()).toEqual(old);
  expect(stored()).toEqual(old);
  expect(mirror()).toEqual(old);
  expect(pointer()).toBe(SHARED_IDENTITY_POINTER);
  expect(removeEntry.mock.calls).toEqual([[chunk], [manifest]]);
  expect(files.size).toBe(0);
});

it.each(["blocks", "copy"])("does not date an old key from the %s as new when its creation time is missing", async source => {
  const { createdAt: _createdAt, ...old } = await createDidIdentity();
  if (source === "blocks") storeBlocks(old);
  else localStorage.setItem("tc-chat-did-identity-v1", JSON.stringify(old));
  const expected = { ...old, createdAt: "1970-01-01T00:00:00.000Z" };
  expect(await resolveSharedIdentity()).toEqual(expected);
  expect(stored()).toEqual(expected);
  expect(mirror()).toEqual(expected);
});

it("signs with the new identity after the shared one was replaced and the page reloaded", async () => {
  const signerAfterLoad = async () => {
    vi.resetModules();
    return (await import("./receiptSigning")).receiptSigner();
  };
  const old = await resolveSharedIdentity();
  expect((await signerAfterLoad())?.did).toBe(old?.did);
  const replacement = await createDidIdentity();
  kv.set(SHARED_IDENTITY_KV_KEY, encode(replacement));
  expect((await signerAfterLoad())?.did).toBe(replacement.did);
  // This app's copy of the old key is gone too.
  expect(mirror()).toEqual(replacement);
});

it("moves an old record at startup, and creates nothing when there is none", async () => {
  await moveOldSharedIdentity();
  expect(kv.size).toBe(0);
  expect(pointer()).toBeNull();
  const old = await createDidIdentity();
  storeBlocks(old);
  await moveOldSharedIdentity();
  expect(stored()).toEqual(old);
  expect(files.size).toBe(0);
});

it.each(["cannot be written", "cannot be read back"])("keeps the old record when the copy %s", async reason => {
  const old = await createDidIdentity();
  storeBlocks(old);
  if (reason === "cannot be written") mist.storage_kv_set.mockRejectedValue(new Error("quota"));
  else mist.storage_kv_set.mockResolvedValue(undefined);
  expect(await resolveSharedIdentity()).toEqual(old);
  expect(pointer()).toBe(manifest);
  expect(files.size).toBe(2);
});

it("retries the deletion of the blocks on the next start", async () => {
  const old = await createDidIdentity();
  storeBlocks(old);
  removeEntry.mockRejectedValueOnce(new DOMException("busy", "NoModificationAllowedError"));
  expect(await resolveSharedIdentity()).toEqual(old);
  expect(pointer()).toBe(manifest);
  expect(await resolveSharedIdentity()).toEqual(old);
  expect(pointer()).toBe(SHARED_IDENTITY_POINTER);
  expect(files.size).toBe(0);
});

it("keeps the blocks that a user's file shares, but moves the record", async () => {
  const old = await createDidIdentity();
  storeBlocks(old);
  files.set(`bafyrei${"c".repeat(52)}`, new Uint8Array([0xa3, ...new TextEncoder().encode(`dnamenmy-backup.jsonfchunks;${chunk}`)]));
  expect(await resolveSharedIdentity()).toEqual(old);
  expect(stored()).toEqual(old);
  expect(pointer()).toBe(SHARED_IDENTITY_POINTER);
  expect(files.size).toBe(3);
});

it("does not take a slow check of the blocks for a failed one", async () => {
  const old = await createDidIdentity();
  storeBlocks(old);
  let finish!: (databases: []) => void;
  listDatabases.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  vi.useFakeTimers();
  const pending = resolveSharedIdentity();
  await vi.waitFor(() => expect(listDatabases).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(5000);
  expect(await pending).toEqual(old);
  expect(pointer()).toBe(manifest);
  expect(files.size).toBe(2);
  vi.useRealTimers();
  finish([]);
  await vi.waitFor(() => expect(files.size).toBe(0));
  expect(pointer()).toBe(SHARED_IDENTITY_POINTER);
});

it("never replaces a stored key with a record an older app shared as blocks", async () => {
  const shared = await resolveSharedIdentity();
  storeBlocks(await createDidIdentity());
  expect(await resolveSharedIdentity()).toEqual(shared);
  expect(stored()).toEqual(shared);
  expect(pointer()).toBe(SHARED_IDENTITY_POINTER);
  expect(files.size).toBe(0);
});

it.each(["rejects", "never answers", "holds an unknown record"])("writes nothing when the key-value store %s", async reason => {
  const old = await createDidIdentity();
  storeBlocks(old);
  kv.set(SHARED_IDENTITY_KV_KEY, encode({ version: "dummy" }));
  const before = snapshot();
  if (reason === "rejects") mist.storage_kv_get.mockRejectedValue(new Error("busy"));
  if (reason === "never answers") {
    vi.useFakeTimers();
    mist.storage_kv_get.mockReturnValue(new Promise(() => {}));
  }
  const pending = resolveSharedIdentity();
  if (reason === "never answers") await vi.waitFor(() => vi.advanceTimersByTimeAsync(5000).then(() => expect(mist.storage_kv_get).toHaveBeenCalled()));
  if (reason === "never answers") await vi.advanceTimersByTimeAsync(5000);
  expect(await pending).toEqual(old);
  expect(snapshot()).toEqual(before);
});

it("writes nothing while the old blocks cannot be read", async () => {
  storeBlocks(await createDidIdentity());
  const before = snapshot();
  getFileHandle.mockRejectedValue(new DOMException("busy", "NotReadableError"));
  expect(await resolveSharedIdentity()).toBeUndefined();
  expect(snapshot()).toEqual(before);

  const copy = await createDidIdentity();
  localStorage.setItem("tc-chat-did-identity-v1", JSON.stringify(copy));
  expect(await resolveSharedIdentity()).toEqual(copy);
  const shared = await createDidIdentity();
  kv.set(SHARED_IDENTITY_KV_KEY, encode(shared));
  expect(await resolveSharedIdentity()).toEqual(shared);
  expect(pointer()).toBe(manifest);
  expect(mirror()).toBeNull();
});

it.each([null, SHARED_IDENTITY_POINTER])("creates no identity when the store cannot be read and the pointer is %s", async value => {
  if (value) localStorage.setItem(SHARED_IDENTITY_CID_KEY, value);
  const before = snapshot();
  mist.storage_kv_get.mockRejectedValue(new Error("busy"));
  expect(await resolveSharedIdentity()).toBeUndefined();
  expect(snapshot()).toEqual(before);
});

it.each([manifest, SHARED_IDENTITY_POINTER])("creates no identity when the record behind %s is gone", async value => {
  localStorage.setItem(SHARED_IDENTITY_CID_KEY, value);
  const before = snapshot();
  expect(await resolveSharedIdentity()).toBeUndefined();
  expect(snapshot()).toEqual(before);

  const copy = await createDidIdentity();
  localStorage.setItem(MIRROR, JSON.stringify(copy));
  expect(await resolveSharedIdentity()).toEqual(copy);
  expect(stored()).toEqual(copy);
  expect(pointer()).toBe(SHARED_IDENTITY_POINTER);
});

it("uses the copy without writing when another app holds the lock", async () => {
  const copy = await createDidIdentity();
  localStorage.setItem("tc-chat-did-identity-v1", JSON.stringify(copy));
  const before = snapshot();
  request.mockRejectedValue(new DOMException("timeout", "TimeoutError"));
  expect(await resolveSharedIdentity()).toEqual(copy);
  expect(snapshot()).toEqual(before);
});

it("leaves blocks that are not an identity alone", async () => {
  const shared = await resolveSharedIdentity();
  storeBlocks({ name: "a profile" });
  expect(await resolveSharedIdentity()).toEqual(shared);
  expect(files.size).toBe(2);
});
