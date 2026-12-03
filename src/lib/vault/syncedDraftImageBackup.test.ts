import { expect, it, vi } from "vitest";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import { createBook, joinBookByRoomId, setActiveBook, upsertReceiptDraft } from "../store";
import { createLedgerSyncStore } from "./ledger";
import { createLedgerVaults } from "./scopeManager";
import { readPart, VAULT_PART_PREFIX } from "./parts";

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
  expect(live.cids.size).toBe(1);

  localStorage.clear();
  const joined = joinBookByRoomId(book.roomId, "Club", { mode: "custom", room: "ledger-provider" })!;
  await createLedgerSyncStore(joined.id, joined.roomId).apply(live);
  const provider = new MemoryProvider();
  const ledgers = createLedgerVaults({ nodeId: "writer", transportFor: () => provider });
  const stop = ledgers.start();
  try {
    const scope = ledgers.manager.get(joined.roomId)!;
    await scope.saveNow();
    expect(scope.getView().status).toBe("saved");
    expect(scope.getView().parts).toMatchObject({ stored: 1, omitted: 0 });
    const [part, cid] = [...live.cids][0];
    mist.bytes.set("wrong-image", Uint8Array.of(99));
    localStorage.setItem(VAULT_PART_PREFIX + part, "wrong-image");
    expect(await readPart(part)).toEqual(mist.bytes.get(cid));
    expect(localStorage.getItem(VAULT_PART_PREFIX + part)).toBe(cid);
    mist.bytes.delete(cid);
    expect(await readPart(part)).toBeNull();
  } finally {
    stop();
  }
}, 10_000);
