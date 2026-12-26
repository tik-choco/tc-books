// The DID identity that the family's apps share in this browser. The record
// contains the private key, so it lives in mistlib's key-value store, which is
// local to this origin. Never pass it to storage_add, whose content peers can
// fetch, and never look up its CID with storage_get, which tells peers the CID.
// Every tc-* app on this origin uses the same keys.

import {
  createDidIdentity, DEFAULT_LEGACY_KEYS, parseStoredDidIdentity, SHARED_IDENTITY_CID_KEY, type DidIdentity,
} from "@tik-choco/mistseed/identity";
import { deleteLocalFile, readLocalFile } from "./localBlocks";
import { getNode, storageKvGet, storageKvSet } from "./mistClient";

export const SHARED_IDENTITY_KV_KEY = "tc-shared-did-identity-v1";
/** What SHARED_IDENTITY_CID_KEY holds now. Earlier versions kept the CID of the record there. */
export const SHARED_IDENTITY_POINTER = `kv:${SHARED_IDENTITY_KV_KEY}`;

const MIRROR_KEY = "tc-books-did-identity-v1";
/** For a record without a creation time. The parser would fill in the current time and make an old key look new. */
const UNKNOWN_CREATED_AT = new Date(0).toISOString();
const DEADLINE_MS = 5000;

const readPointer = () => localStorage.getItem(SHARED_IDENTITY_CID_KEY)?.trim() || null;

async function withDeadline<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Local storage did not answer in time")), DEADLINE_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function parse(raw: string | null): DidIdentity | undefined {
  const identity = parseStoredDidIdentity(raw);
  if (!identity || !raw) return undefined;
  return typeof JSON.parse(raw).createdAt === "string" ? identity : { ...identity, createdAt: UNKNOWN_CREATED_AT };
}

const parseBytes = (bytes: Uint8Array) => parse(new TextDecoder().decode(bytes));

/** The copy that this app, or else another app, keeps in localStorage. */
function storedCopy(): DidIdentity | undefined {
  try {
    return [MIRROR_KEY, ...DEFAULT_LEGACY_KEYS].map(key => parse(localStorage.getItem(key))).find(Boolean);
  } catch { return undefined; /* localStorage is blocked. */ }
}

function writeMirror(identity: DidIdentity): void {
  try {
    localStorage.setItem(MIRROR_KEY, JSON.stringify(identity));
  } catch { /* Best effort: the shared record remains. */ }
}

/** Undefined only when there is no record. Anything unreadable throws, because an empty store gets written to. */
async function readShared(): Promise<DidIdentity | undefined> {
  const bytes = await withDeadline(storageKvGet(SHARED_IDENTITY_KV_KEY));
  if (!bytes) return undefined;
  const identity = parseBytes(bytes);
  if (!identity) throw new Error("The shared identity record is not readable");
  return identity;
}

async function readOldRecord(cid: string): Promise<DidIdentity | undefined> {
  const bytes = await withDeadline(readLocalFile(cid));
  return bytes && parseBytes(bytes);
}

/** Points the apps at the key-value store, then deletes the blocks of the old record. */
async function retirePointer(pointer: string | null, hasBlocks: boolean): Promise<void> {
  if (pointer === SHARED_IDENTITY_POINTER || readPointer() !== pointer) return;
  localStorage.setItem(SHARED_IDENTITY_CID_KEY, SHARED_IDENTITY_POINTER);
  if (!pointer || !hasBlocks) return;
  try {
    await withDeadline(deleteLocalFile(pointer));
  } catch (error) {
    // Only the CID leads to the leftover key, so keep it for the next attempt.
    if (readPointer() === SHARED_IDENTITY_POINTER) localStorage.setItem(SHARED_IDENTITY_CID_KEY, pointer);
    throw error;
  }
}

async function resolve(): Promise<DidIdentity | undefined> {
  const pointer = readPointer();
  const copy = storedCopy();
  let old: DidIdentity | undefined;
  if (pointer && pointer !== SHARED_IDENTITY_POINTER) {
    try {
      old = await readOldRecord(pointer);
    } catch (error) {
      console.warn("tc-books: the old identity record cannot be read now", error);
      return await readShared().catch(() => undefined) ?? copy;
    }
  }
  // With a pointer, a shared identity exists even if it cannot be found here. Creating another one would split the user's identity in every app.
  const candidate = old ?? copy ?? (pointer ? undefined : await createDidIdentity());

  let shared: DidIdentity | undefined;
  try {
    shared = await readShared();
  } catch (error) {
    console.warn("tc-books: the shared identity cannot be read now", error);
    return old ?? copy;
  }
  // A record already in the store wins: an app that cannot read it yet may have put the CID of another DID back as the pointer.
  if (!shared) {
    if (!candidate) return undefined;
    try {
      await withDeadline(storageKvSet(SHARED_IDENTITY_KV_KEY, new TextEncoder().encode(JSON.stringify(candidate))));
      shared = await readShared();
    } catch (error) {
      console.warn("tc-books: the shared identity cannot be saved now", error);
    }
  }
  // Only a record that can be read back replaces the old one.
  if (shared) {
    await retirePointer(pointer, !!old).catch(error => console.warn("tc-books: the old identity record remains", error));
  }
  const identity = shared ?? candidate;
  if (identity) writeMirror(identity);
  return identity;
}

/** One resolution at a time across tabs and apps, or two could each store a new identity. */
async function exclusively<T>(run: () => Promise<T>): Promise<T> {
  // Missing outside secure contexts, where mistlib has no persistent storage either.
  const locks: LockManager | undefined = navigator.locks;
  if (!locks) return run();
  // tc-lingo locks the first name and tc-music the second. No app takes both in the other order.
  const signal = AbortSignal.timeout(DEADLINE_MS);
  return locks.request(SHARED_IDENTITY_KV_KEY, { signal }, () => locks.request(SHARED_IDENTITY_CID_KEY, { signal }, run));
}

/** Undefined when the shared identity cannot be read now and no app left a copy. Nothing is written then. */
export async function resolveSharedIdentity(): Promise<DidIdentity | undefined> {
  try {
    await withDeadline(getNode()); // Before the lock, which should not wait for the engine to load.
    return await exclusively(resolve);
  } catch (error) {
    console.warn("tc-books: the shared identity cannot be resolved now", error);
    return storedCopy();
  }
}

/** Peers can fetch the blocks of an old record, so it moves at startup instead of waiting for the next receipt. */
export async function moveOldSharedIdentity(): Promise<void> {
  try {
    const pointer = readPointer();
    if (pointer && pointer !== SHARED_IDENTITY_POINTER) await resolveSharedIdentity();
  } catch { /* localStorage is blocked, so no old record can be found. */ }
}
