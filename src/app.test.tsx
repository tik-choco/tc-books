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
  ["ja", "帳簿を切り替え", "ダークテーマに切り替え", "ライトテーマに切り替え", "帳簿一覧", "新しい帳簿",
    ["帳簿名", "種別"], "例: 〇〇サークル", ["家庭用", "サークル用", "会社・事業用"], ["キャンセル", "作成"]],
  ["en", "Switch ledger", "Switch to dark theme", "Switch to light theme", "Ledgers", "New ledger",
    ["Ledger name", "Type"], "e.g. Photography Club", ["Household", "Club", "Business"], ["Cancel", "Create"]],
  ["zh-CN", "切换账簿", "切换到深色主题", "切换到浅色主题", "账簿列表", "新建账簿",
    ["账簿名称", "类型"], "例如：摄影社", ["家庭", "社团", "企业"], ["取消", "创建"]],
] as const)("localizes the header controls in %s", (locale, switchBook, dark, light, list, newBook, fields, example, kinds, formActions) => {
  const root = document.createElement("div");
  const previousLang = document.documentElement.lang;
  const previousTheme = document.documentElement.dataset.theme;
  document.body.append(root);

  try {
    localStorage.clear();
    markOnboardingDone();
    // Start in another language so this also covers switching while mounted.
    setLocale(locale === "en" ? "ja" : "en");
    act(() => render(<App />, root));
    act(() => setLocale(locale));
    const header = root.querySelector(".app-header")!;
    const texts = (selector: string) => Array.from(header.querySelectorAll(selector), (el) => el.textContent?.trim());

    const theme = header.querySelector<HTMLButtonElement>(".theme-toggle")!;
    expect(theme.title).toBe(dark);
    act(() => theme.click());
    expect(theme.title).toBe(light);

    const trigger = header.querySelector<HTMLButtonElement>(".book-switcher-trigger")!;
    expect(trigger.title).toBe(switchBook);
    act(() => trigger.click());
    expect(header.querySelector('[role="listbox"]')?.getAttribute("aria-label")).toBe(list);
    expect(texts(".book-switcher-new")).toEqual([newBook]);

    act(() => header.querySelector<HTMLButtonElement>(".book-switcher-new")!.click());
    expect(texts(".book-switcher-field > span")).toEqual(fields);
    expect(header.querySelector<HTMLInputElement>(".book-switcher-field input")!.placeholder).toBe(example);
    expect(texts(".book-switcher-field option")).toEqual(kinds);
    expect(texts(".book-switcher-btn")).toEqual(formActions);
  } finally {
    act(() => render(null, root));
    root.remove();
    localStorage.clear();
    document.documentElement.lang = previousLang;
    if (previousTheme === undefined) delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = previousTheme;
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
  ["ja", "最初の支出を記録する", "取引を保存しました。", "仕訳帳で見る", "2026年12月に取引を保存しました。", "保存先の月を表示"],
  ["en", "Record your first expense", "Transaction saved.", "View in Journal", "Transaction saved in December 2026.", "Show saved month"],
  ["zh-CN", "记录第一笔支出", "交易已保存。", "在日记账中查看", "交易已保存到2026年12月。", "查看保存月份"],
] as const)("starts a manual expense from the welcome dialog in %s", (locale, action, saved, view, savedInMonth, showMonth) => {
  const root = document.createElement("div");
  const previousLang = document.documentElement.lang;
  const previousUrl = window.location.href;
  document.body.append(root);

  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(2027, 0, 1, 12));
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
    const status = root.querySelector('[role="status"]')!;
    const viewEntry = () => Array.from(root.querySelectorAll("button")).find((button) => button.textContent?.trim() === view);
    const monthAction = () => Array.from(root.querySelectorAll("button")).find((button) => button.textContent?.trim() === showMonth);
    expect(status.textContent).toBe(saved);
    expect(viewEntry()).toBeDefined();
    expect(monthAction()).toBeUndefined();
    const monthLabel = root.querySelector(".home-month-label")!;
    const initialMonth = monthLabel.textContent;

    act(() => amount.form!.requestSubmit());
    expect(status.textContent).toBe("");
    expect(viewEntry()).toBeUndefined();

    act(() => {
      root.querySelector<HTMLButtonElement>(".home-kind-btn:last-child")!.click();
      const date = root.querySelector<HTMLInputElement>('input[type="date"]')!;
      date.value = "2026-12-31";
      date.dispatchEvent(new Event("input", { bubbles: true }));
      amount.value = "4321";
      amount.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => amount.form!.requestSubmit());
    expect(status.textContent).toBe(savedInMonth);
    expect(monthLabel.textContent).toBe(initialMonth);
    expect(root.querySelector(".home-summary-value")?.textContent).toBe("¥0");
    act(() => monthAction()!.click());
    expect(status.textContent).toBe(saved);
    expect(monthAction()).toBeUndefined();
    expect(root.querySelector(".home-summary-value")?.textContent).toBe("¥4,321");
    expect(root.querySelector(".home-recent-row")?.textContent).toContain("4,321");
    act(() => viewEntry()!.click());
    const rows = root.querySelectorAll(".jv-table tbody tr");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("1,234");
    expect(rows[1].textContent).toContain("2026-12-31");
    expect(rows[1].textContent).toContain("4,321");
    expect(document.activeElement).toBe(rows[1]);
  } finally {
    vi.useRealTimers();
    act(() => render(null, root));
    root.remove();
    localStorage.clear();
    window.history.replaceState(null, "", previousUrl);
    document.documentElement.lang = previousLang;
  }
});

it("opens receipt verification from the location hash and returns to the receipts list on close", async () => {
  const root = document.createElement("div");
  const previousLang = document.documentElement.lang;
  const previousUrl = window.location.href;
  document.body.append(root);

  try {
    localStorage.clear();
    markOnboardingDone();
    setLocale("en");
    window.history.replaceState(null, "", "#/verify/dummy-unreadable-code");
    await act(async () => render(<App />, root));
    const dialog = root.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute("aria-label")).toBe("Check a receipt");
    expect(dialog?.querySelector("input")?.value).toBe("dummy-unreadable-code");
    await vi.waitFor(() => expect(dialog?.querySelector('[role="alert"]')?.textContent).toBe("This verification code cannot be read."));

    act(() => dialog!.querySelector<HTMLButtonElement>(".rv-close")!.click());
    expect(window.location.hash).toBe("#/receipts");
    expect(root.querySelector('[role="dialog"]')).toBeNull();
    expect(root.querySelector(".rv-view")).not.toBeNull();
  } finally {
    act(() => render(null, root));
    root.remove();
    localStorage.clear();
    window.history.replaceState(null, "", previousUrl);
    document.documentElement.lang = previousLang;
  }
});
