import { expect, it, vi } from "vitest";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import { createBook, joinBookByRoomId, setActiveBook, upsertReceiptDraft } from "../store";
import { createLedgerSyncStore } from "./ledger";
import { createLedgerVaults } from "./scopeManager";
import { files } from "../../testing/opfs";
import { shareImage, receiveImage } from "../ledgerImages";
import { readPart, partId } from "./parts";

const mist = vi.hoisted(() => ({ bytes: new Map<string, Uint8Array>() }));
vi.mock("../mistClient", () => ({
  async storageAdd(bytes: Uint8Array) {
    const cid = `blob-${mist.bytes.size + 1}`;
    mist.bytes.set(cid, bytes);
    return cid;
  },
  async storageGet(cid: string) {
    const bytes = mist.bytes.get(cid);
    if (!bytes) throw new Error(`Unknown blob ${cid}`);
    return bytes;
  },
}));
vi.mock("../ledgerNetwork", () => ({ isWriter: () => true, broadcastVaultCfg() {}, setVaultCfgHandler() {} }));

it("includes the image of a live-synced receipt draft in the elected writer's backup without opening Receipts", async () => {
  localStorage.clear();
  const book = createBook("Club", "circle");
  setActiveBook(book.id);
  const now = new Date().toISOString();
  await upsertReceiptDraft({ id: "draft", stage: "preview", imageName: "receipt.png", imageDataUrl: "data:image/png;base64,AAEC", form: null, createdAt: now, updatedAt: now });
  const live = await createLedgerSyncStore(book.id, book.roomId).snapshot();
  expect(live.cids.size).toBe(0);
  expect(mist.bytes.size).toBe(0);
  const bytes = Uint8Array.of(0, 1, 2);
  const part = await partId(bytes);
  const cid = (await shareImage(book.roomId, part, bytes.length))!;
  const ciphertext = mist.bytes.get(cid)!;
  expect(ciphertext.length).toBe(bytes.length + 16);
  const repeat = (await shareImage(book.roomId, part, bytes.length))!;
  expect(mist.bytes.get(repeat)).toEqual(ciphertext);
  const other = (await shareImage("dummy-other-room", part, bytes.length))!;
  expect(mist.bytes.get(other)).not.toEqual(ciphertext);
  files().clear();
  expect(await receiveImage(book.roomId, part, bytes.length + 1, cid)).toBe(false);
  const damaged = ciphertext.slice();
  damaged[0] ^= 1;
  mist.bytes.set("dummy-damaged", damaged);
  await expect(receiveImage(book.roomId, part, bytes.length, "dummy-damaged")).rejects.toThrow();
  await expect(receiveImage("dummy-other-room", part, bytes.length, cid)).rejects.toThrow();
  expect(await readPart(part)).toBeNull();

  localStorage.clear();
  const joined = joinBookByRoomId(book.roomId, "Club", { mode: "custom", room: "ledger-provider" })!;
  await createLedgerSyncStore(joined.id, joined.roomId).apply(live);
  await receiveImage(joined.roomId, part, bytes.length, cid);
  expect(await readPart(part)).toEqual(bytes);
  const provider = new MemoryProvider();
  const ledgers = createLedgerVaults({ nodeId: "writer", transportFor: () => provider });
  const stop = ledgers.start();
  try {
    const scope = ledgers.manager.get(joined.roomId)!;
    await scope.saveNow();
    expect(scope.getView().status).toBe("saved");
    expect(scope.getView().parts).toMatchObject({ stored: 1, omitted: 0 });
    mist.bytes.clear();
    expect(await readPart(part)).toEqual(bytes);
  } finally {
    stop();
  }
}, 10_000);
