// Reads and deletes files that mistlib stored on this origin, without asking
// peers. mistlib has no such call: storage_get announces the CID of a missing
// block to every connected peer.
const BLOCK_DIR = "mistlib-blocks";
const CID = /^baf[a-z2-7]{20,80}$/;
/** A CIDv1 of raw bytes with SHA-256, as a manifest lists its chunks. */
const CHUNK_CID = /bafkrei[a-z2-7]{52}/g;

/** Undefined only when the entry does not exist; any other failure is thrown,
 * so an unreadable file is never mistaken for a missing one. */
async function existing<T>(entry: Promise<T>): Promise<T | undefined> {
  try {
    return await entry;
  } catch (error) {
    if ((error as DOMException | undefined)?.name === "NotFoundError") return undefined;
    throw error;
  }
}

async function readBlock(dir: FileSystemDirectoryHandle, cid: string): Promise<Uint8Array | undefined> {
  const file = await existing(dir.getFileHandle(cid).then(handle => handle.getFile()));
  return file && new Uint8Array(await file.arrayBuffer());
}

/** Finds the only chunk that the manifest `cid` lists. */
async function findChunk(cid: string) {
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

/** Throws if the content is still there afterwards. */
export async function deleteLocalFile(cid: string): Promise<void> {
  const found = await findChunk(cid);
  if (!found) return;
  // The chunk first: without it the manifest gives nothing away.
  await existing(found.dir.removeEntry(found.chunk));
  await found.dir.removeEntry(cid).catch(() => {});
}
