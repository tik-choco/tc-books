import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { standardAccountsFor } from "../lib/accounts";
import { buildQuickEntry, todayYmd } from "../lib/journal";
import { setLocale } from "../lib/locale";
import { DEFAULT_BOOK_ID, upsertCustomAccount, upsertEntry } from "../lib/store";
import { HomeView } from "./HomeView";
import { JournalView } from "./JournalView";

let root: HTMLDivElement;
const originalLang = document.documentElement.lang;

function addExpense(categoryAccountId: string, amount: number) {
  upsertEntry(buildQuickEntry({
    kind: "expense",
    date: todayYmd(),
    amount,
    categoryAccountId,
    methodAccountId: "cash",
    description: "Lunch",
  }));
}

function homeCategoryNames(): string[] {
  return [...root.querySelectorAll(".home-breakdown-name")].map((el) => el.textContent ?? "");
}

function journalAccountNames(): string[] {
  return [...root.querySelectorAll(".jv-account")].map((el) => el.textContent ?? "");
}

function renderViews() {
  act(() => render(<><HomeView /><JournalView /></>, root));
}

beforeEach(() => {
  localStorage.clear();
  setLocale("ja");
  root = document.createElement("div");
  document.body.append(root);
});

afterEach(() => {
  act(() => render(null, root));
  root.remove();
  document.documentElement.lang = originalLang;
  localStorage.clear();
});

describe("Home category breakdown and Journal show the same account name", () => {
  it.each([
    ["ja", "食費"],
    ["en", "Groceries"],
    ["zh-CN", "食品杂货"],
  ] as const)("shows the standard expense account in %s", (locale, food) => {
    addExpense("food", 1234);
    act(() => setLocale(locale));
    renderViews();

    expect(homeCategoryNames()).toEqual([food]);
    expect(root.querySelector(".home-recent-category")?.textContent).toBe(food);
    expect(journalAccountNames()).toContain(food);
  });

  it("uses user-created and renamed account names in every language", () => {
    upsertCustomAccount({ id: "my-hobby", code: "599", name: "Hobby 趣味", type: "expense", isCustom: true });
    const food = standardAccountsFor("household").find((account) => account.id === "food")!;
    upsertCustomAccount({ ...food, name: "Family groceries" });
    addExpense("food", 1234);
    addExpense("my-hobby", 800);
    renderViews();

    for (const locale of ["ja", "en", "zh-CN"] as const) {
      act(() => setLocale(locale));
      expect(homeCategoryNames()).toEqual(["Family groceries", "Hobby 趣味"]);
      expect(journalAccountNames()).toContain("Family groceries");
      expect(journalAccountNames()).toContain("Hobby 趣味");
    }
  });

  it("does not rewrite stored entries or accounts when the language changes", () => {
    upsertCustomAccount({ id: "my-hobby", code: "599", name: "趣味", type: "expense", isCustom: true });
    addExpense("food", 1234);
    const entryKey = `tc-books:journal-v1:${DEFAULT_BOOK_ID}`;
    const accountKey = `tc-books:accounts-v1:${DEFAULT_BOOK_ID}`;
    const entries = localStorage.getItem(entryKey);
    const accounts = localStorage.getItem(accountKey);
    expect(entries).not.toBeNull();
    expect(accounts).not.toBeNull();

    renderViews();
    act(() => setLocale("en"));
    expect(homeCategoryNames()).toEqual(["Groceries"]);
    expect(journalAccountNames()).toContain("Groceries");
    act(() => setLocale("zh-CN"));
    expect(homeCategoryNames()).toEqual(["食品杂货"]);
    expect(journalAccountNames()).toContain("食品杂货");
    expect(localStorage.getItem(entryKey)).toBe(entries);
    expect(localStorage.getItem(accountKey)).toBe(accounts);
  });
});
