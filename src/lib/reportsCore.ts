// Trial balance / balance sheet / income statement / ledger / monthly summary.
// Pure functions over a given entries array. The account master is always an
// explicit `resolveAccount` argument, so this module never touches the store
// (the CLI shares it). reports.ts binds the app's default resolver.

import type { Account, AccountBalance, DateRange, JournalEntry, JournalLine } from "../types";
import { normalBalanceSide } from "./chart";

export type AccountResolver = (id: string) => Account | undefined;

function inRange(date: string, range?: DateRange): boolean {
  if (!range) return true;
  if (range.from && date < range.from) return false;
  if (range.to && date > range.to) return false;
  return true;
}

function balanceFor(account: Account, debit: number, credit: number): number {
  return normalBalanceSide(account.type) === "debit" ? debit - credit : credit - debit;
}

/** 動きのあった科目のみ、code昇順 */
export function trialBalance(entries: JournalEntry[], range: DateRange | undefined, resolveAccount: AccountResolver): AccountBalance[] {
  const totals = new Map<string, { debit: number; credit: number }>();

  for (const entry of entries) {
    if (!inRange(entry.date, range)) continue;
    for (const line of entry.lines) {
      const agg = totals.get(line.accountId) ?? { debit: 0, credit: 0 };
      agg.debit += line.debit;
      agg.credit += line.credit;
      totals.set(line.accountId, agg);
    }
  }

  const rows: AccountBalance[] = [];
  for (const [accountId, agg] of totals) {
    if (agg.debit === 0 && agg.credit === 0) continue;
    const account = resolveAccount(accountId);
    if (!account) continue;
    rows.push({ account, debit: agg.debit, credit: agg.credit, balance: balanceFor(account, agg.debit, agg.credit) });
  }

  return rows.sort((a, b) => a.account.code.localeCompare(b.account.code));
}

export interface BalanceSheetReport {
  assets: AccountBalance[];
  liabilities: AccountBalance[];
  equity: AccountBalance[]; // opening-balance等
  retainedEarnings: number; // 期首からasOfまでの累積純利益 (equity側に加算表示する)
  totalAssets: number;
  totalLiabilitiesEquity: number; // liabilities + equity + retainedEarnings
}

export function balanceSheet(entries: JournalEntry[], asOf: string, resolveAccount: AccountResolver): BalanceSheetReport {
  const balances = trialBalance(entries, { to: asOf }, resolveAccount);

  const assets = balances.filter((b) => b.account.type === "asset");
  const liabilities = balances.filter((b) => b.account.type === "liability");
  const equity = balances.filter((b) => b.account.type === "equity");
  const revenues = balances.filter((b) => b.account.type === "revenue");
  const expenses = balances.filter((b) => b.account.type === "expense");

  const totalRevenue = revenues.reduce((sum, b) => sum + b.balance, 0);
  const totalExpense = expenses.reduce((sum, b) => sum + b.balance, 0);
  const retainedEarnings = totalRevenue - totalExpense;

  const totalAssets = assets.reduce((sum, b) => sum + b.balance, 0);
  const totalLiabilitiesEquity =
    liabilities.reduce((sum, b) => sum + b.balance, 0) + equity.reduce((sum, b) => sum + b.balance, 0) + retainedEarnings;

  return { assets, liabilities, equity, retainedEarnings, totalAssets, totalLiabilitiesEquity };
}

export interface IncomeStatementReport {
  revenues: AccountBalance[];
  expenses: AccountBalance[];
  totalRevenue: number;
  totalExpense: number;
  netIncome: number;
}

export function incomeStatement(entries: JournalEntry[], range: DateRange, resolveAccount: AccountResolver): IncomeStatementReport {
  const balances = trialBalance(entries, range, resolveAccount);
  const revenues = balances.filter((b) => b.account.type === "revenue");
  const expenses = balances.filter((b) => b.account.type === "expense");
  const totalRevenue = revenues.reduce((sum, b) => sum + b.balance, 0);
  const totalExpense = expenses.reduce((sum, b) => sum + b.balance, 0);
  return { revenues, expenses, totalRevenue, totalExpense, netIncome: totalRevenue - totalExpense };
}

export interface LedgerRow {
  entry: JournalEntry;
  line: JournalLine; // この科目の行
  balance: number; // この行までの累積残高 (正残高側)
}

/** 日付昇順・同日はcreatedAt昇順 */
export function ledgerRows(entries: JournalEntry[], accountId: string, range: DateRange | undefined, resolveAccount: AccountResolver): LedgerRow[] {
  const account = resolveAccount(accountId);
  if (!account) return [];

  const matched: { entry: JournalEntry; line: JournalLine }[] = [];
  for (const entry of entries) {
    if (!inRange(entry.date, range)) continue;
    for (const line of entry.lines) {
      if (line.accountId === accountId) matched.push({ entry, line });
    }
  }

  matched.sort((a, b) => {
    if (a.entry.date !== b.entry.date) return a.entry.date < b.entry.date ? -1 : 1;
    return a.entry.createdAt < b.entry.createdAt ? -1 : 1;
  });

  const side = normalBalanceSide(account.type);
  let balance = 0;
  return matched.map(({ entry, line }) => {
    balance += side === "debit" ? line.debit - line.credit : line.credit - line.debit;
    return { entry, line, balance };
  });
}

