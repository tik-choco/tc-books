// ReportsView: sub-tabbed financial reports (trial balance / balance sheet /
// income statement) with a shared month/year/all-period selector. Reads the
// ledger directly from store.ts and re-derives everything via reports.ts —
// no local report state beyond the UI selection itself.
import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import type { AccountBalance, DateRange, JournalEntry } from "../types";
import { loadEntries, subscribeBooks } from "../lib/store";
import { accountDisplayName } from "../lib/accounts";
import { todayYmd } from "../lib/journal";
import {
  balanceSheet,
  categoryBreakdown,
  incomeStatement,
  monthlyCashflowSeries,
  monthRange,
  monthSequence,
  trialBalance,
} from "../lib/reports";
import { paneEnterClass, useEnterDirection } from "../hooks/useEnterDirection";
import { CashflowChart } from "../components/charts/CashflowChart";
import { CategoryBars } from "../components/charts/CategoryBars";
import { FirstTransactionEmptyState } from "../components/FirstTransactionEmptyState";
import { useLocale } from "../lib/locale";
import { messages } from "../lib/messages";
import "../styles/reports.css";

type ReportTab = "chart" | "trial" | "bs" | "is";
type PeriodKind = "month" | "year" | "all";

const MAX_ALL_MONTHS = 36;

/** Shift a YYYY-MM value using integer arithmetic. */
function shiftMonth(month: string, delta: number): string {
  const [yearStr, monthStr] = month.split("-");
  const total = Number(yearStr) * 12 + (Number(monthStr) - 1) + delta;
  const year = Math.floor(total / 12);
  const mo = ((total % 12) + 12) % 12;
  return `${year}-${String(mo + 1).padStart(2, "0")}`;
}

function formatYen(amount: number): string {
  return `¥${amount.toLocaleString("ja-JP")}`;
}

function uniqueSortedDesc(values: string[]): string[] {
  return [...new Set(values)].sort().reverse();
}

function computeRange(kind: PeriodKind, month: string, year: string): DateRange {
  if (kind === "month" && month) return monthRange(month);
  if (kind === "year" && year) return { from: `${year}-01-01`, to: `${year}-12-31` };
  return {};
}

function sumBy(rows: AccountBalance[], key: "debit" | "credit"): number {
  return rows.reduce((total, row) => total + row[key], 0);
}

const REPORT_TABS = [
  { id: "chart", message: "cashflowChart" },
  { id: "trial", message: "trialBalance" },
  { id: "bs", message: "balanceSheet" },
  { id: "is", message: "incomeStatement" },
] as const;
const REPORT_TAB_ORDER: readonly ReportTab[] = REPORT_TABS.map((tab) => tab.id);

