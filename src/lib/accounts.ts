// App-facing account helpers: standard chart (chart.ts, store-free and shared
// with the CLI) merged with the active book's custom accounts (store.ts).
// Codes: asset 100s, liability 200s, equity 300s, revenue 400s, expense 500s
// (docs/CONTRACTS.md).

import type { Account, AccountType } from "../types";
import type { Locale } from "./locale";
import { accountLabels } from "./messages";
import { ALL_STANDARD_CHARTS, findAccount, mergeAccounts, normalBalanceSide, standardAccountsFor, STANDARD_ACCOUNTS } from "./chart";
import { getActiveBook, loadCustomAccounts } from "./store";

export { ALL_STANDARD_CHARTS, findAccount, mergeAccounts, normalBalanceSide, standardAccountsFor, STANDARD_ACCOUNTS };

/** 標準科目の表示名を翻訳し、利用者が付けた名前はそのまま使う。 */
export function accountDisplayName(account: Account, locale: Locale): string {
  if (locale === "ja" || account.isCustom) return account.name;
  const isStandard = ALL_STANDARD_CHARTS.some((chart) =>
    chart.some((standard) => standard.id === account.id && standard.name === account.name),
  );
  if (!isStandard) return account.name;
  const labels = accountLabels[`${account.id}:${account.name}`] ?? accountLabels[account.id];
  return labels?.[locale] ?? account.name;
}

/** 標準科目と保存済み科目を ID で統合する。同じ ID では保存済み科目を優先する。 */
export function allAccounts(book = getActiveBook()): Account[] {
  return mergeAccounts(book.kind, loadCustomAccounts(book.id));
}

/** archived除外 */
export function activeAccounts(): Account[] {
  return allAccounts().filter((a) => !a.archived);
}

/**
 * アクティブ帳簿のチャート+カスタム科目からidで検索。見つからない場合は
 * 全kindの標準チャートを横断検索する (過去データ/帳簿間の表示崩れ防止)。
 */
export function accountById(id: string, book = getActiveBook()): Account | undefined {
  return findAccount(id, book.kind, loadCustomAccounts(book.id));
}

/** active のみ */
export function accountsByType(type: AccountType): Account[] {
  return activeAccounts().filter((a) => a.type === type);
}

/** active & expense & quickCategory */
export function quickExpenseCategories(): Account[] {
  return activeAccounts().filter((a) => a.type === "expense" && a.quickCategory);
}

/** active & revenue & quickCategory */
export function quickIncomeCategories(): Account[] {
  return activeAccounts().filter((a) => a.type === "revenue" && a.quickCategory);
}

/** active & paymentMethod */
export function paymentMethods(): Account[] {
  return activeAccounts().filter((a) => a.paymentMethod);
}
