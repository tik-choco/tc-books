export function receiptBlobs() {
  const blobs = new Map<string, Uint8Array>();
  return {
    clear: () => blobs.clear(),
    async storageAdd(bytes: Uint8Array): Promise<string> {
      const cid = `dummy-blob-${blobs.size + 1}`;
      blobs.set(cid, bytes.slice());
      return cid;
    },
    async storageGet(cid: string): Promise<Uint8Array> {
      const bytes = blobs.get(cid);
      if (!bytes) throw new Error("Missing dummy blob");
      return bytes.slice();
    },
  };
}
