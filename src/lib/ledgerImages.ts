import { storageAdd, storageGet } from "./mistClient";
import { MAX_PART_BYTES, readPart, verifyPart, writePart } from "./vault/parts";

const encoder = new TextEncoder();
const context = "tc-books/image/1";

// The hash is checked before encryption: the derived IV is only ever used
// for one plaintext per room and key.
async function parameters(roomId: string, id: string) {
  const base = await crypto.subtle.importKey("raw", encoder.encode(roomId), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({
    name: "HKDF", hash: "SHA-256", salt: encoder.encode(context), info: encoder.encode(id),
  }, base, 352);
  const key = await crypto.subtle.importKey("raw", bits.slice(0, 32), "AES-GCM", false, ["encrypt", "decrypt"]);
  const algorithm = { name: "AES-GCM", iv: bits.slice(32), additionalData: encoder.encode(context + "|" + id) };
  return { algorithm, key };
}

export async function shareImage(roomId: string, id: string, size: number) {
  const bytes = await readPart(id, size);
  if (!bytes) return null;
  const { algorithm, key } = await parameters(roomId, id);
  const ciphertext = await crypto.subtle.encrypt(algorithm, key, new Uint8Array(bytes));
  return storageAdd(new Uint8Array(ciphertext));
}

export async function receiveImage(roomId: string, id: string, size: number, cid: string) {
  if (size > MAX_PART_BYTES) return false;
  if (await readPart(id, size)) return true;
  const ciphertext = await storageGet(cid);
  if (ciphertext.length !== size + 16) return false;
  const { algorithm, key } = await parameters(roomId, id);
  const bytes = new Uint8Array(await crypto.subtle.decrypt(algorithm, key, new Uint8Array(ciphertext)));
  await verifyPart(id, bytes, size);
  await writePart(id, bytes);
  return true;
}
