import { render } from "preact";
import { act } from "preact/test-utils";
import { expect, it, vi } from "vitest";
import { App } from "./app";
import { setLocale } from "./lib/locale";
import { markOnboardingDone } from "./lib/onboarding";
import { createBook, DEFAULT_BOOK_ID, renameBook } from "./lib/store";

vi.mock("@tik-choco/mistai/preact", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tik-choco/mistai/preact")>(),
  useRoomProviders: vi.fn(),
}));

it("updates all main navigation labels when the display language changes", () => {
  const root = document.createElement("div");
  const previousLang = document.documentElement.lang;
  document.body.append(root);

  try {
    markOnboardingDone();
    setLocale("ja");
    act(() => render(<App />, root));
    const labels = () => Array.from(root.querySelectorAll("nav button"), (button) => button.textContent);
    const bookLabel = () => root.querySelector(".book-switcher-label")?.textContent;
    expect(labels()).toEqual(["家計簿", "仕訳帳", "元帳", "レポート", "領収書", "設定"]);
    expect(bookLabel()).toBe("家計");

    act(() => setLocale("en"));
    expect(labels()).toEqual(["Household Book", "Journal", "Ledger", "Reports", "Receipts", "Settings"]);
    expect(bookLabel()).toBe("Household");

    act(() => setLocale("zh-CN"));
    expect(labels()).toEqual(["家庭账簿", "日记账", "总账", "报表", "收据", "设置"]);
    expect(bookLabel()).toBe("家庭");

    act(() => {
      createBook("家計", "household");
      root.querySelector<HTMLButtonElement>(".book-switcher-trigger")!.click();
    });
    const bookOptions = () => Array.from(root.querySelectorAll('[role="option"]'), (option) => option.textContent);
    expect(bookOptions()).toEqual(["家庭", "家計"]);

    act(() => renameBook(DEFAULT_BOOK_ID, "My Budget"));
    expect(bookLabel()).toBe("My Budget");
    expect(bookOptions()).toEqual(["My Budget", "家計"]);
  } finally {
    act(() => render(null, root));
    root.remove();
    localStorage.clear();
    document.documentElement.lang = previousLang;
  }
});

it.each([
  ["ja", "TC Books へようこそ！", "閉じる", "はじめる", "戻る", "次へ", "準備完了です！", "完了"],
  ["en", "Welcome to TC Books!", "Close", "Get started", "Back", "Next", "You're ready to go!", "Done"],
  ["zh-CN", "欢迎使用 TC Books！", "关闭", "开始", "返回", "下一步", "准备就绪！", "完成"],
] as const)("shows the first-run setup in %s", (locale, welcome, close, start, back, next, ready, done) => {
  const root = document.createElement("div");
  const previousLang = document.documentElement.lang;
  document.body.append(root);

  try {
    setLocale(locale);
    act(() => render(<App />, root));
    const dialog = root.querySelector('[role="dialog"]')!;
    const title = () => dialog.querySelector(".ob-title")?.textContent;
    const actions = () => Array.from(dialog.querySelectorAll<HTMLButtonElement>("footer button"));
    const labels = () => actions().map((button) => button.textContent);

    expect(title()).toBe(welcome);
    expect(dialog.querySelector("button.ob-close")?.getAttribute("aria-label")).toBe(close);
    expect(labels()).toContain(start);
    act(() => actions().find((button) => button.textContent === start)!.click());

    expect(labels()).toEqual([back, next]);
    act(() => actions()[1].click());

    expect(title()).toBe(ready);
    expect(labels()).toEqual([back, done]);
    act(() => actions()[1].click());
    expect(root.querySelector('[role="dialog"]')).toBeNull();
  } finally {
    act(() => render(null, root));
    root.remove();
    localStorage.clear();
    document.documentElement.lang = previousLang;
  }
});

it.each([
  ["ja", "最初の支出を記録する"],
  ["en", "Record your first expense"],
  ["zh-CN", "记录第一笔支出"],
] as const)("starts a manual expense from the welcome dialog in %s", (locale, action) => {
  const root = document.createElement("div");
  const previousLang = document.documentElement.lang;
  const previousUrl = window.location.href;
  document.body.append(root);

  try {
    localStorage.clear();
    window.history.replaceState(null, "", locale === "en" ? "#/settings" : "#/home");
    setLocale(locale);
    act(() => render(<App />, root));
    const dialog = root.querySelector('[role="dialog"]')!;
    const button = Array.from(dialog.querySelectorAll("button")).find((button) => button.textContent === action);
    expect(button).toBeDefined();
    act(() => button!.click());

    expect(root.querySelector('[role="dialog"]')).toBeNull();
    const amount = root.querySelector<HTMLInputElement>(".home-amount-input")!;
    expect(document.activeElement).toBe(amount);
    expect(root.querySelector(".home-kind-btn-active-expense")).not.toBeNull();

    act(() => {
      amount.value = "1234";
      amount.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => amount.form!.requestSubmit());
    act(() => root.querySelector<HTMLButtonElement>("#app-tab-journal")!.click());
    expect(root.textContent).toContain("1,234");
  } finally {
    act(() => render(null, root));
    root.remove();
    localStorage.clear();
    window.history.replaceState(null, "", previousUrl);
    document.documentElement.lang = previousLang;
  }
});