export function ReportsView(): JSX.Element {
  const locale = useLocale();
  const t = messages[locale];
  const [entries, setEntries] = useState<JournalEntry[]>(() => loadEntries());
  useEffect(() => subscribeBooks(() => setEntries(loadEntries())), []);

  const months = useMemo(() => {
    const list = uniqueSortedDesc(entries.map((e) => e.date.slice(0, 7)));
    return list.length > 0 ? list : [todayYmd().slice(0, 7)];
  }, [entries]);
  const years = useMemo(() => {
    const list = uniqueSortedDesc(entries.map((e) => e.date.slice(0, 4)));
    return list.length > 0 ? list : [todayYmd().slice(0, 4)];
  }, [entries]);

  const [reportTab, setReportTab] = useState<ReportTab>("chart");
  const enterDir = useEnterDirection(REPORT_TAB_ORDER, reportTab);
  const [periodKind, setPeriodKind] = useState<PeriodKind>("month");
  const [monthValue, setMonthValue] = useState(() => months[0]);
  const [yearValue, setYearValue] = useState(() => years[0]);

  const range = useMemo(
    () => computeRange(periodKind, monthValue, yearValue),
    [periodKind, monthValue, yearValue],
  );
  const asOf = useMemo(() => range.to ?? entries[0]?.date ?? todayYmd(), [range, entries]);

  const trial = useMemo(() => trialBalance(entries, range), [entries, range]);
  const bs = useMemo(() => balanceSheet(entries, asOf), [entries, asOf]);
  const is = useMemo(() => incomeStatement(entries, range), [entries, range]);

  const { chartMonths, chartTruncated } = useMemo(() => {
    if (periodKind === "year") {
      return { chartMonths: monthSequence(`${yearValue}-01`, `${yearValue}-12`), chartTruncated: false };
    }
    if (periodKind === "all") {
      const oldest = months[months.length - 1];
      const newest = months[0];
      const full = monthSequence(oldest, newest);
      if (full.length > MAX_ALL_MONTHS) {
        return {
          chartMonths: full.slice(-MAX_ALL_MONTHS),
          chartTruncated: true,
        };
      }
      return { chartMonths: full, chartTruncated: false };
    }
    return {
      chartMonths: monthSequence(shiftMonth(monthValue, -11), monthValue),
      chartTruncated: false,
    };
  }, [periodKind, monthValue, yearValue, months]);

  const cashflow = useMemo(
    () => monthlyCashflowSeries(entries, chartMonths),
    [entries, chartMonths],
  );
  const expenseBreakdown = useMemo(
    () => categoryBreakdown(entries, range, "expense"),
    [entries, range],
  );
  const incomeBreakdown = useMemo(
    () => categoryBreakdown(entries, range, "revenue"),
    [entries, range],
  );

  const trialDebitTotal = sumBy(trial, "debit");
  const trialCreditTotal = sumBy(trial, "credit");
  const hasEntries = entries.length > 0;

  return (
    <div class="rpt-page">
      <p class="view-purpose">{t.tourReports}</p>
      <div class="rpt-toolbar">
        <div class="rpt-tab-group">
          {REPORT_TABS.map(({ id, message }) => (
            <button
              key={id}
              class={`rpt-tab-btn${reportTab === id ? " rpt-tab-btn--active" : ""}`}
              onClick={() => setReportTab(id)}
            >
              {t[message]}
            </button>
          ))}
        </div>
        <div class="rpt-period">
          <select
            value={periodKind}
            onChange={(e) => setPeriodKind(e.currentTarget.value as PeriodKind)}
          >
            <option value="month">{t.month}</option>
            <option value="year">{t.year}</option>
            <option value="all">{t.allPeriods}</option>
          </select>
          {periodKind === "month" && (
            <select value={monthValue} onChange={(e) => setMonthValue(e.currentTarget.value)}>
              {months.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          )}
          {periodKind === "year" && (
            <select value={yearValue} onChange={(e) => setYearValue(e.currentTarget.value)}>
              {years.map((y) => (
                <option key={y} value={y}>
                  {t.periodYear.replace("{year}", y)}
                </option>
              ))}
            </select>
          )}
        </div>
      </div>

      <div key={reportTab} class={paneEnterClass(enterDir)}>
        {!hasEntries && (
          <div class="rpt-section">
            <FirstTransactionEmptyState />
          </div>
        )}
        {hasEntries && reportTab === "chart" && (
          <div class="rpt-stack">
            <div class="rpt-section">
              <h3 class="rpt-section-title">{t.cashflowTrend}</h3>
              {chartTruncated && <p class="rpt-asof">{t.recentChartMonths.replace("{count}", String(MAX_ALL_MONTHS))}</p>}
              <CashflowChart points={cashflow} />
            </div>
            <div class="rpt-chart-breakdown">
              <div class="rpt-section">
                <h3 class="rpt-section-title">{t.expenseBreakdown}</h3>
                <CategoryBars items={expenseBreakdown} variant="expense" />
              </div>
              <div class="rpt-section">
                <h3 class="rpt-section-title">{t.incomeBreakdown}</h3>
                <CategoryBars items={incomeBreakdown} variant="income" />
              </div>
            </div>
          </div>
        )}

        {hasEntries && reportTab === "trial" && (
          <div class="rpt-section">
            <h3 class="rpt-section-title">{t.trialBalance}</h3>
            {trial.length === 0 ? (
              <p class="rpt-empty">{t.noPeriodEntries}</p>
            ) : (
              <div class="rpt-table-wrap">
                <table class="rpt-table">
                  <thead>
                    <tr>
                      <th>{t.accountCode}</th>
                      <th>{t.account}</th>
                      <th class="num">{t.totalDebit}</th>
                      <th class="num">{t.totalCredit}</th>
                      <th class="num">{t.balance}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {trial.map((row) => (
                      <tr key={row.account.id}>
                        <td>{row.account.code}</td>
                        <td>{accountDisplayName(row.account, locale)}</td>
                        <td class="num">{formatYen(row.debit)}</td>
                        <td class="num">{formatYen(row.credit)}</td>
                        <td class="num">{formatYen(row.balance)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td colSpan={2}>{t.debitCreditTotals}</td>
                      <td class="num">{formatYen(trialDebitTotal)}</td>
                      <td class="num">{formatYen(trialCreditTotal)}</td>
                      <td class="num"></td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </div>
        )}

        {hasEntries && reportTab === "bs" && (
          <div>
            <p class="rpt-asof">{t.asOf.replace("{date}", asOf)}</p>
            <div class="bs-columns">
              <div class="rpt-section">
                <h3 class="bs-column-title">{t.assets}</h3>
                {bs.assets.length === 0 ? (
                  <p class="rpt-empty">{t.noAssetBalances}</p>
                ) : (
                  <div class="rpt-table-wrap">
                    <table class="rpt-table">
                      <tbody>
                        {bs.assets.map((row) => (
                          <tr key={row.account.id}>
                            <td>{accountDisplayName(row.account, locale)}</td>
                            <td class="num">{formatYen(row.balance)}</td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot>
                        <tr>
                          <td>{t.totalAssets}</td>
                          <td class="num">{formatYen(bs.totalAssets)}</td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                )}
              </div>
              <div class="rpt-section">
                <h3 class="bs-column-title">{t.liabilitiesAndEquity}</h3>
                <div class="rpt-table-wrap">
                  <table class="rpt-table">
                    <tbody>
                      <tr class="rpt-table-subheader">
                        <td colSpan={2}>{t.liabilities}</td>
                      </tr>
                      {bs.liabilities.length === 0 ? (
                        <tr>
                          <td colSpan={2} class="rpt-empty">
                            {t.noLiabilityBalances}
                          </td>
                        </tr>
                      ) : (
                        bs.liabilities.map((row) => (
                          <tr key={row.account.id}>
                            <td>{accountDisplayName(row.account, locale)}</td>
                            <td class="num">{formatYen(row.balance)}</td>
                          </tr>
                        ))
                      )}
                      <tr class="rpt-table-subheader">
                        <td colSpan={2}>{t.equity}</td>
                      </tr>
                      {bs.equity.map((row) => (
                        <tr key={row.account.id}>
                          <td>{accountDisplayName(row.account, locale)}</td>
                          <td class="num">{formatYen(row.balance)}</td>
                        </tr>
                      ))}
                      <tr>
                        <td>{t.cumulativeNetIncome}</td>
                        <td class="num">{formatYen(bs.retainedEarnings)}</td>
                      </tr>
                    </tbody>
                    <tfoot>
                      <tr>
                        <td>{t.totalLiabilitiesEquity}</td>
                        <td class="num">{formatYen(bs.totalLiabilitiesEquity)}</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </div>
            </div>
          </div>
        )}

        {hasEntries && reportTab === "is" && (
          <div class="rpt-stack">
            <div class="rpt-section">
              <h3 class="rpt-section-title">{t.revenue}</h3>
              {is.revenues.length === 0 ? (
                <p class="rpt-empty">{t.noPeriodRevenue}</p>
              ) : (
                <div class="rpt-table-wrap">
                  <table class="rpt-table">
                    <tbody>
                      {is.revenues.map((row) => (
                        <tr key={row.account.id}>
                          <td>{accountDisplayName(row.account, locale)}</td>
                          <td class="num">{formatYen(row.balance)}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr>
                        <td>{t.totalRevenue}</td>
                        <td class="num">{formatYen(is.totalRevenue)}</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              )}
            </div>
            <div class="rpt-section">
              <h3 class="rpt-section-title">{t.expenses}</h3>
              {is.expenses.length === 0 ? (
                <p class="rpt-empty">{t.noPeriodExpenses}</p>
              ) : (
                <div class="rpt-table-wrap">
                  <table class="rpt-table">
                    <tbody>
                      {is.expenses.map((row) => (
                        <tr key={row.account.id}>
                          <td>{accountDisplayName(row.account, locale)}</td>
                          <td class="num">{formatYen(row.balance)}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr>
                        <td>{t.totalExpenses}</td>
                        <td class="num">{formatYen(is.totalExpense)}</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              )}
            </div>
            <div class="is-net-income">
              <span class="is-net-income-label">{t.netIncome}</span>
              <span
                class={`num is-net-income-value ${is.netIncome >= 0 ? "amt-credit" : "amt-debit"}`}
              >
                {formatYen(is.netIncome)}
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
