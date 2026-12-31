// Deletes the blocks of the shared identity record after it was moved to the key-value store.
//
// Equal content has one chunk on the whole origin, whoever stored it, so a user's file with the same bytes shares
// the record's chunk. The blocks therefore go only when nothing else on the origin needs them. The conditions are in
// docs/shared-blocks.md of tik-choco/mistseed, and src/local-blocks.ts there does the same.
import { existing, findChunk, readBlock } from "./localBlocks";

const POINTER_KEY = "tc-shared-did-identity-cid-v1";
const KV_POINTER = "kv:tc-shared-did-identity-v1";
/** mistseed's list of records to check again later. It needs none of their blocks. */
const OLD_CIDS_KEY = "tc-shared-did-identity-old-cids-v1";
/** The names under which the apps of the origin stored the record. */
const RECORD_NAMES = ["tc-shared", "did-identity.json"];
const META_DIR = "mistlib-meta";
/** mistlib's file for its key-value entry "pins". */
const PINS_FILE = "m_70696e73";
/** mistlib writes a chunk first, then its manifest and its pin, and the app its reference after that. */
const SETTLED_MS = 10_000;
/** Another tab may hold up the opening of a database for as long as it likes. */
const DATABASE_MS = 5_000;
const PARALLEL = 16;
const SLICE = 1 << 20;

type Mentions = (text: string) => boolean;

const latin1 = (bytes: AllowSharedBufferSource) => new TextDecoder("latin1").decode(bytes);
const readPointer = () => localStorage.getItem(POINTER_KEY)?.trim();
const running = new Map<string, Promise<void>>();

/**
 * Points the apps at the key-value store, which must already hold a record that can be read back, and deletes the
 * blocks of the old record `root` if nothing else needs them. If something does, every block stays.
 *
 * Throws when that cannot be checked now or a block cannot be deleted. The pointer still names `root` then, so the
 * next start tries again. It also does while the check runs: a caller may stop waiting, but must not set the pointer.
 */
export function retireRecordBlocks(root: string): Promise<void> {
  let work = running.get(root);
  if (!work) {
    work = retire(root).finally(() => running.delete(root));
    running.set(root, work);
  }
  return work;
}

async function retire(root: string): Promise<void> {
  const found = await findChunk(root);
  const findUnused = async () => {
    const manifests = found && (await findManifests(found.dir, root, found.chunk));
    const cids = manifests && [found.chunk, ...manifests];
    return cids && !(await isReferenced(cids, root)) ? cids : undefined;
  };
  const cids = await findUnused();
  const unused = found && cids && !(await isMentionedInContent(found.dir, cids));
  // Another tab or app was faster.
  if (readPointer() !== root) return;
  localStorage.setItem(POINTER_KEY, KV_POINTER);
  if (!unused) return;
  try {
    // The check took a while, and other apps take no lock when they store something.
    if ((await findUnused())?.join() !== cids.join()) return;
    // The chunk first: without it the manifests give nothing away. `root` last: it leads to the others.
    for (const cid of cids) await existing(found.dir.removeEntry(cid));
  } catch (error) {
    // Nothing else leads to the key that is left.
    if (readPointer() === KV_POINTER) localStorage.setItem(POINTER_KEY, root);
    throw error;
  }
}

async function forEachFile(
  dir: FileSystemDirectoryHandle,
  work: (name: string, file: File) => Promise<void>,
): Promise<void> {
  const names: string[] = [];
  for await (const name of (dir as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(name);
  const next = async () => {
    for (let name = names.pop(); name !== undefined; name = names.pop()) {
      const file = await existing(dir.getFileHandle(name).then((handle) => handle.getFile()));
      if (file) await work(name, file);
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, next));
}

/** Looks for each half of the CIDs, since a CID may be cut where a file continues in its next chunk. */
function mentionOf(cids: string[]): Mentions {
  const halves = cids.flatMap((cid) => [cid.slice(0, 30), cid.slice(30)]);
  return (text) => halves.some((half) => text.includes(half));
}

async function blobMentions(blob: Blob, mentions: Mentions): Promise<boolean> {
  for (let at = 0; at < blob.size; at += SLICE) {
    if (mentions(latin1(await blob.slice(at, at + SLICE).arrayBuffer()))) return true;
  }
  return false;
}

/** Every manifest that lists the record's chunk, `root` last. Undefined when one of them is another file. */
async function findManifests(
  dir: FileSystemDirectoryHandle,
  root: string,
  chunk: string,
): Promise<string[] | undefined> {
  // In CBOR, a map of 3 entries that starts with "name": one of the names.
  const heads = RECORD_NAMES.map((name) => `\xa3dname${String.fromCharCode(0x60 + name.length)}${name}`);
  const bytes = await readBlock(dir, root);
  const text = bytes && latin1(bytes);
  const head = heads.find((start) => text?.startsWith(start));
  if (!text || !head) return undefined;
  const copies = heads.map((other) => other + text.slice(head.length));
  const mentions = mentionOf([chunk, root]);
  const others: string[] = [];
  let foreign = false;
  let unsettled = false;
  await forEachFile(dir, async (name, file) => {
    if (foreign || name === root || name.startsWith("bafkrei")) return;
    const content = latin1(await file.arrayBuffer());
    if (!copies.includes(content)) foreign ||= mentions(content);
    else if (Date.now() - file.lastModified < SETTLED_MS) unsettled = true;
    else others.push(name);
  });
  if (foreign) return undefined;
  // Its pin or its reference may not be written yet.
  if (unsettled) throw new Error("Another app is storing the shared identity record");
  return [...others.sort(), root];
}

/** Whether localStorage, a pin or another key-value entry names one of `cids`. */
async function isReferenced(cids: string[], root: string): Promise<boolean> {
  const mentions = mentionOf(cids);
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index) ?? "";
    const value = localStorage.getItem(key) ?? "";
    if (key === OLD_CIDS_KEY || (key === POINTER_KEY && value.trim() === root)) continue;
    if (mentions(key) || mentions(value)) return true;
  }
  // Read from the files, because storage_kv_get reports an entry that it cannot open as absent. The directory must
  // be there: the record was just stored in it.
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(META_DIR);
  let referenced = false;
  await forEachFile(dir, async (name, file) => {
    if (referenced) return;
    if (name === PINS_FILE) {
      if (mentions(otherPins(await file.text(), root))) referenced = true;
      return;
    }
    const key = name.replace(/^m_/, "").replace(/../g, (hex) => String.fromCharCode(parseInt(hex, 16)));
    if (mentions(key) || (await blobMentions(file, mentions))) referenced = true;
  });
  return referenced;
}

