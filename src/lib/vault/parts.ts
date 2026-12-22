import { storageAdd, storageGet } from "../mistClient";
import { draftPartCids } from "../store";
import type { VaultRecord, VaultState, VaultTombstone } from "./adapter";
import type { VaultParts } from "@tik-choco/mistvault";

export const VAULT_PART_PREFIX = "tc-books:vault-part-v1:";
export const MAX_PART_BYTES = 10 * 1024 * 1024;
const pending = new Map<string, Uint8Array>();

export interface ImagePart {
  imagePart: string;
  imageMime: string;
  imageSize: number;
}

export async function partId(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
  return "f:" + [...hash].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function readPart(id: string): Promise<Uint8Array | null> {
  const bytesInMemory = pending.get(id);
  if (bytesInMemory) return bytesInMemory.slice();
  const tried = new Set<string>();
  async function fetchCid(cid: string) {
    tried.add(cid);
    try {
      const bytes = await storageGet(cid);
      if (bytes.byteLength <= MAX_PART_BYTES && await partId(bytes) === id) return bytes;
    } catch { /* Try the next reference to this image. */ }
    return null;
  }
  const cached = localStorage.getItem(VAULT_PART_PREFIX + id);
  const bytes = cached && await fetchCid(cached);
  if (bytes) return bytes;
  for (const cid of draftPartCids(id)) {
    if (tried.has(cid)) continue;
    const recovered = await fetchCid(cid);
    if (recovered) {
      try { localStorage.setItem(VAULT_PART_PREFIX + id, cid); } catch { /* Still usable for this save. */ }
      return recovered;
    }
  }
  return null;
}

export async function writePart(id: string, bytes: Uint8Array): Promise<void> {
  if (bytes.byteLength > MAX_PART_BYTES || await partId(bytes) !== id) throw new Error("Invalid receipt image part");
  const cid = await storageAdd(bytes);
  localStorage.setItem(VAULT_PART_PREFIX + id, cid);
  pending.delete(id);
  window.dispatchEvent(new CustomEvent("tc-books-data-changed", { detail: { source: "vault" } }));
}

export async function cachePart(bytes: Uint8Array): Promise<string> {
  const id = await partId(bytes);
  if (!await readPart(id)) {
    try {
      const cid = await storageAdd(bytes);
      localStorage.setItem(VAULT_PART_PREFIX + id, cid);
    } catch {
      // A full local cache must not prevent saving the accounting checkpoint.
      pending.set(id, bytes.slice());
      let size = [...pending.values()].reduce((total, value) => total + value.byteLength, 0);
      for (const [key, value] of pending) {
        if (size <= 32 * 1024 * 1024) break;
        pending.delete(key);
        size -= value.byteLength;
      }
    }
  }
  return id;
}

/** The image a record refers to: a draft's photo, or the original of an issued receipt. */
export function recordImage(record: VaultRecord | VaultTombstone): Pick<ImagePart, "imagePart" | "imageSize"> | undefined {
  if (!("value" in record) || typeof record.value !== "object") return undefined;
  if (record.kind === "draft" && "imagePart" in record.value) return record.value;
  if (record.kind === "receiptEvent" && "original" in record.value) return record.value.original;
}

export const vaultImageParts: VaultParts<Pick<VaultState, "records">> = {
  list(state) {
    const parts = new Map<string, number>();
    for (const record of state.records) {
      const image = recordImage(record);
      if (image) parts.set(image.imagePart, image.imageSize);
    }
    return [...parts].map(([id, size]) => ({ id, size }));
  },
  read: readPart,
  has: async id => await readPart(id) !== null,
  write: writePart,
  maxBytes: MAX_PART_BYTES,
};
