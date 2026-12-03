import { expect, it, vi } from "vitest";
import { MemoryProvider } from "@tik-choco/mistvault/testing";
import { bookInviteUrl, parseHash } from "../hashRoute";
import { LedgerRoomSync, type VaultCfgHandler } from "../ledgerSync";
import { createBook, loadEntries, setActiveBook, setBookSharing, upsertEntry } from "../store";
import { createLedgerSyncStore } from "./ledger";
import { createIndexVaultAdapter } from "./indexAdapter";
import { readIndexMetadata } from "./indexMetadata";
import { createLedgerVaults } from "./scopeManager";

const handlers = vi.hoisted(() => new Map<string, VaultCfgHandler>());
vi.mock("../ledgerNetwork", () => ({
  isWriter: () => true,
  broadcastVaultCfg() {},
  setVaultCfgHandler(room: string, handler: VaultCfgHandler | null) {
    if (handler) handlers.set(room, handler);
    else handlers.delete(room);
  },
}));

it("restores from a current invite when another guest joins with an older Off invite", async () => {
  const provider = new MemoryProvider();
  const olderGuestId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const currentGuestId = "11111111-1111-4111-8111-111111111111";
  const stops: Array<() => void> = [];
  function open(nodeId: string) {
    localStorage.clear();
    const ledgers = createLedgerVaults({ nodeId, transportFor: () => provider });
    stops.push(ledgers.start());
    return ledgers;
  }
  function follow(ledgers: ReturnType<typeof open>, hash: string) {
    const route = parseHash(hash);
    return ledgers.join(route.book!, "Invited ledger", route.vaultSetting)!;
  }
  const hello = new TextEncoder().encode(JSON.stringify({ v: 1, channel: "hello", digest: [], reply: false }));

  try {
    const owner = open("owner");
    const book = createBook("Club", "circle");
    setActiveBook(book.id);
    setBookSharing(book.id, true);
    const ownerVault = owner.manager.get(book.roomId)!;
    expect(ownerVault.configure("off")).toBe(true);
    const oldInvite = new URL(bookInviteUrl(book.roomId, ownerVault.getView().config)).hash;
    expect(ownerVault.configure("custom", "current-provider")).toBe(true);
    const currentInvite = new URL(bookInviteUrl(book.roomId, ownerVault.getView().config)).hash;
    const time = new Date().toISOString();
    upsertEntry({ id: "club-dues", description: "Dues", date: time.slice(0, 10), lines: [], source: "manual", createdAt: time, updatedAt: time });
    await ownerVault.saveNow();
    expect(ownerVault.getView()).toMatchObject({ status: "saved", lastSeq: 1, room: "current-provider" });
    stops.pop()!();

    const staleGuest = open(olderGuestId);
    const staleBook = follow(staleGuest, oldInvite);
    const frames: Uint8Array[] = [];
    const sender = new LedgerRoomSync({
      ...createLedgerSyncStore(staleBook.id, staleBook.roomId),
      nodeId: olderGuestId,
      send: (to, frame) => { if (to === currentGuestId) frames.push(frame); },
      peersChanged() {},
    });
    sender.setVaultCfgHandler(handlers.get(staleBook.roomId));
    await sender.receive(currentGuestId, hello);
    expect(frames.map(frame => JSON.parse(new TextDecoder().decode(frame)).channel)).not.toContain("vault-cfg");
    sender.close();
    stops.pop()!();

    const currentGuest = open(currentGuestId);
    const currentBook = follow(currentGuest, currentInvite);
    const currentVault = currentGuest.manager.get(currentBook.roomId)!;
    expect(currentVault.getView().config.room).toBe("current-provider");
    const receiver = new LedgerRoomSync({
      ...createLedgerSyncStore(currentBook.id, currentBook.roomId),
      nodeId: currentGuestId,
      send() {},
      peersChanged() {},
    });
    stops.push(() => receiver.close());
    receiver.setVaultCfgHandler(handlers.get(currentBook.roomId));
    const connect = receiver.connected(olderGuestId);
    await Promise.all(frames.map(frame => receiver.receive(olderGuestId, frame)));
    // An older app can still send its invite hint in the former revision-zero wire format.
    await receiver.receive(olderGuestId, new TextEncoder().encode(JSON.stringify({
      v: 1, channel: "vault-cfg", cfg: { mode: "off", room: "", rev: 0, by: olderGuestId },
    })));
    await connect;
    await currentVault.restoreNow();

    const { config, status } = currentVault.getView();
    expect(loadEntries().map(entry => entry.id), `Restore ended as ${status} with ${JSON.stringify(config)}`).toEqual(["club-dues"]);
  } finally {
    for (const stop of stops.reverse()) stop();
    localStorage.clear();
  }
});

it("imports a revision-zero personal backup as a hint and lets an authored config supersede it", async () => {
  localStorage.clear();
  const provider = new MemoryProvider();
  const ledgers = createLedgerVaults({ nodeId: "guest", transportFor: () => provider });
  const stop = ledgers.start();
  try {
    const roomId = "legacy-invite";
    const local = ledgers.join(roomId, "Club")!;
    const index = createIndexVaultAdapter(ledgers.publishMigratedScopes);
    const legacy = await index.snapshot();
    legacy.records.push({ kind: "book", bookId: "", id: local.id, value: local, updatedAt: 0,
      cfg: { mode: "off", room: "", rev: 0, by: "previous-guest" } });
    await index.apply(index.parse(legacy));
    await vi.waitFor(() => expect(ledgers.manager.get(roomId)!.getView().config).toEqual({ mode: "off", room: "", rev: 0, by: "" }));
    expect(handlers.get(roomId)?.current()).toBeNull();
    const converted = readIndexMetadata().scopes.find(s => s.roomId === roomId)!;
    expect(converted.config).toBeUndefined();
    expect(converted.setting).toEqual({ mode: "off", room: "" });
    expect((await index.snapshot()).records.some(r => r.id === local.id)).toBe(false);

    const authored = { mode: "custom", room: "owner-provider", rev: 1, by: "owner" };
    expect(handlers.get(roomId)!.receive(authored, "owner")).toBe(true);
    await index.apply(index.parse(legacy));
    expect(handlers.get(roomId)!.current()).toEqual(authored);
    await ledgers.manager.get(roomId)!.saveNow();
    const saved = (await index.snapshot()).records.find(r => r.id === local.id)!;
    expect(saved.cfg).toEqual(authored);
    expect(saved.hint).toBeUndefined();
  } finally {
    stop();
    localStorage.clear();
  }
});
