// Reads files that mistlib stored on this origin, without asking peers.
// mistlib has no such call: storage_get announces the CID of a missing
// block to every connected peer.
const BLOCK_DIR = "mistlib-blocks";
const CID = /^baf[a-z2-7]{20,80}$/;
/** A CIDv1 of raw bytes with SHA-256, as a manifest lists its chunks. */
const CHUNK_CID = /bafkrei[a-z2-7]{52}/g;

/** Undefined only when the entry does not exist; any other failure is thrown,
 * so an unreadable file is never mistaken for a missing one. */
export async function existing<T>(entry: Promise<T>): Promise<T | undefined> {
  try {
    return await entry;
  } catch (error) {
    if ((error as DOMException | undefined)?.name === "NotFoundError") return undefined;
    throw error;
  }
}

export async function readBlock(dir: FileSystemDirectoryHandle, cid: string, limit = Infinity): Promise<Uint8Array | undefined> {
  const file = await existing(dir.getFileHandle(cid).then(handle => handle.getFile()));
  if (file && file.size > limit) throw new ImageMismatch();
  return file && new Uint8Array(await file.arrayBuffer());
}

/** Finds the only chunk that the manifest `cid` lists. */
export async function findChunk(cid: string) {
  if (!CID.test(cid)) return undefined;
  const dir = await existing(navigator.storage.getDirectory().then(root => root.getDirectoryHandle(BLOCK_DIR)));
  const manifest = dir && await readBlock(dir, cid);
  const chunks = manifest && new TextDecoder("latin1").decode(manifest).match(CHUNK_CID);
  return dir && chunks?.length === 1 ? { dir, chunk: chunks[0] } : undefined;
}

/** The content of a stored file of one chunk. Undefined when a block of it is not on this device. */
export async function readLocalFile(cid: string): Promise<Uint8Array | undefined> {
  const found = await findChunk(cid);
  return found && readBlock(found.dir, found.chunk);
}

export class ImageMismatch extends Error {
  constructor() { super("Invalid receipt image"); }
}

async function checkCid(cid: string, codec: number, bytes: Uint8Array) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let encoded = "b", bits = 0, buffer = 0;
  for (const byte of [1, codec, 0x12, 32, ...digest]) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      encoded += alphabet[(buffer >>> bits) & 31];
    }
  }
  if (bits) encoded += alphabet[(buffer << (5 - bits)) & 31];
  if (encoded !== cid) throw new ImageMismatch();
}

// Only the definite-length CBOR fields written by mistlib's FileManifest.
function imageManifest(bytes: Uint8Array, limit: number) {
  let offset = 0;
  function number(major: number) {
    const head = bytes[offset++];
    const n = head & 31;
    if (head === undefined || head >>> 5 !== major || n > 26) throw new ImageMismatch();
    if (n < 24) return n;
    let value = 0;
    for (let i = 0; i < 2 ** (n - 24); i++) {
      if (offset >= bytes.length) throw new ImageMismatch();
      value = value * 256 + bytes[offset++];
    }
    return value;
  }
  function text() {
    const length = number(3);
    if (offset + length > bytes.length) throw new ImageMismatch();
    const start = offset;
    offset += length;
    return new TextDecoder().decode(bytes.subarray(start, offset));
  }
  if (number(5) !== 3) throw new ImageMismatch();
  let size, name, chunks;
  for (let i = 0; i < 3; i++) {
    switch (text()) {
      case "name": name = text(); break;
      case "size": size = number(0); break;
      case "chunks": {
        const count = number(4);
        if (count > Math.ceil(limit / 1048576)) throw new ImageMismatch();
        chunks = Array.from({ length: count }, text);
        break;
      }
      default: throw new ImageMismatch();
    }
  }
  if (offset !== bytes.length || name !== "tc-shared" || size === undefined || size > limit || !chunks) throw new ImageMismatch();
  return { size, chunks };
}

export async function readLocalImage(cid: string, limit: number): Promise<Uint8Array | undefined> {
  if (!/^bafyrei[a-z2-7]{52}$/.test(cid)) throw new ImageMismatch();
  const dir = await existing(navigator.storage.getDirectory().then(root => root.getDirectoryHandle(BLOCK_DIR)));
  if (!dir) return;
  const manifest = await readBlock(dir, cid, 4096);
  if (!manifest) return;
  await checkCid(cid, 0x71, manifest);
  const { size, chunks } = imageManifest(manifest, limit);
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    if (!/^bafkrei[a-z2-7]{52}$/.test(chunk)) throw new ImageMismatch();
    const bytes = await readBlock(dir, chunk, size - offset);
    if (!bytes) return;
    await checkCid(chunk, 0x55, bytes);
    if (offset + bytes.length > size) throw new ImageMismatch();
    result.set(bytes, offset);
    offset += bytes.length;
  }
  if (offset !== size) throw new ImageMismatch();
  return result;
}
