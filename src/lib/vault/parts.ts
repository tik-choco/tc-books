import { existing, ImageMismatch, readLocalImage } from "../localBlocks";
import { draftPartCids } from "../store";
import type { VaultRecord, VaultState, VaultTombstone } from "./adapter";
import type { VaultParts } from "@tik-choco/mistvault";

export const VAULT_PART_PREFIX = "tc-books:vault-part-v1:";
export const MAX_PART_BYTES = 10 * 1024 * 1024;
const DIRECTORY = "tc-books-originals";

export interface ImagePart {
  imagePart: string;
  imageMime: string;
  imageSize: number;
}

export async function partId(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
  return "f:" + [...hash].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function filename(id: string) {
  if (!/^f:[0-9a-f]{64}$/.test(id)) throw new ImageMismatch();
  return id.slice(2);
}

async function directory(create = false) {
  return (await navigator.storage.getDirectory()).getDirectoryHandle(DIRECTORY, { create });
}

export async function verifyPart(id: string, bytes: Uint8Array, size?: number) {
  if (bytes.length > MAX_PART_BYTES || (size !== undefined && bytes.length !== size) || await partId(bytes) !== id)
    throw new ImageMismatch();
}

async function readOriginal(id: string, size?: number) {
  const name = filename(id);
  const file = await existing(directory().then(dir => dir.getFileHandle(name)).then(handle => handle.getFile()));
  if (!file) return null;
  if (file.size > MAX_PART_BYTES) throw new ImageMismatch();
  const bytes = new Uint8Array(await file.arrayBuffer());
  await verifyPart(id, bytes, size);
  return bytes;
}

async function saveOriginal(id: string, bytes: Uint8Array) {
  await verifyPart(id, bytes);
  const handle = await (await directory(true)).getFileHandle(filename(id), { create: true });
  const stream = await handle.createWritable();
  try {
    await stream.write(new Uint8Array(bytes));
    await stream.close();
  } catch (error) {
    await stream.abort().catch(() => {});
    throw error;
  }
  if (!await readOriginal(id, bytes.length)) throw new ImageMismatch();
}

export function withMigrationLock<T>(work: () => Promise<T>): Promise<T> {
  return navigator.locks ? navigator.locks.request("tc-books-originals", work) : work();
}

// A missing or damaged copy can be rebuilt from any verified local reference.
export async function copyOriginal(id: string, size?: number, cid?: string, allowReadOnly = false) {
  let mismatch = false;
  try {
    const bytes = await readOriginal(id, size);
    if (bytes) return bytes;
  } catch (error) {
    if (!(error instanceof ImageMismatch)) throw error;
    mismatch = true;
  }
  const refs = new Set([cid, localStorage.getItem(VAULT_PART_PREFIX + id), ...draftPartCids(id)]);
  for (const ref of refs) {
    if (!ref) continue;
    let bytes;
    try {
      bytes = await readLocalImage(ref, MAX_PART_BYTES);
      if (!bytes) continue;
      await verifyPart(id, bytes, size);
    } catch (error) {
      if (!(error instanceof ImageMismatch)) throw error;
      mismatch = true;
      continue;
    }
    try {
      await saveOriginal(id, bytes);
    } catch (error) {
      // A verified legacy source remains readable when there is no room for a copy.
      if (!allowReadOnly || (error as DOMException)?.name !== "QuotaExceededError") throw error;
    }
    return bytes;
  }
  if (mismatch) throw new ImageMismatch();
  return null;
}

export async function readPart(id: string, size?: number): Promise<Uint8Array | null> {
  try {
    const bytes = await readOriginal(id, size).catch(() => null);
    if (bytes) return bytes;
    return await withMigrationLock(() => copyOriginal(id, size, undefined, true));
  } catch { return null; }
}

export async function writePart(id: string, bytes: Uint8Array): Promise<void> {
  await saveOriginal(id, bytes);
  window.dispatchEvent(new CustomEvent("tc-books-data-changed", { detail: { source: "vault" } }));
}

export async function cachePart(bytes: Uint8Array): Promise<string> {
  const id = await partId(bytes);
  // A draft is saved again after each form edit.
  if (!await readOriginal(id, bytes.length).catch(() => null)) await saveOriginal(id, bytes);
  return id;
}

/** The image a record refers to: a draft's photo, or the original of an issued receipt. */
export function recordImage(record: VaultRecord | VaultTombstone): Pick<ImagePart, "imagePart" | "imageSize"> | undefined {
  if (!("value" in record) || typeof record.value !== "object") return undefined;
  if (record.kind === "draft" && "imagePart" in record.value) return record.value;
  if (record.kind === "receiptEvent" && "original" in record.value) return record.value.original;
}

export function imageReferences(state: Pick<VaultState, "records">) {
  const parts = new Map<string, number>();
  for (const record of state.records) {
    const image = recordImage(record);
    if (image) parts.set(image.imagePart, image.imageSize);
  }
  return parts;
}

// MistVault passes only the id to the part callbacks. Keep the sizes from
// this adapter's list separate from other books and realtime transfers.
export function createVaultImageParts(): VaultParts<Pick<VaultState, "records">> {
  let sizes = new Map<string, number>();
  return {
    list(state) {
      sizes = imageReferences(state);
      return [...sizes].map(([id, size]) => ({ id, size }));
    },
    read: id => readPart(id, sizes.get(id)),
    has: async id => await readPart(id, sizes.get(id)) !== null,
    async write(id, bytes) {
      const size = sizes.get(id);
      if (size !== undefined && size !== bytes.length) throw new ImageMismatch();
      await writePart(id, bytes);
    },
    maxBytes: MAX_PART_BYTES,
  };
}
