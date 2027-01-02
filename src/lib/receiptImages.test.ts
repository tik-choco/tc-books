import { beforeEach, expect, it, vi } from "vitest";
import { large, seedImage, small } from "../testing/legacyImages";
import { beforeWrite, files } from "../testing/opfs";
import { getActiveBookId, migrateReceiptImages, loadReceiptDrafts } from "./store";
import { MAX_PART_BYTES, partId, readPart, VAULT_PART_PREFIX } from "./vault/parts";
import { dummyReceivedFile, receiptInput, receivedInput, renderDummyReceipt } from "../testing/receiptFixtures";
import { issueReceipt, receiveDocument } from "./receipts";

vi.mock("./receiptSigning", () => ({ receiptSigner: async () => null }));
const key = () => "tc-books:receipt-drafts-v1:" + getActiveBookId();
const drafts = () => JSON.parse(localStorage.getItem(key())!).drafts;
function store(...images: object[]) {
  const stamp = "2026-01-01T00:00:00.000Z";
  localStorage.setItem(key(), JSON.stringify({ v: 1, drafts: images.map((image, i) => ({
    id: "dummy-" + i, stage: "preview", createdAt: stamp, updatedAt: stamp, ...image,
  })) }));
}
beforeEach(() => localStorage.clear());

it("copies a ten-chunk image, an inline image and a cached part without modifying blocks", async () => {
  seedImage(large);
  seedImage(small);
  const source = structuredClone([...files()]);
  const imagePart = await partId(small.bytes);
  localStorage.setItem(VAULT_PART_PREFIX + imagePart, small.cid);
  store({ imageCid: large.cid }, { imageDataUrl: "data:image/png;base64,AA==" }, { imagePart, imageSize: 1 });
  const expected = { total: 3, verified: 3, missing: 0, quota: 0, mismatch: 0 };
  expect(await migrateReceiptImages()).toEqual(expected);
  expect(drafts()[0]).toMatchObject({ imageCid: large.cid, imageSize: MAX_PART_BYTES, imagePart: await partId(new Uint8Array(MAX_PART_BYTES)) });
  expect(drafts()[1]).not.toHaveProperty("imageDataUrl");
  expect(await migrateReceiptImages()).toEqual(expected);
  expect(beforeWrite).toHaveBeenCalledTimes(3);
  for (const [path, bytes] of source) expect(files().get(path)).toEqual(bytes);
});

it("resumes after interruption or quota failure and rejects wrong chunks, sizes and copies", async () => {
  seedImage(small);
  const id = await partId(small.bytes);
  store({ imageCid: small.cid }, { imageCid: large.cid }, { imagePart: id, imageSize: 2, imageCid: small.cid });
  beforeWrite.mockRejectedValueOnce(new DOMException("dummy", "QuotaExceededError"));
  expect(await migrateReceiptImages()).toEqual({ total: 3, verified: 0, missing: 1, quota: 1, mismatch: 1 });
  expect(drafts()[0]).not.toHaveProperty("imagePart");
  beforeWrite.mockRejectedValueOnce(new DOMException("dummy", "AbortError"));
  expect((await migrateReceiptImages()).missing).toBe(2);
  expect(drafts()[0]).not.toHaveProperty("imagePart");
  expect((await migrateReceiptImages()).verified).toBe(1);
  files().set("tc-books-originals/" + id.slice(2), Uint8Array.of(0));
  files().set("mistlib-blocks/" + small.chunk, Uint8Array.of(1));
  expect((await migrateReceiptImages()).mismatch).toBe(2);
  expect(await loadReceiptDrafts()).toEqual([]);
  seedImage(small);
  expect((await migrateReceiptImages()).verified).toBe(1);
  expect(await readPart(id)).toEqual(small.bytes);
});

it("counts both issued and received originals and checks each reference", async () => {
  const book = getActiveBookId();
  const issued = await issueReceipt(book, { input: receiptInput() }, renderDummyReceipt);
  await receiveDocument(book, receivedInput(), dummyReceivedFile);
  files().set("tc-books-originals/" + issued.original.imagePart.slice(2), Uint8Array.of(0));
  expect(await migrateReceiptImages()).toEqual({ total: 2, verified: 1, missing: 0, quota: 0, mismatch: 1 });
});

it("keeps a CID-only draft readable under quota pressure and retries under a Web Lock", async () => {
  seedImage(small);
  store({ imageCid: small.cid });
  const request = vi.fn((_name: string, work: () => Promise<unknown>) => work());
  vi.stubGlobal("navigator", { storage: navigator.storage, locks: { request } });
  try {
    beforeWrite.mockRejectedValueOnce(new DOMException("dummy", "QuotaExceededError"));
    expect(await loadReceiptDrafts()).toMatchObject([{ imageDataUrl: "data:image/jpeg;base64,Ag==" }]);
    expect(drafts()[0]).not.toHaveProperty("imagePart");
    expect((await migrateReceiptImages()).verified).toBe(1);
    expect(request).toHaveBeenCalledTimes(2);
    expect(drafts()[0].imagePart).toBe(await partId(small.bytes));
  } finally {
    vi.unstubAllGlobals();
  }
});

it("does not attach an imagePart if the newly written copy fails readback", async () => {
  seedImage(small);
  store({ imageCid: small.cid });
  const disk = files();
  const write = disk.set.bind(disk);
  const damaged = vi.spyOn(disk, "set").mockImplementation((path, bytes) =>
    write(path, path.startsWith("tc-books-originals/") ? Uint8Array.of(9) : bytes));
  try {
    expect(await migrateReceiptImages()).toEqual({ total: 1, verified: 0, missing: 0, quota: 0, mismatch: 1 });
    expect(drafts()[0]).not.toHaveProperty("imagePart");
    expect(disk.get("mistlib-blocks/" + small.chunk)).toEqual(small.bytes);
  } finally {
    damaged.mockRestore();
  }
  expect((await migrateReceiptImages()).verified).toBe(1);
});