/** The pins without that of `root`, because older versions of tc-storage pinned every record that they shared. */
function otherPins(text: string, root: string): string {
  const pins = JSON.parse(text) as { v?: unknown; roots?: Record<string, unknown> } | null;
  if (pins?.v !== 1 || !pins.roots || typeof pins.roots !== "object") throw new Error("The pins cannot be read");
  delete pins.roots[root];
  return JSON.stringify(pins);
}

/** Whether an IndexedDB database of the origin or the content of another block names one of `cids`. Reads them all. */
async function isMentionedInContent(dir: FileSystemDirectoryHandle, cids: string[]): Promise<boolean> {
  const mentions = mentionOf(cids);
  for (const { name } of await indexedDB.databases()) {
    // An empty name is a valid one.
    if (name === undefined) throw new Error("An IndexedDB database has no name");
    if (await databaseMentions(name, mentions)) return true;
  }
  let mentioned = false;
  await forEachFile(dir, async (name, file) => {
    if (!mentioned && !cids.includes(name) && (await blobMentions(file, mentions))) mentioned = true;
  });
  return mentioned;
}

function openDatabase(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      reject(new Error("An IndexedDB database could not be opened in time"));
    }, DATABASE_MS);
    // Deleted since it was listed: do not create it again.
    request.onupgradeneeded = () => request.transaction?.abort();
    request.onsuccess = () => {
      clearTimeout(timer);
      if (late) request.result.close();
      else resolve(request.result);
    };
    request.onerror = () => {
      clearTimeout(timer);
      reject(request.error);
    };
  });
}

async function databaseMentions(name: string, mentions: Mentions): Promise<boolean> {
  const db = await openDatabase(name);
  // Never hold up another tab. Reading on fails then, and the next start checks again.
  db.onversionchange = () => db.close();
  const blobs: Blob[] = [];
  try {
    for (const store of db.objectStoreNames) if (await storeMentions(db, store, mentions, blobs)) return true;
    for (const blob of blobs) if (await blobMentions(blob, mentions)) return true;
    return false;
  } finally {
    db.close();
  }
}

/** Collects the Blobs in `blobs`: waiting for their content would end the transaction. */
function storeMentions(db: IDBDatabase, store: string, mentions: Mentions, blobs: Blob[]): Promise<boolean> {
  const search = (value: unknown, seen: Set<object>): boolean => {
    if (typeof value === "string") return mentions(value);
    if (typeof value !== "object" || value === null || seen.has(value)) return false;
    seen.add(value);
    if (value instanceof Blob) {
      blobs.push(value);
      return value instanceof File && mentions(value.name);
    }
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return mentions(latin1(value as ArrayBuffer));
    if (value instanceof Map || value instanceof Set) return [...value].some((entry) => search(entry, seen));
    return Object.entries(value).some(([key, entry]) => mentions(key) || search(entry, seen));
  };
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store);
    transaction.onabort = () => reject(transaction.error ?? new Error("An IndexedDB database could not be read"));
    const request = transaction.objectStore(store).openCursor();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      try {
        if (!cursor) resolve(false);
        else if (search(cursor.key, new Set()) || search(cursor.value, new Set())) resolve(true);
        else cursor.continue();
      } catch (error) {
        reject(error);
      }
    };
  });
}
