import { beforeEach, expect, it, vi } from "vitest";
import type { JournalEntry } from "../../types";
import { deleteEntry, dismissReplacedEntry, getActiveBook, loadEntries, loadReplacedEntries, restoreReplacedEntry, setBookSharing, upsertEntry } from "../store";
import { createVaultAdapter } from "./adapter";
import { createIndexVaultAdapter } from "./indexAdapter";
import { createLedgerSyncStore } from "./ledger";

const REPLACED = "tc-books:journal-replaced-v1:";
const start = Date.parse("2026-11-01T00:00:00.000Z");
const entry = (description: string, id = "dues", amount = 100): JournalEntry => ({
  id, description, date: "2026-11-01", source: "manual",
  lines: [{ accountId: "food", debit: amount, credit: 0 }, { accountId: "cash", debit: 0, credit: amount }],
  createdAt: new Date(start).toISOString(), updatedAt: new Date().toISOString(),
});

type Device = Record<string, string>;
function save(): Device { return { ...localStorage }; }
function open(device: Device) {
  localStorage.clear();
  for (const [key, value] of Object.entries(device)) localStorage.setItem(key, value);
}
function ledger() {
  const book = getActiveBook();
  return createLedgerSyncStore(book.id, book.roomId);
}
const kept = () => loadReplacedEntries(getActiveBook().id).map(item => item.entry.description);

/** Runs `edit` offline on each device in turn, a minute apart, then exchanges both states. */
async function editOffline(first: () => void, second: () => void): Promise<[Device, Device]> {
  upsertEntry(entry("original"));
  const shared = save();
  vi.setSystemTime(start + 60_000);
  first();
  const a = save(), fromA = await ledger().snapshot();
  open(shared);
  vi.setSystemTime(start + 120_000);
  second();
  const fromB = await ledger().snapshot();
  await ledger().apply(fromA);
  const b = save();
  open(a);
  await ledger().apply(fromB);
  return [save(), b];
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ now: start, toFake: ["Date"] });
  return () => vi.useRealTimers();
});

it("keeps the version that lost when two devices edited the same entry offline", async () => {
  const [a, b] = await editOffline(() => upsertEntry(entry("edit on A", "dues", 300)), () => upsertEntry(entry("edit on B")));
  open(b);
  expect(loadEntries().map(e => e.description)).toEqual(["edit on B"]);
  open(a);
  expect(loadEntries().map(e => e.description)).toEqual(["edit on B"]);
  expect(loadReplacedEntries(getActiveBook().id)).toMatchObject([{ deleted: false, entry: { description: "edit on A", lines: [{ debit: 300 }, { credit: 300 }] } }]);
});

it("brings the lost version back on both devices and keeps the one it replaces", async () => {
  const [a, b] = await editOffline(() => upsertEntry(entry("edit on A")), () => upsertEntry(entry("edit on B")));
  open(a);
  vi.setSystemTime(start + 180_000);
  const { id } = getActiveBook();
  expect(restoreReplacedEntry(id, loadReplacedEntries(id)[0])).toBe(true);
  expect(loadEntries().map(e => e.description)).toEqual(["edit on A"]);
  expect(kept()).toEqual(["edit on B"]);
  const fromA = await ledger().snapshot();
  open(b);
  await ledger().apply(fromA);
  expect(loadEntries().map(e => e.description)).toEqual(["edit on A"]);
  expect(kept()).toEqual(["edit on B"]);
});

it("keeps an edit that a later deletion on the other device removed, and can revive it", async () => {
  const [a] = await editOffline(() => upsertEntry(entry("edit on A")), () => deleteEntry("dues"));
  open(a);
  expect(loadEntries()).toEqual([]);
  const { id } = getActiveBook();
  const [item] = loadReplacedEntries(id);
  expect(item).toMatchObject({ deleted: true, entry: { description: "edit on A" } });
  expect(restoreReplacedEntry(id, item)).toBe(true);
  expect(loadEntries().map(e => e.description)).toEqual(["edit on A"]);
  expect(loadReplacedEntries(id)).toEqual([]);
  expect((await ledger().snapshot()).state.tombstones).toEqual([]);
});

