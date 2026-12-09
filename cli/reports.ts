import type { AccountBalance } from '../src/types.ts';
import { accountResolver } from '../src/lib/mcpCore.ts';
import { calendarDate } from '../src/lib/journalCore.ts';
import { balanceSheet, incomeStatement, ledgerRows, monthlySummary, monthRange, trialBalance } from '../src/lib/reportsCore.ts';
import { BOOK_OPTION, findAccountRef, openBook, opt, string, table, yen } from './command.ts';
import type { Command, Ctx, Values } from './command.ts';

export const REPORT_HELP = `Reports
  report trial-balance [--from <date>] [--to <date>]
  report income-statement [--from <date>] [--to <date>] [--month <YYYY-MM>]
  report balance-sheet [--as-of <date>]
  report monthly <YYYY-MM>             Income, expense and categories of one month
  ledger <account> [--from <date>] [--to <date>]
                                       Postings of one account with a running balance`;

function optionalDate(values: Values, key: string): string | undefined {
  const value = opt(values, key);
  return value === undefined ? undefined : calendarDate(value);
}

function parseMonth(value: string): string {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) throw new Error('Use a month in YYYY-MM format.');
  return value;
}

function range(values: Values): { from?: string; to?: string } {
  const from = optionalDate(values, 'from');
  const to = optionalDate(values, 'to');
  if (from && to && from > to) throw new Error('The start date must be on or before the end date.');
  return { from, to };
}

function section(title: string, rows: AccountBalance[], extra: string[][] = []): string[][] {
  return [[title], ...rows.map((row) => [`  ${row.account.code}`, row.account.name, yen(row.balance)]), ...extra];
}

function period(from?: string, to?: string): string {
  return `${from ?? 'the beginning'} to ${to ?? 'today'}`;
}

function load(ctx: Ctx, values: Values) {
  const { book, accounts } = openBook(ctx, values);
  return { book, accounts, entries: ctx.store.entries(book.id), resolve: accountResolver(accounts) };
}

export const REPORT_COMMANDS: Record<string, Command> = {
  'report trial-balance': {
    args: [0, 0],
    options: { ...BOOK_OPTION, from: string, to: string },
    run(ctx, _args, values) {
      const { book, entries, resolve } = load(ctx, values);
      const { from, to } = range(values);
      const balances = trialBalance(entries, { from, to }, resolve);
      const totalDebit = balances.reduce((sum, row) => sum + row.debit, 0);
      const totalCredit = balances.reduce((sum, row) => sum + row.credit, 0);
      const rows = [
        ['Code', 'Account', 'Debit', 'Credit', 'Balance'],
        ...balances.map((row) => [row.account.code, row.account.name, yen(row.debit), yen(row.credit), yen(row.balance)]),
        ['', 'Total', yen(totalDebit), yen(totalCredit), ''],
      ];
      return {
        text: `Trial balance, ${period(from, to)}\n${table(rows, [2, 3, 4])}`,
        json: { bookId: book.id, report: 'trial-balance', from: from ?? null, to: to ?? null, balances, totalDebit, totalCredit },
      };
    },
  },
  'report income-statement': {
    args: [0, 0],
    options: { ...BOOK_OPTION, from: string, to: string, month: string },
    run(ctx, _args, values) {
      const { book, entries, resolve } = load(ctx, values);
      const month = opt(values, 'month');
      let { from, to } = range(values);
      if (month !== undefined) {
        if (from || to) throw new Error('Use --month or --from/--to, not both.');
        ({ from, to } = monthRange(parseMonth(month)));
      }
      const result = incomeStatement(entries, { from, to }, resolve);
      const rows = [
        ...section('Revenue', result.revenues),
        ['', 'Total revenue', yen(result.totalRevenue)],
        ...section('Expenses', result.expenses),
        ['', 'Total expenses', yen(result.totalExpense)],
        [],
        ['', 'Net income', yen(result.netIncome)],
      ];
      return {
        text: `Income statement, ${period(from, to)}\n${table(rows, [2])}`,
        json: { bookId: book.id, report: 'income-statement', from: from ?? null, to: to ?? null, ...result },
      };
    },
  },
  'report balance-sheet': {
    args: [0, 0],
    options: { ...BOOK_OPTION, 'as-of': string },
    run(ctx, _args, values) {
      const { book, entries, resolve } = load(ctx, values);
      const asOf = optionalDate(values, 'as-of') ?? calendarDate(ctx.today());
      const result = balanceSheet(entries, asOf, resolve);
      const balanced = result.totalAssets === result.totalLiabilitiesEquity;
      const rows = [
        ...section('Assets', result.assets),
        ['', 'Total assets', yen(result.totalAssets)],
        ...section('Liabilities', result.liabilities),
        ...section('Equity', result.equity, [['', 'Retained earnings', yen(result.retainedEarnings)]]),
        ['', 'Total liabilities and equity', yen(result.totalLiabilitiesEquity)],
      ];
      return {
        text: `Balance sheet as of ${asOf}\n${table(rows, [2])}\n${balanced ? 'Balanced' : 'Not balanced'}`,
        json: { bookId: book.id, report: 'balance-sheet', asOf, balanced, ...result },
      };
    },
  },
  'report monthly': {
    args: [1, 1],
    options: BOOK_OPTION,
    run(ctx, [monthText], values) {
      const { book, entries, resolve } = load(ctx, values);
      const month = parseMonth(monthText);
      const result = monthlySummary(entries, month, resolve);
      const rows = [
        ['Income', yen(result.income)],
        ['Expense', yen(result.expense)],
        ['Net', yen(result.net)],
        [],
        ['Expenses by category'],
        ...result.byExpenseCategory.map((item) => [`  ${item.account.name}`, yen(item.amount)]),
        [],
        ['Income by category'],
        ...result.byIncomeCategory.map((item) => [`  ${item.account.name}`, yen(item.amount)]),
      ];
      return { text: `Monthly summary ${month}\n${table(rows, [1])}`, json: { bookId: book.id, report: 'monthly', ...result } };
    },
  },
  ledger: {
    args: [1, 1],
    options: { ...BOOK_OPTION, from: string, to: string },
    run(ctx, [ref], values) {
      const { book, accounts, entries, resolve } = load(ctx, values);
      const account = findAccountRef(accounts, ref);
      const { from, to } = range(values);
      const result = ledgerRows(entries, account.id, { from, to }, resolve).map((row) => ({
        entryId: row.entry.id,
        date: row.entry.date,
        description: row.entry.description,
        debit: row.line.debit,
        credit: row.line.credit,
        balance: row.balance,
      }));
      const rows = [
        ['Date', 'Entry', 'Description', 'Debit', 'Credit', 'Balance'],
        ...result.map((row) => [row.date, row.entryId.slice(0, 8), row.description, yen(row.debit), yen(row.credit), yen(row.balance)]),
      ];
      return {
        text: `Ledger ${account.code} ${account.name}, ${period(from, to)}\n${table(rows, [3, 4, 5])}`,
        json: { bookId: book.id, report: 'ledger', account, from: from ?? null, to: to ?? null, rows: result },
      };
    },
  },
};
