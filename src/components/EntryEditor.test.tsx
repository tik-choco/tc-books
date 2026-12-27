import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildQuickEntry } from "../lib/journal";
import { setLocale, type Locale } from "../lib/locale";
import { DEFAULT_BOOK_ID, loadEntries, upsertEntry } from "../lib/store";
import { JournalView } from "../views/JournalView";

const entryKey = `tc-books:journal-v1:${DEFAULT_BOOK_ID}`;
const originalLang = document.documentElement.lang;
let root: HTMLDivElement;

beforeEach(() => {
  localStorage.clear();
  root = document.createElement("div");
  document.body.append(root);
  upsertEntry(buildQuickEntry({
    kind: "expense", date: "2026-12-01", amount: 1234, categoryAccountId: "food", methodAccountId: "cash", description: "Dummy lunch",
  }));
});

afterEach(() => {
  act(() => render(null, root));
  root.remove();
  localStorage.clear();
  document.documentElement.lang = originalLang;
  vi.unstubAllGlobals();
});

const all = (selector: string) => [...root.querySelectorAll<HTMLElement>(selector)];
const texts = (selector: string) => all(selector).map((el) => el.textContent?.trim());
const click = (selector: string) => act(() => root.querySelector<HTMLElement>(selector)!.click());

function open(locale: Locale, selector: string) {
  setLocale(locale);
  act(() => render(<JournalView />, root));
  click(selector);
}

function type(selector: string, value: string, index = 0) {
  act(() => {
    const input = all(selector)[index] as HTMLInputElement;
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const EDIT = ".jv-icon-btn:not(.jv-icon-btn--danger)";
const CANCEL = ".ee-footer-right .ee-btn-ghost";
const SAVE = ".ee-btn-primary";
const DESCRIPTION = ".ee-field--grow input";

const expected = {
  ja: {
    edit: "仕訳を編集", create: "新規仕訳", close: "閉じる",
    fields: ["日付", "摘要", "メモ"], groups: ["資産", "負債", "純資産", "収益", "費用"],
    amounts: ["借方", "貸方"], remove: "行を削除", totals: ["借方合計¥1,234", "貸方合計¥1,234", "差額¥0"],
    footer: ["削除", "キャンセル", "保存"],
    errors: ["借方合計と貸方合計が一致しません", "日付はYYYY-MM-DD形式で入力してください", "摘要を入力してください"],
    noLines: "仕訳行が1つ以上必要です", confirm: "この仕訳を削除しますか?",
  },
  en: {
    edit: "Edit journal entry", create: "New journal entry", close: "Close",
    fields: ["Date", "Description", "Memo"], groups: ["Assets", "Liabilities", "Equity", "Revenue", "Expenses"],
    amounts: ["Debit", "Credit"], remove: "Remove line", totals: ["Total debit¥1,234", "Total credit¥1,234", "Difference¥0"],
    footer: ["Delete", "Cancel", "Save"],
    errors: ["Total debit and total credit do not match.", "Enter the date in YYYY-MM-DD format.", "Enter a description."],
    noLines: "Enter an amount on at least one line.", confirm: "Delete this journal entry?",
  },
  "zh-CN": {
    edit: "编辑分录", create: "新建分录", close: "关闭",
    fields: ["日期", "摘要", "备注"], groups: ["资产", "负债", "所有者权益", "收入", "费用"],
    amounts: ["借方", "贷方"], remove: "移除此行", totals: ["借方合计¥1,234", "贷方合计¥1,234", "差额¥0"],
    footer: ["删除", "取消", "保存"],
    errors: ["借方合计与贷方合计不一致。", "请按 YYYY-MM-DD 格式输入日期。", "请输入摘要。"],
    noLines: "请至少在一行中输入金额。", confirm: "删除这笔分录？",
  },
} as const;
const locales = ["ja", "en", "zh-CN"] as const;

it.each(locales)("edits an existing entry in %s and leaves it untouched on cancel", (locale) => {
  const stored = localStorage.getItem(entryKey);
  const t = expected[locale];
  open(locale, EDIT);

  expect(root.querySelector("[role=dialog]")?.getAttribute("aria-label")).toBe(t.edit);
  expect(texts(".ee-title")).toEqual([t.edit]);
  expect(root.querySelector(".ee-close")?.getAttribute("aria-label")).toBe(t.close);
  expect(texts(".ee-field > span")).toEqual(t.fields);
  expect([...all(".ee-line")[0].querySelectorAll("optgroup")].map((el) => el.label)).toEqual(t.groups);
  expect(all(".ee-line-amount").slice(0, 2).map((el) => el.getAttribute("aria-label"))).toEqual(t.amounts);
  expect(root.querySelector(".ee-line-remove")?.getAttribute("title")).toBe(t.remove);
  expect(texts(".ee-totals-item")).toEqual(t.totals);
  expect(texts(".ee-footer button")).toEqual(t.footer);
  if (locale === "en") {
    const shown = all(".ee-panel, .ee-panel *").flatMap((el) => ["title", "aria-label", "placeholder", "label"].map((name) => el.getAttribute(name) ?? ""));
    expect([root.querySelector(".ee-panel")!.textContent, ...shown].join("\n")).not.toMatch(/[\u3040-\u30ff\u4e00-\u9fff]/);
  }

  type(DESCRIPTION, "Changed");
  click(CANCEL);
  expect(root.querySelector(".ee-panel")).toBeNull();
  expect(localStorage.getItem(entryKey)).toBe(stored);
});

it.each(locales)("explains invalid input in %s without saving", (locale) => {
  const stored = localStorage.getItem(entryKey);
  const t = expected[locale];
  open(locale, EDIT);
  type(".ee-line-amount", "1000");
  type(".ee-field input[type=date]", "");
  type(DESCRIPTION, " ");
  click(SAVE);
  expect(texts(".ee-errors li")).toEqual(t.errors);

  for (const [index] of all(".ee-line-amount").entries()) type(".ee-line-amount", "", index);
  type(".ee-field input[type=date]", "2026-12-01");
  type(DESCRIPTION, "Dummy lunch");
  click(SAVE);
  expect(texts(".ee-errors li")).toEqual([t.noLines]);
  expect(localStorage.getItem(entryKey)).toBe(stored);
});

it("shows errors already on screen in the newly chosen language", () => {
  open("ja", EDIT);
  type(DESCRIPTION, "");
  click(SAVE);
  act(() => setLocale("en"));
  expect(texts(".ee-errors li")).toEqual(["Enter a description."]);
});

it.each(locales)("titles a new entry and offers no delete in %s", (locale) => {
  open(locale, ".jv-btn-primary");
  expect(texts(".ee-title")).toEqual([expected[locale].create]);
  expect(texts(".ee-footer button")).toEqual(expected[locale].footer.slice(1));
});

it("saves the same data in every language and keeps the entry when deletion is declined", () => {
  const before = loadEntries()[0];
  for (const locale of locales) {
    open(locale, EDIT);
    click(SAVE);
    expect(root.querySelector(".ee-panel")).toBeNull();
    expect(loadEntries()).toEqual([{ ...before, updatedAt: expect.any(String) }]);

    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    click(EDIT);
    click(".ee-btn-danger");
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining(expected[locale].confirm));
    expect(loadEntries()).toHaveLength(1);
    click(CANCEL);
  }
});
