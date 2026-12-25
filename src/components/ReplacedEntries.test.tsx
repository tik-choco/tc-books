import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildQuickEntry } from "../lib/journal";
import { setLocale } from "../lib/locale";
import { getActiveBook, loadEntries, upsertEntry } from "../lib/store";
import { createLedgerSyncStore } from "../lib/vault/ledger";
import { JournalView } from "../views/JournalView";

let root: HTMLDivElement;
beforeEach(() => {
  localStorage.clear();
  setLocale("en");
  root = document.createElement("div");
  document.body.append(root);
});
afterEach(() => {
  act(() => render(null, root));
  root.remove();
  vi.unstubAllGlobals();
});

it("shows a version that a sync replaced and brings it back", async () => {
  const entry = { ...buildQuickEntry({ kind: "expense", date: "2026-11-01", amount: 1200, categoryAccountId: "food", methodAccountId: "cash", description: "Lunch" }) };
  upsertEntry(entry);
  act(() => render(<JournalView />, root));
  expect(root.querySelector("details")).toBeNull();

  const book = getActiveBook();
  const ledger = createLedgerSyncStore(book.id, book.roomId);
  const { state, cids } = await ledger.snapshot();
  const records = state.records.map(record => record.kind === "entry"
    ? { ...record, updatedAt: record.updatedAt + 1000, value: { ...entry, description: "Dinner" } } : record);
  await act(() => ledger.apply({ state: { ...state, records }, cids }));

  const details = root.querySelector("details")!;
  expect(root.querySelector("tbody")!.textContent).toContain("Dinner");
  expect(details.textContent).toContain("Entries replaced by another device (1)");
  expect(details.textContent).toContain("2026-11-01 Lunch");
  expect(details.textContent).toContain("Groceries ¥1,200 / Cash ¥1,200");
  act(() => details.querySelector<HTMLButtonElement>("li button")!.click());
  expect(loadEntries().map(e => e.description)).toEqual(["Lunch"]);
  expect(root.querySelector("li")!.textContent).toContain("Dinner");

  vi.stubGlobal("confirm", () => true);
  act(() => root.querySelector<HTMLButtonElement>('button[aria-label="Remove from history"]')!.click());
  expect(root.querySelector("details")).toBeNull();
});