it("records nothing for new entries, unchanged entries or repeated deliveries", async () => {
  const empty = save();
  upsertEntry(entry("original"));
  const shared = save(), first = await ledger().snapshot();
  open({ ...empty, "tc-books:books-v1": shared["tc-books:books-v1"] });
  await ledger().apply(first);
  expect(loadEntries()).toHaveLength(1);
  // The same content with a later timestamp is not a different version.
  open(shared);
  vi.setSystemTime(start + 60_000);
  upsertEntry(entry("original"));
  const touched = await ledger().snapshot();
  upsertEntry(entry("edit"));
  vi.setSystemTime(start + 120_000);
  const edited = await ledger().snapshot();
  open(shared);
  await ledger().apply(touched);
  expect(kept()).toEqual([]);
  await ledger().apply(edited);
  await ledger().apply(edited);
  expect(kept()).toEqual(["original"]);
});

it("keeps the replaced version when a full backup is restored over it", async () => {
  upsertEntry(entry("original"));
  const local = save();
  vi.setSystemTime(start + 60_000);
  upsertEntry(entry("from the backup"));
  const backup = await createVaultAdapter().snapshot();
  open(local);
  await createVaultAdapter().apply(backup);
  expect(loadEntries().map(e => e.description)).toEqual(["from the backup"]);
  expect(kept()).toEqual(["original"]);
});

it("keeps both versions and the earlier history when two local copies of a ledger are combined", async () => {
  const original = getActiveBook();
  const adapter = createIndexVaultAdapter(async () => {});
  const older = { ...original, id: "z", createdAt: "2023-01-01T00:00:00Z" }, copy = { ...original, id: "a", createdAt: "2024-01-01T00:00:00Z" };
  localStorage.setItem("tc-books:books-v1", JSON.stringify({ v: 1, books: [copy, older], activeBookId: "a" }));
  upsertEntry(entry("in the copy"), "a");
  localStorage.setItem(REPLACED + "a", JSON.stringify([{ entry: entry("earlier"), at: new Date().toISOString() }]));
  vi.setSystemTime(start + 60_000);
  upsertEntry(entry("in the older"), "z");
  await adapter.snapshot();
  expect(getActiveBook().id).toBe("z");
  expect(loadEntries().map(e => e.description)).toEqual(["in the older"]);
  expect(kept()).toEqual(["in the copy", "earlier"]);
  expect(localStorage.getItem(REPLACED + "a")).toBeNull();
});

it("leaves the journal untouched when the history cannot be stored", async () => {
  upsertEntry(entry("original"));
  const shared = save();
  vi.setSystemTime(start + 60_000);
  upsertEntry(entry("remote edit"));
  const remote = await ledger().snapshot();
  open(shared);
  vi.stubGlobal("localStorage", new Proxy(localStorage, {
    get(target, property) {
      if (property === "setItem") return (key: string, value: string) => {
        if (key.startsWith(REPLACED)) throw new DOMException("full", "QuotaExceededError");
        target.setItem(key, value);
      };
      const result: unknown = Reflect.get(target, property, target);
      return typeof result === "function" ? result.bind(target) : result;
    },
  }));
  try { await expect(ledger().apply(remote)).rejects.toThrow("full"); } finally { vi.unstubAllGlobals(); }
  expect(loadEntries().map(e => e.description)).toEqual(["original"]);
});

it("survives stopping sharing, can be dismissed, and is bounded", async () => {
  const [a] = await editOffline(() => upsertEntry(entry("edit on A")), () => upsertEntry(entry("edit on B")));
  open(a);
  const { id } = getActiveBook();
  setBookSharing(id, true);
  setBookSharing(id, false);
  expect(kept()).toEqual(["edit on A"]);
  dismissReplacedEntry(id, loadReplacedEntries(id)[0]);
  expect(kept()).toEqual([]);

  for (let i = 0; i < 3; i++) upsertEntry(entry(`new ${i}`, `new-${i}`));
  localStorage.setItem(REPLACED + id, JSON.stringify(Array.from({ length: 1000 }, (_, i) => ({ entry: entry(`old ${i}`, `old-${i}`), at: new Date().toISOString() }))));
  const before = save();
  vi.setSystemTime(start + 240_000);
  for (let i = 0; i < 3; i++) deleteEntry(`new-${i}`);
  const remote = await ledger().snapshot();
  open(before);
  await ledger().apply(remote);
  expect(kept()).toHaveLength(1000);
  expect(kept().slice(0, 4).sort()).toEqual(["new 0", "new 1", "new 2", "old 999"]);
  expect(kept().at(-1)).toBe("old 3");
});
