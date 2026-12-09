// Trial balance / balance sheet / income statement / ledger / monthly summary.
// The logic lives in reportsCore.ts (pure, explicit account resolver, shared
// with the CLI). These wrappers keep the app-facing signatures: when no
// resolver is given the active book's accounts (accounts.ts) are used.

import type { AccountBalance, DateRange, JournalEntry } from "../types";
import { accountById } from "./accounts";
import * as core from "./reportsCore";
import type { AccountResolver } from "./reportsCore";

export type {
  AccountResolver,
  BalanceSheetReport,
  CategoryAmount,
  IncomeStatementReport,
  LedgerRow,
  MonthlyCashflowPoint,
  MonthlySummary,
} from "./reportsCore";
export { monthRange, monthSequence } from "./reportsCore";

const appResolver: AccountResolver = (id) => accountById(id);

/** 動きのあった科目のみ、code昇順 */
export function trialBalance(entries: JournalEntry[], range?: DateRange, resolveAccount: AccountResolver = appResolver): AccountBalance[] {
  return core.trialBalance(entries, range, resolveAccount);
}

export function balanceSheet(entries: JournalEntry[], asOf: string, resolveAccount: AccountResolver = appResolver) {
  return core.balanceSheet(entries, asOf, resolveAccount);
}

export function incomeStatement(entries: JournalEntry[], range: DateRange, resolveAccount: AccountResolver = appResolver) {
  return core.incomeStatement(entries, range, resolveAccount);
}

/** 日付昇順・同日はcreatedAt昇順 */
export function ledgerRows(entries: JournalEntry[], accountId: string, range?: DateRange, resolveAccount: AccountResolver = appResolver) {
  return core.ledgerRows(entries, accountId, range, resolveAccount);
}

export function monthlySummary(entries: JournalEntry[], month: string, resolveAccount: AccountResolver = appResolver) {
  return core.monthlySummary(entries, month, resolveAccount);
}

/** months の順に1点ずつ返す。仕訳のない月は 0/0/0。解決できない行は無視 */
export function monthlyCashflowSeries(entries: JournalEntry[], months: string[], resolveAccount: AccountResolver = appResolver) {
  return core.monthlyCashflowSeries(entries, months, resolveAccount);
}

/** 期間内の費用または収益のカテゴリ別合計、金額降順 */
export function categoryBreakdown(entries: JournalEntry[], range: DateRange, type: "expense" | "revenue", resolveAccount: AccountResolver = appResolver) {
  return core.categoryBreakdown(entries, range, type, resolveAccount);
}
