// What can be wrong with a journal entry, and how to say it in each display
// language. Pure: journalCore.ts (shared with the CLI) uses the Japanese text.

import type { Locale } from "./locale";

export type EntryIssue =
  | { code: "noLines" | "unbalanced" | "invalidDate" }
  /** line は1始まりの行番号 */
  | { code: "unknownAccount" | "invalidAmount" | "oneSideOnly"; line: number };

export const ENTRY_ISSUE_MESSAGES: Record<Locale, Record<EntryIssue["code"], string>> = {
  ja: {
    noLines: "仕訳行が1つ以上必要です",
    unknownAccount: "{line}行目: 存在しない科目が指定されています",
    invalidAmount: "{line}行目: 金額は0以上の整数で入力してください",
    oneSideOnly: "{line}行目: 借方・貸方のどちらか一方のみを正の金額で入力してください",
    unbalanced: "借方合計と貸方合計が一致しません",
    invalidDate: "日付はYYYY-MM-DD形式で入力してください",
  },
  en: {
    noLines: "Enter an amount on at least one line.",
    unknownAccount: "Line {line}: This account does not exist.",
    invalidAmount: "Line {line}: Enter the amount as a whole number of 0 or more.",
    oneSideOnly: "Line {line}: Enter a positive amount as either a debit or a credit, not both.",
    unbalanced: "Total debit and total credit do not match.",
    invalidDate: "Enter the date in YYYY-MM-DD format.",
  },
  "zh-CN": {
    noLines: "请至少在一行中输入金额。",
    unknownAccount: "第 {line} 行：指定的科目不存在。",
    invalidAmount: "第 {line} 行：请输入不小于 0 的整数金额。",
    oneSideOnly: "第 {line} 行：借方和贷方只能填写其中一方，且金额必须为正数。",
    unbalanced: "借方合计与贷方合计不一致。",
    invalidDate: "请按 YYYY-MM-DD 格式输入日期。",
  },
};

export function entryIssueText(issue: EntryIssue, locale: Locale): string {
  const text = ENTRY_ISSUE_MESSAGES[locale][issue.code];
  return "line" in issue ? text.replace("{line}", String(issue.line)) : text;
}
