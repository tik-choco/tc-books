import { storageAdd, storageGet } from "../mistClient";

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
  try {
    const cid = localStorage.getItem(VAULT_PART_PREFIX + id);
    if (!cid) return null;
    const bytes = await storageGet(cid);
    return bytes.byteLength <= MAX_PART_BYTES && await partId(bytes) === id ? bytes : null;
  } catch { return null; }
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
