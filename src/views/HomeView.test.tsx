import { readFileSync } from "node:fs";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emptyLlmConfig, saveLlmConfig } from "@tik-choco/mistai/llm-config";
import { paymentMethods, quickExpenseCategories } from "../lib/accounts";
import { setLocale } from "../lib/locale";
import { loadEntries } from "../lib/store";
import { HomeView } from "./HomeView";
import { JournalView } from "./JournalView";

vi.mock("../lib/accounts", { spy: true });

let root: HTMLDivElement;
let amount: HTMLInputElement;
let submit: HTMLButtonElement;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("tc-books:locale", "ja");
  root = document.createElement("div");
  document.body.append(root);
  act(() => render(<HomeView />, root));
  amount = root.querySelector<HTMLInputElement>(".home-amount-input")!;
  submit = root.querySelector<HTMLButtonElement>('button[type="submit"]')!;
});

afterEach(() => {
  act(() => render(null, root));
  root.remove();
  localStorage.clear();
  vi.mocked(quickExpenseCategories).mockReset();
  vi.mocked(paymentMethods).mockReset();
  vi.unstubAllGlobals();
});

function enterMemo(value: string) {
  const memo = root.querySelector<HTMLInputElement>('label.home-field input[type="text"]')!;
  act(() => {
    memo.value = value;
    memo.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it.each([
  ["ja", "AIで振り分けるには、設定でAIモデルを設定してください。"],
  ["en", "Set up an AI model in Settings to get category suggestions."],
  ["zh-CN", "请先在设置中配置 AI 模型，以获取类别推荐。"],
] as const)("disables AI categorization and explains setup in %s", (locale, message) => {
  const previousLang = document.documentElement.lang;
  try {
    act(() => setLocale(locale));
    enterMemo("Coffee");
    const button = root.querySelector<HTMLButtonElement>(".home-ai-btn")!;
    expect(button.disabled).toBe(true);
    const hint = root.querySelector(".home-ai-hint")!;
    expect(hint.textContent).toBe(message);
    expect(button.getAttribute("aria-describedby")).toBe(hint.id);
  } finally {
    document.documentElement.lang = previousLang;
  }
});

it("still applies a suggestion when a model is configured", async () => {
  const config = emptyLlmConfig();
  config.providers = [{ id: "test", label: "Test", baseUrl: "https://example.test/v1", apiKey: "test" }];
  config.defaultModel = { providerId: "test", model: "test-model" };
  const category = quickExpenseCategories()[1];
  const content = JSON.stringify({ description: "Coffee", amount: 300, debitAccountId: category.id });
  const fetch = vi.fn().mockImplementation(async () => new Response(
    JSON.stringify({ choices: [{ message: { content } }] }),
    { headers: { "Content-Type": "application/json" } },
  ));
  vi.stubGlobal("fetch", fetch);

  act(() => saveLlmConfig(config));
  const button = root.querySelector<HTMLButtonElement>(".home-ai-btn")!;
  expect(button.disabled).toBe(true);
  expect(root.querySelector(".home-ai-hint")).toBeNull();
  enterMemo("Coffee 300");
  expect(button.disabled).toBe(false);

  await act(async () => button.click());
  expect(fetch).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(amount.value).toBe("300"));
  expect(root.querySelector(".home-chip-active")?.textContent).toBe(category.name);
  expect(button.disabled).toBe(false);
});

function enterAmount(value: string) {
  act(() => {
    amount.value = value;
    amount.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function addEntry() {
  submit.focus();
  act(() => submit.click());
}

it("restores the last saved category and method for each entry type", () => {
  const chips = () => root.querySelectorAll<HTMLButtonElement>(".home-chip");
  const method = () => root.querySelector<HTMLSelectElement>("select")!;
  const chooseKind = (index: number) =>
    act(() => root.querySelectorAll<HTMLButtonElement>(".home-kind-toggle button")[index].click());
  const saveWith = (methodId: string) => {
    act(() => chips()[1].click());
    act(() => {
      method().value = methodId;
      method().dispatchEvent(new Event("change", { bubbles: true }));
    });
    const category = chips()[1].textContent;
    enterAmount("1200");
    addEntry();
    return category;
  };
  const expectSelection = (category: string | null, methodId: string) => {
    expect(root.querySelector(".home-chip-active")?.textContent).toBe(category);
    expect(method().value).toBe(methodId);
  };
  const remount = () => {
    act(() => render(null, root));
    act(() => render(<HomeView />, root));
  };

  const expenseCategories = quickExpenseCategories();
  const methods = paymentMethods();
  const expenseCategory = saveWith("emoney");
  chooseKind(1);
  const incomeCategory = saveWith("bank");
  expect(loadEntries()).toHaveLength(2);

  remount();
  expectSelection(expenseCategory, "emoney");
  chooseKind(1);
  expectSelection(incomeCategory, "bank");
  chooseKind(0);
  expectSelection(expenseCategory, "emoney");

  vi.mocked(quickExpenseCategories).mockReturnValue(expenseCategories.filter((_, index) => index !== 1));
  vi.mocked(paymentMethods).mockReturnValue(methods.filter(({ id }) => id !== "emoney"));
  remount();
  expectSelection(chips()[0].textContent, "cash");
  chooseKind(1);
  expectSelection(incomeCategory, "bank");
});

function errorText(field: Element) {
  expect(field.getAttribute("aria-invalid")).toBe("true");
  const descriptions = field.getAttribute("aria-describedby")?.split(" ") ?? [];
  return descriptions.map((id) => document.getElementById(id))
    .find((description) => description?.getAttribute("role") === "alert")?.textContent;
}

it.each([
  ["ja", "入力例：1200", "金額を1円単位で入力して保存できます。事前設定は不要です。"],
  ["en", "e.g. 1200", "Enter an amount in whole yen and save. No setup needed."],
  ["zh-CN", "例如：1200", "输入整数日元金额即可保存，无需事先设置。"],
] as const)("describes the amount in %s and saves a single Journal entry", (locale, exampleText, message) => {
  const previousLang = document.documentElement.lang;
  try {
    act(() => setLocale(locale));
    const example = root.querySelector<HTMLElement>(".home-amount-label-row span")!;
    const hint = root.querySelector<HTMLElement>("p.home-amount-hint")!;
    expect(example.textContent).toBe(exampleText);
    expect(hint.textContent).toBe(message);
    expect(amount.getAttribute("aria-describedby")).toBe(`${example.id} ${hint.id}`);

    enterAmount("1200");
    addEntry();
    expect(root.querySelector("p.home-amount-hint")).toBeNull();
    expect(amount.getAttribute("aria-describedby")).toBe(example.id);

    act(() => render(<JournalView />, root));
    const rows = root.querySelectorAll("tbody tr");
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain("1,200");
  } finally {
    document.documentElement.lang = previousLang;
  }
});

it("scrolls to Quick Entry and focuses the amount from the empty state", () => {
  const button = root.querySelector<HTMLButtonElement>("button.home-empty-action")!;
  const scrollIntoView = vi.spyOn(amount.form!, "scrollIntoView");

  button.focus();
  act(() => button.click());

  expect(scrollIntoView).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(amount);
  scrollIntoView.mockRestore();
});

it.each([
  ["", "金額を入力してください"],
  ["0", "金額は1円以上の整数"],
  ["-1200", "金額は1円以上の整数"],
  ["12.5", "小数点は使えません"],
  ["１２．５", "小数点は使えません"],
  ["abc", "金額は1円以上の整数"],
  ["12,00", "金額は1円以上の整数"],
  ["9007199254740992", "金額は1円以上の整数"],
])(
  "shows how to correct the amount %j and focuses the field",
  (value, message) => {
    enterAmount(value);
    addEntry();

    expect(errorText(amount)).toContain(message);
    expect(document.activeElement).toBe(amount);
    expect(loadEntries()).toHaveLength(0);

    enterAmount("1200");
    expect(amount.hasAttribute("aria-invalid")).toBe(false);
    const hints = [...root.querySelectorAll(".home-amount-hint")].map((hint) => hint.id);
    expect(amount.getAttribute("aria-describedby")).toBe(hints.join(" "));
    expect(root.querySelector('[role="alert"]')).toBeNull();
  },
);

it.each(["１２００", "1,200", "１，２００"])("records %s as 1200 yen", (value) => {
  enterAmount(value);
  addEntry();

  const [entry] = loadEntries();
  expect(entry.lines.map(({ debit, credit }) => [debit, credit])).toEqual([[1200, 0], [0, 1200]]);
});

it("shows the full monthly totals for large yen amounts", () => {
  enterAmount("12345678");
  addEntry();
  act(() => root.querySelector<HTMLButtonElement>(".home-kind-toggle button:nth-child(2)")!.click());
  enterAmount("12345678");
  addEntry();

  const totals = root.querySelectorAll(".home-summary-value");
  expect(Array.from(totals, (total) => total.textContent)).toEqual([
    "¥12,345,678",
    "¥12,345,678",
    "+¥0",
  ]);
});

it.each([
  { categoryMissing: true, methodMissing: true },
  { categoryMissing: false, methodMissing: true },
  { categoryMissing: true, methodMissing: false },
])("links missing selections to their fields ($categoryMissing, $methodMissing)", ({
  categoryMissing,
  methodMissing,
}) => {
  if (categoryMissing) vi.mocked(quickExpenseCategories).mockReturnValue([]);
  if (methodMissing) vi.mocked(paymentMethods).mockReturnValue([]);
  enterAmount("1200");
  addEntry();

  const category = root.querySelector('[aria-label="カテゴリ"]')!;
  const method = root.querySelector("select")!;
  if (categoryMissing) expect(errorText(category)).toContain("カテゴリを選択");
  if (methodMissing) expect(errorText(method)).toContain("支払い方法を選択");
  expect(document.activeElement).toBe(categoryMissing ? category : method);
  expect(loadEntries()).toHaveLength(0);
});

it("updates quick entry labels and a visible error when the language changes", () => {
  const previousLang = document.documentElement.lang;
  try {
    addEntry();
    act(() => setLocale("en"));
    expect(submit.textContent?.trim()).toBe("Add");
    expect(errorText(amount)).toContain("Enter an amount");

    act(() => setLocale("zh-CN"));
    expect(submit.textContent?.trim()).toBe("添加");
    expect(errorText(amount)).toContain("请输入金额");

    enterAmount("1200");
    addEntry();
    expect(loadEntries()).toHaveLength(1);
  } finally {
    document.documentElement.lang = previousLang;
  }
});

it.each([
  {
    locale: "en",
    empty: "Enter an amount (for example, 1200).",
    decimal: "Enter the amount in whole yen, without decimals (for example, 1200).",
    categoryLabel: "Category",
    category: "Select a category. If none are available, check the book type.",
  },
  {
    locale: "zh-CN",
    empty: "请输入金额（例如 1200）。",
    decimal: "请以整数日元输入金额，不能使用小数（例如 1200）。",
    categoryLabel: "类别",
    category: "请选择类别。如果没有可选项，请检查账簿类型。",
  },
])("explains quick entry errors in $locale and links them to their fields", ({
  locale, empty, decimal, categoryLabel, category,
}) => {
  const previousLang = document.documentElement.lang;
  try {
    act(() => setLocale(locale));

    addEntry();
    expect(errorText(amount)).toBe(empty);
    expect(document.activeElement).toBe(amount);

    enterAmount("12.5");
    addEntry();
    expect(errorText(amount)).toBe(decimal);
    expect(loadEntries()).toHaveLength(0);

    vi.mocked(quickExpenseCategories).mockReturnValue([]);
    enterAmount("1200");
    addEntry();
    const categoryField = root.querySelector(`[aria-label="${categoryLabel}"]`)!;
    expect(errorText(categoryField)).toBe(category);
    expect(document.activeElement).toBe(categoryField);
    expect(loadEntries()).toHaveLength(0);
  } finally {
    document.documentElement.lang = previousLang;
  }
});

it.each([
  {
    locale: "en",
    labels: ["Amount", "Category", "Payment method", "Date", "Memo (optional)"],
    buttons: ["Expense", "Income", "Groceries", "Suggest a category with AI", "Add"],
    receipt: "Scan a receipt",
    cash: "Cash",
    memo: "e.g. Groceries at the supermarket",
    receiving: "Receiving account",
    salary: "Salary",
    japanese: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u,
  },
  {
    locale: "zh-CN",
    labels: ["金额", "类别", "付款方式", "日期", "备注（可选）"],
    buttons: ["支出", "收入", "食品杂货", "使用 AI 推荐类别", "添加"],
    receipt: "扫描收据",
    cash: "现金",
    memo: "例如：在超市买菜",
    receiving: "收款账户",
    salary: "工资",
    japanese: /[\p{Script=Hiragana}\p{Script=Katakana}]|収入|金額|日付|追加|現金|食費|給与/u,
  },
])("renders quick entry in $locale for expenses and income", ({
  locale, labels, buttons, receipt, cash, memo, receiving, salary, japanese,
}) => {
  const previousLang = document.documentElement.lang;
  try {
    act(() => setLocale(locale));
    const card = root.querySelector(".home-quick-card")!;
    const form = card.querySelector("form")!;
    const textOf = (element: Element) => element.textContent?.trim();

    expect([...form.querySelectorAll(".home-field-label")].map(textOf)).toEqual(labels);
    expect([...form.querySelectorAll("button")].map(textOf)).toEqual(expect.arrayContaining(buttons));
    expect(card.querySelector(".home-quick-header button")?.textContent).toContain(receipt);
    expect(form.querySelector('option[value="cash"]')?.textContent).toBe(cash);
    expect(form.querySelector("label.home-field input")?.getAttribute("placeholder")).toBe(memo);
    expect(form.textContent).not.toMatch(japanese);

    act(() => form.querySelectorAll("button")[1].click());
    expect(form.querySelector("select")?.labels?.[0]?.textContent?.trim()).toBe(receiving);
    expect(form.querySelector(".home-chip")?.textContent?.trim()).toBe(salary);
    expect(form.textContent).not.toMatch(japanese);
  } finally {
    document.documentElement.lang = previousLang;
  }
});

it.each([
  {
    locale: "en",
    month: "December 2026",
    previous: "November 2026",
    labels: ["Income", "Expense", "Net"],
    navigation: ["Previous month", "Next month"],
    back: "Back to this month",
    empty: "No transactions for December 2026 yet",
  },
  {
    locale: "zh-CN",
    month: "2026年12月",
    previous: "2026年11月",
    labels: ["收入", "支出", "结余"],
    navigation: ["上个月", "下个月"],
    back: "回到本月",
    empty: "2026年12月",
  },
  {
    locale: "ja",
    month: "2026年12月",
    previous: "2026年11月",
    labels: ["収入", "支出", "収支"],
    navigation: ["前の月", "次の月"],
    back: "今月に戻る",
    empty: "2026年12月の記録はまだありません",
  },
])("shows the month navigator and summary labels in $locale", ({
  locale, month, previous, labels, navigation, back, empty,
}) => {
  const previousLang = document.documentElement.lang;
  act(() => render(null, root));
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(2026, 11, 15, 12));
    act(() => setLocale(locale));
    act(() => render(<HomeView />, root));

    const label = root.querySelector(".home-month-label")!;
    expect(label.textContent?.trim()).toBe(month);
    expect(label.getAttribute("title")).toBe(back);
    expect([...root.querySelectorAll(".home-month-btn")].map((b) => b.getAttribute("aria-label")))
      .toEqual(navigation);
    expect([...root.querySelectorAll(".home-summary-label")].map((l) => l.textContent))
      .toEqual(labels);
    expect(root.querySelector(".home-empty-title")?.textContent).toContain(empty);

    act(() => root.querySelector<HTMLButtonElement>(".home-month-btn")!.click());
    expect(label.textContent?.trim()).toBe(previous);
  } finally {
    vi.useRealTimers();
    document.documentElement.lang = previousLang;
  }
});

it("gives the month navigator buttons a touch target of at least 44px", () => {
  // jsdom does not lay out CSS, so check the declared sizes in the stylesheet.
  const css = readFileSync(`${process.cwd()}/src/styles/home.css`, "utf8");
  const block = (selector: string) => {
    const start = css.indexOf(`${selector} {`);
    expect(start).toBeGreaterThanOrEqual(0);
    return css.slice(start, css.indexOf("}", start));
  };
  const px = (body: string, prop: string) =>
    Number(body.match(new RegExp(`(?:^|\\s)${prop}:\\s*(-?\\d+)px`))?.[1]);

  const btn = block(".home-month-btn");
  const hit = block(".home-month-btn::before");
  expect(btn).toMatch(/position:\s*relative/);
  expect(hit).toMatch(/position:\s*absolute/);
  // The pseudo-element is positioned from the padding box (size minus border).
  const border = Number(btn.match(/border:\s*(\d+)px/)?.[1] ?? 0);
  const inset = -px(hit, "inset");
  for (const prop of ["width", "height"]) {
    expect(px(btn, prop) - 2 * border + 2 * inset).toBeGreaterThanOrEqual(44);
  }
  // The extra area stays within half the 12px navigator gap, so it never overlaps the month label.
  expect(inset - border).toBeLessThanOrEqual(6);
});
