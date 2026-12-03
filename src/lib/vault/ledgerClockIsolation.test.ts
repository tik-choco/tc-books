import { expect, it, vi } from "vitest";
import { LedgerRoomSync } from "../ledgerSync";
import { createBook, getActiveBook, loadEntries, setActiveBook, upsertEntry } from "../store";
import { createLedgerSyncStore } from "./ledger";
import { FUTURE_WINDOW } from "./metadata";

it("still syncs ordinary edits in other ledgers after syncing with a fast-clock peer", async () => {
  localStorage.clear();
  const now = new Date();
  vi.setSystemTime(now);
  const affected = getActiveBook();
  const other = createBook("Separate", "circle");
  const codec = new TextEncoder();
  const first = new LedgerRoomSync({
    nodeId: "client", ...createLedgerSyncStore(affected.id, affected.roomId), send() {}, peersChanged() {},
  });
  const outgoing: Uint8Array[] = [];
  const second = new LedgerRoomSync({
    nodeId: "client", ...createLedgerSyncStore(other.id, other.roomId),
    send(to, bytes) { if (to === null) outgoing.push(bytes); }, peersChanged() {},
  });
  const apply = vi.fn(async () => {});
  const recipient = new LedgerRoomSync({
    nodeId: "second-device", async snapshot() { return { state: { v: 1, records: [], tombstones: [] }, cids: new Map() }; },
    apply, send() {}, peersChanged() {},
  });
  const date = now.toISOString();
  const entry = { id: "normal", description: "Normal local edit", date: date.slice(0, 10), lines: [], source: "manual" as const, createdAt: date, updatedAt: date };
  try {
    await first.connected("fast-clock");
    await first.receive("fast-clock", codec.encode(JSON.stringify({
      v: 1, channel: "records", items: [[{
        kind: "entry", bookId: "ledger", id: "normal", updatedAt: now.getTime() + FUTURE_WINDOW - 1000, value: entry,
      }]],
    })));
    expect(loadEntries()).toHaveLength(1);

    setActiveBook(other.id);
    upsertEntry(entry);
    await second.connected("second-device");
    await second.flush();
    expect(outgoing).not.toHaveLength(0);

    // A different device is two seconds behind the sender.
    vi.setSystemTime(now.getTime() - 2000);
    await recipient.connected("client");
    for (const frame of outgoing) await recipient.receive("client", frame);
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({
      state: expect.objectContaining({ records: expect.arrayContaining([expect.objectContaining({ kind: "entry", id: entry.id })]) }),
    }));
  } finally {
    first.close();
    second.close();
    recipient.close();
    vi.useRealTimers();
  }
});
