import { afterEach, beforeEach, expect, it, vi } from "vitest";

const transport = vi.hoisted(() => ({
  open: new Set<string>(),
  failed: new Set<string>(),
  peak: 0,
}));
vi.mock("./mistClient", () => ({ localNodeId: () => "local-node" }));
vi.mock("./network", () => ({
  ledgerRoomTransport: (roomId: string) => ({
    async join() {
      if (transport.failed.has(roomId)) throw new Error("Test signaling failure");
      transport.open.add(roomId);
      transport.peak = Math.max(transport.peak, transport.open.size);
    },
    send() {},
    close() { transport.open.delete(roomId); },
  }),
}));

import { ledgerSyncStatus, startLedgerSync } from "./ledgerNetwork";
import { createBook, getActiveBook, joinBookByRoomId, setActiveBook, setBookSharing, upsertEntry } from "./store";
import { readIndexMetadata, writeIndexMetadata } from "./vault/indexMetadata";
import { createLedgerSyncStore } from "./vault/ledger";
import { createLedgerVaults } from "./vault/scopeManager";
import { MemoryProvider } from "@tik-choco/mistvault/testing";

beforeEach(() => {
  localStorage.clear();
  transport.open.clear();
  transport.failed.clear();
  transport.peak = 0;
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("keeps the active and most recently updated ledgers connected within the room limit", async () => {
  const active = getActiveBook();
  const books = Array.from({ length: 34 }, (_, i) => createBook(`Ledger ${i}`, "circle"));
  const oldest = books[0];
  setActiveBook(oldest.id);
  const now = new Date().toISOString();
  upsertEntry({ id: "recent", description: "", date: now.slice(0, 10), lines: [], source: "manual", createdAt: now, updatedAt: now });
  setActiveBook(active.id);
  const stop = startLedgerSync();
  try {
    expect(transport.open.size).toBe(32);
    expect(transport.open.has(active.roomId)).toBe(true);
    expect(transport.open.has(oldest.roomId)).toBe(true);
    expect(transport.open.has(books.at(-1)!.roomId)).toBe(true);
    expect(ledgerSyncStatus(books[1].roomId).phase).toBe("paused");
    setActiveBook(books[1].id);
    expect(transport.open.has(books[1].roomId)).toBe(true);
    setBookSharing(books[1].id, true);
    setBookSharing(books[1].id, false);
    expect(transport.open.has(books[1].roomId)).toBe(false);
    expect(transport.open.has(getActiveBook().roomId)).toBe(true);
    expect(transport.peak).toBe(32);
  } finally { stop(); }
  expect(transport.open.size).toBe(0);
});

it("retries a failed room join without blocking the other books", async () => {
  const roomId = getActiveBook().roomId;
  const other = createBook("Other", "business").roomId;
  transport.failed.add(roomId);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const stop = startLedgerSync();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(ledgerSyncStatus(roomId).phase).toBe("unavailable");
    expect(ledgerSyncStatus(other).phase).toBe("ready");
    transport.failed.delete(roomId);
    await vi.advanceTimersByTimeAsync(5000);
    expect(ledgerSyncStatus(roomId).phase).toBe("ready");
  } finally { stop(); }
});

it.each(["pending", "confirmed"])("excludes a revoked room from joins and both transports during a %s rotation", async phase => {
  const old = getActiveBook();
  const edge = { oldRoomId: old.roomId, newRoomId: "replacement", at: Date.now() };
  const meta = readIndexMetadata();
  if (phase === "pending") meta.pendingRotations = [edge];
  else meta.rotations = [edge];
  writeIndexMetadata(meta);
  const ledgers = createLedgerVaults({ nodeId: "owner", transportFor: () => new MemoryProvider() });
  const close = ledgers.start();
  const stop = startLedgerSync();
  try {
    expect(ledgers.join(old.roomId, "Old invite", { mode: "auto", room: "" })).toBeNull();
    expect(joinBookByRoomId(old.roomId, "Pasted ID")).toBeNull();
    expect(transport.open.has(old.roomId)).toBe(false);
    expect(ledgers.manager.get(old.roomId)).toBeUndefined();
    expect((await createLedgerSyncStore(old.id, old.roomId).snapshot()).state.records).toEqual([]);
  } finally { stop(); close(); }
});
