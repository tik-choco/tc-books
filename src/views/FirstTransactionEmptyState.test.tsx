import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildQuickEntry, todayYmd } from "../lib/journal";
import { upsertEntry } from "../lib/store";
import { JournalView } from "./JournalView";
import { LedgerView } from "./LedgerView";
import { ReportsView } from "./ReportsView";

let root: HTMLDivElement;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("tc-books:locale", "ja");
  root = document.createElement("div");
  document.body.append(root);
});

afterEach(() => {
  act(() => render(null, root));
  root.remove();
  localStorage.clear();
});

const guidance = "家計簿で最初の支出か収入を追加してください。";

it.each([
  { name: "仕訳帳", View: JournalView },
  { name: "元帳", View: LedgerView },
  ...["収支グラフ", "試算表", "貸借対照表", "損益計算書"].map((name) => ({
    name,
    View: ReportsView,
    reportTab: name,
  })),
])("$name guides users to quick entry until the first transaction is added", (row) => {
  const { View } = row;
  act(() => render(<View />, root));
  if ("reportTab" in row) {
    const tab = [...root.querySelectorAll("button")].find((button) => button.textContent === row.reportTab)!;
    act(() => tab.click());
  }

  expect(root.textContent).toContain(guidance);
  expect(root.querySelector('a[href="#/home"]')?.textContent).toBe("家計簿のクイック入力へ");

  act(() => upsertEntry(buildQuickEntry({
    kind: "expense",
    date: todayYmd(),
    amount: 500,
    categoryAccountId: "food",
    methodAccountId: "cash",
    description: "昼食",
  })));

  expect(root.textContent).not.toContain(guidance);
  expect(root.querySelector('a[href="#/home"]')).toBeNull();
});
