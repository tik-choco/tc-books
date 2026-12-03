import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { paymentMethods, quickExpenseCategories } from "../lib/accounts";
import { setLocale } from "../lib/locale";
import { loadEntries } from "../lib/store";
import { HomeView } from "./HomeView";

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

function errorText(field: Element) {
  expect(field.getAttribute("aria-invalid")).toBe("true");
  return document.getElementById(field.getAttribute("aria-describedby")!)?.textContent;
}

it.each(["", "0", "-1200", "12.5", "abc", "12,00", "9007199254740992"])(
  "shows how to correct the amount %j and focuses the field",
  (value) => {
    enterAmount(value);
    addEntry();

    expect(errorText(amount)).toContain("金額は1円以上の整数");
    expect(document.activeElement).toBe(amount);
    expect(loadEntries()).toHaveLength(0);

    enterAmount("1200");
    expect(amount.hasAttribute("aria-invalid")).toBe(false);
    expect(amount.hasAttribute("aria-describedby")).toBe(false);
    expect(root.querySelector('[role="alert"]')).toBeNull();
  },
);

it.each(["１２００", "1,200", "１，２００"])("records %s as 1200 yen", (value) => {
  enterAmount(value);
  addEntry();

  const [entry] = loadEntries();
  expect(entry.lines.map(({ debit, credit }) => [debit, credit])).toEqual([[1200, 0], [0, 1200]]);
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
    expect(errorText(amount)).toContain("Enter a whole amount of at least 1 yen");

    act(() => setLocale("zh-CN"));
    expect(submit.textContent?.trim()).toBe("添加");
    expect(errorText(amount)).toContain("请输入至少 1 日元");

    enterAmount("1200");
    addEntry();
    expect(loadEntries()).toHaveLength(1);
  } finally {
    document.documentElement.lang = previousLang;
  }
});