export interface CategoryAmount {
  account: Account;
  amount: number;
}

export interface MonthlySummary {
  month: string; // YYYY-MM
  income: number; // 収益合計
  expense: number; // 費用合計
  net: number;
  byExpenseCategory: CategoryAmount[]; // 金額降順
  byIncomeCategory: CategoryAmount[];
}

export function monthlySummary(entries: JournalEntry[], month: string, resolveAccount: AccountResolver): MonthlySummary {
  const range = monthRange(month);
  const stmt = incomeStatement(entries, range, resolveAccount);

  const byExpenseCategory = stmt.expenses
    .map((b) => ({ account: b.account, amount: b.balance }))
    .sort((a, b) => b.amount - a.amount);
  const byIncomeCategory = stmt.revenues
    .map((b) => ({ account: b.account, amount: b.balance }))
    .sort((a, b) => b.amount - a.amount);

  return {
    month,
    income: stmt.totalRevenue,
    expense: stmt.totalExpense,
    net: stmt.netIncome,
    byExpenseCategory,
    byIncomeCategory,
  };
}

/** { from: "YYYY-MM-01", to: 月末 } */
export function monthRange(month: string): DateRange {
  const [yearStr, monthStr] = month.split("-");
  const year = Number(yearStr);
  const mo = Number(monthStr);
  const lastDay = new Date(year, mo, 0).getDate();
  return { from: `${month}-01`, to: `${month}-${String(lastDay).padStart(2, "0")}` };
}

const MONTH_RE = /^(\d{4})-(\d{2})$/;

/** "YYYY-MM" を year*12+mo の連番に変換。不正形式や月番号異常はnull */
function monthIndex(month: string): number | null {
  const match = MONTH_RE.exec(month);
  if (!match) return null;
  const year = Number(match[1]);
  const mo = Number(match[2]);
  if (mo < 1 || mo > 12) return null;
  return year * 12 + mo;
}

function monthFromIndex(index: number): string {
  const year = Math.floor((index - 1) / 12);
  const mo = index - year * 12;
  return `${year}-${String(mo).padStart(2, "0")}`;
}

/** fromMonth..toMonth (両端含む) の "YYYY-MM" 連番。from > to や不正形式は [] */
export function monthSequence(fromMonth: string, toMonth: string): string[] {
  const from = monthIndex(fromMonth);
  const to = monthIndex(toMonth);
  if (from === null || to === null || from > to) return [];

  const months: string[] = [];
  for (let i = from; i <= to; i += 1) {
    months.push(monthFromIndex(i));
  }
  return months;
}

export interface MonthlyCashflowPoint {
  month: string; // YYYY-MM
  income: number; // 収益合計 (revenue科目: credit-debit の合計)
  expense: number; // 費用合計 (expense科目: debit-credit の合計)
  net: number; // income - expense
}

/** months の順に1点ずつ返す。仕訳のない月は 0/0/0。accountById で解決できない行は無視 */
export function monthlyCashflowSeries(entries: JournalEntry[], months: string[], resolveAccount: AccountResolver): MonthlyCashflowPoint[] {
  const wanted = new Set(months);
  const totals = new Map<string, { income: number; expense: number }>();

  for (const entry of entries) {
    const month = entry.date.slice(0, 7);
    if (!wanted.has(month)) continue;
    for (const line of entry.lines) {
      const account = resolveAccount(line.accountId);
      if (!account) continue;
      if (account.type !== "revenue" && account.type !== "expense") continue;
      const agg = totals.get(month) ?? { income: 0, expense: 0 };
      if (account.type === "revenue") {
        agg.income += line.credit - line.debit;
      } else {
        agg.expense += line.debit - line.credit;
      }
      totals.set(month, agg);
    }
  }

  return months.map((month) => {
    const agg = totals.get(month) ?? { income: 0, expense: 0 };
    return { month, income: agg.income, expense: agg.expense, net: agg.income - agg.expense };
  });
}

/** 期間内の費用または収益のカテゴリ別合計、金額降順 */
export function categoryBreakdown(entries: JournalEntry[], range: DateRange, type: "expense" | "revenue", resolveAccount: AccountResolver): CategoryAmount[] {
  const stmt = incomeStatement(entries, range, resolveAccount);
  const balances = type === "revenue" ? stmt.revenues : stmt.expenses;
  return balances.map((b) => ({ account: b.account, amount: b.balance })).sort((a, b) => b.amount - a.amount);
}
