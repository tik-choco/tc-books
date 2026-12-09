import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildQuickEntry, todayYmd } from "../lib/journal";
import { messages } from "../lib/messages";
import { upsertEntry } from "../lib/store";
import { HomeView } from "./HomeView";
import { JournalView } from "./JournalView";
import { LedgerView } from "./LedgerView";
import { ReportsView } from "./ReportsView";

let root: HTMLDivElement;

beforeEach(() => {
  localStorage.clear();
  root = document.createElement("div");
  document.body.append(root);
});

afterEach(() => {
  act(() => render(null, root));
  root.remove();
  localStorage.clear();
});

describe.each([
  {
    locale: "ja",
    title: "まだ取引がありません",
    guidance: "家計簿で最初の支出か収入を追加してください。",
    action: "家計簿のクイック入力へ",
  },
  {
    locale: "en",
    title: "No transactions yet",
    guidance: "Add your first expense or income in the Household Book.",
    action: "Go to Quick Entry",
  },
  {
    locale: "zh-CN",
    title: "暂无交易记录",
    guidance: "请在家庭账簿中添加第一笔支出或收入。",
    action: "前往快速录入",
  },
] as const)("$locale", ({ locale, title, guidance, action }) => {
  const t = messages[locale];

  it.each([
    { name: "Journal", View: JournalView },
    { name: "Ledger", View: LedgerView },
    ...[t.cashflowChart, t.trialBalance, t.balanceSheet, t.incomeStatement].map((name) => ({
      name,
      View: ReportsView,
      reportTab: name,
    })),
  ])("$name guides users to Quick Entry until the first transaction is added", (row) => {
    localStorage.setItem("tc-books:locale", locale);
    const { View } = row;
    act(() => render(<View />, root));
    if ("reportTab" in row) {
      const tab = [...root.querySelectorAll("button")].find((button) => button.textContent === row.reportTab)!;
      act(() => tab.click());
    }

    expect(root.textContent).toContain(title);
    expect(root.textContent).toContain(guidance);
    expect(root.querySelector('a[href="#/home"]')?.textContent).toBe(action);

    act(() => { upsertEntry(buildQuickEntry({
      kind: "expense",
      date: todayYmd(),
      amount: 500,
      categoryAccountId: "food",
      methodAccountId: "cash",
      description: "昼食",
    })); });

    expect(root.textContent).not.toContain(guidance);
    expect(root.querySelector('a[href="#/home"]')).toBeNull();
  });

  it("Household Book points users to its Quick Entry form until the first transaction is added", () => {
    localStorage.setItem("tc-books:locale", locale);
    act(() => render(<HomeView />, root));

    const title = root.querySelector(".home-empty-title")!.textContent!;
    expect(title).not.toContain("{month}");
    expect(root.querySelector(".home-empty-desc")?.textContent).toBe(t.emptyMonthHint);
    const cta = root.querySelector<HTMLButtonElement>(".home-empty-action")!;
    expect(cta.textContent).toBe(action);

    act(() => cta.click());
    expect(document.activeElement).toBe(root.querySelector(".home-amount-input"));

    act(() => { upsertEntry(buildQuickEntry({
      kind: "expense",
      date: todayYmd(),
      amount: 500,
      categoryAccountId: "food",
      methodAccountId: "cash",
      description: "昼食",
    })); });

    expect(root.querySelector(".home-empty-action")).toBeNull();
    expect(root.textContent).not.toContain(t.emptyMonthHint);
  });
});

describe("Household Book in English", () => {
  it("shows the empty month, its Quick Entry button and the breakdown without Japanese text", () => {
    localStorage.setItem("tc-books:locale", "en");
    act(() => render(<HomeView />, root));

    const month = new Intl.DateTimeFormat("en", { year: "numeric", month: "long", timeZone: "UTC" })
      .format(new Date(`${todayYmd().slice(0, 7)}-01T00:00:00Z`));
    expect(root.querySelector(".home-empty-title")?.textContent).toBe(`No transactions for ${month} yet`);
    expect(root.querySelector(".home-empty-desc")?.textContent).toBe(
      "Add your first transaction with the Quick Entry form above or by scanning a receipt.",
    );
    expect(root.querySelector(".home-empty-action")?.textContent).toBe("Go to Quick Entry");

    act(() => { upsertEntry(buildQuickEntry({
      kind: "income",
      date: todayYmd(),
      amount: 300000,
      categoryAccountId: "salary",
      methodAccountId: "cash",
      description: "Salary",
    })); });

    expect(root.querySelector(".home-breakdown-empty")?.textContent).toBe("No expenses this month yet.");
    expect(root.querySelector(".home-breakdown-subtitle")?.textContent).toBe("Income Breakdown");
  });
});
