import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildQuickEntry, todayYmd } from "../lib/journal";
import { getLocale, setLocale } from "../lib/locale";
import { upsertEntry } from "../lib/store";
import { JournalView } from "./JournalView";
import { LedgerView } from "./LedgerView";
import { ReportsView } from "./ReportsView";

let root: HTMLDivElement;
const originalLocale = getLocale();

beforeEach(() => {
  localStorage.clear();
  setLocale("ja");
  root = document.createElement("div");
  document.body.append(root);
  upsertEntry(buildQuickEntry({
    kind: "expense",
    date: todayYmd(),
    amount: 500,
    categoryAccountId: "food",
    methodAccountId: "cash",
    description: "Lunch",
  }));
  act(() => render(<><JournalView /><LedgerView /><ReportsView /></>, root));
  const trialTab = [...root.querySelectorAll("button")].find((button) => button.textContent === "試算表");
  expect(trialTab).toBeDefined();
  act(() => trialTab!.click());
});

afterEach(() => {
  act(() => render(null, root));
  root.remove();
  setLocale(originalLocale);
  localStorage.clear();
});

it.each([
  {
    locale: "en",
    journal: ["Date", "Description", "Debit account and amount", "Credit account and amount", "Source", "Actions"],
    ledger: ["Date", "Description", "Offset account", "Debit", "Credit", "Balance"],
    trial: ["Account code", "Account", "Total debit", "Total credit", "Balance"],
    reportTitle: "Trial Balance",
    cash: "Cash",
  },
  {
    locale: "zh-CN",
    journal: ["日期", "摘要", "借方科目及金额", "贷方科目及金额", "来源", "操作"],
    ledger: ["日期", "摘要", "对方科目", "借方", "贷方", "余额"],
    trial: ["科目代码", "科目", "借方合计", "贷方合计", "余额"],
    reportTitle: "试算平衡表",
    cash: "现金",
  },
])("updates accounting tables when switching the display language to $locale", ({
  locale, journal, ledger, trial, reportTitle, cash,
}) => {
  act(() => setLocale(locale));

  expect([...root.querySelectorAll("table")].map((table) =>
    [...table.querySelectorAll("th")].map((header) => header.textContent),
  )).toEqual([journal, ledger, trial]);
  expect(root.querySelector(".rpt-section-title")?.textContent).toBe(reportTitle);
  expect([...root.querySelectorAll(".jv-account")].map((account) => account.textContent)).toContain(cash);
  expect(root.querySelector(".ledger-account-item--active .ledger-account-name")?.textContent).toBe(cash);
  expect([...root.querySelectorAll(".rpt-page tbody td")].map((cell) => cell.textContent)).toContain(cash);
});
