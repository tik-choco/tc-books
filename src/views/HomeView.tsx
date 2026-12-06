// HomeView — 家計簿の入口タブ。複式簿記を意識させず「支出/収入をさっと記録する」
// クイック入力フォームを中心に、月次サマリ・カテゴリ内訳・最近の記録を並べる。
// domain (store/accounts/journal/reports) と ocr (ReceiptImportButton) は
// 別workerが並行実装中のため、docs/CONTRACTS.md のシグネチャのみを頼りに実装している。
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { resolveModel } from "@tik-choco/mistai/llm-config";
import { useLlmConfig } from "@tik-choco/mistai/preact";
import {
  ChartPie,
  ChevronLeft,
  ChevronRight,
  CirclePlus,
  History,
  PackageOpen,
  Scale,
  Sparkles,
  TrendingDown,
  TrendingUp,
} from "lucide-preact";
import type { Account, JournalEntry } from "../types";
import { appendEntry, getActiveBookId, loadEntries, subscribeBooks } from "../lib/store";
import {
  accountById,
  paymentMethods,
  quickExpenseCategories,
  quickIncomeCategories,
  accountDisplayName,
} from "../lib/accounts";
import { buildQuickEntry, entryDebitTotal, todayYmd, validateEntry } from "../lib/journal";
import type { QuickEntryInput } from "../lib/journal";
import { monthlySummary } from "../lib/reports";
import { ReceiptImportButton } from "../components/ReceiptImport";
import { suggestEntry } from "../lib/suggest";
import type { SuggestAccountOption } from "../lib/suggest";
import { useLocale, type Locale } from "../lib/locale";
import { messages } from "../lib/messages";
import { loadLocalSettings, subscribeLocalSettings } from "../lib/llmSettings";
import { parseQuickAmount, quickAmountError, quickEntryMessages, type QuickField } from "./quickEntryValidation";
import "../styles/home.css";

/** "YYYY-MM" を delta ヶ月分ずらす */
function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function formatMonthLabel(month: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { year: "numeric", month: "long", timeZone: "UTC" })
    .format(new Date(`${month}-01T00:00:00Z`));
}

function formatDay(date: string): string {
  const [, m, d] = date.split("-");
  return `${Number(m)}/${Number(d)}`;
}

interface EntryGist {
  label: string;
  amount: number;
  tone: "expense" | "income" | "neutral";
}

/** quick/ocr由来はカテゴリ科目名を表示、それ以外(手動の複雑な仕訳)は「仕訳」とだけ出す */
function describeEntry(entry: JournalEntry, locale: Locale): EntryGist {
  if (entry.source === "quick" || entry.source === "ocr") {
    for (const line of entry.lines) {
      const account = accountById(line.accountId);
      if (!account) continue;
      if (account.type === "expense" && line.debit > 0) {
        return { label: accountDisplayName(account, locale), amount: line.debit, tone: "expense" };
      }
      if (account.type === "revenue" && line.credit > 0) {
        return { label: accountDisplayName(account, locale), amount: line.credit, tone: "income" };
      }
    }
  }
  return { label: "仕訳", amount: entryDebitTotal(entry), tone: "neutral" };
}

type QuickKind = QuickEntryInput["kind"];
type QuickSelection = { categoryId: string; methodId: string };

function quickSelectionKey(kind: QuickKind) {
  return `tc-books:quick-entry-v1:${kind}`;
}

function loadQuickSelection(kind: QuickKind): QuickSelection {
  try {
    const saved = JSON.parse(localStorage.getItem(quickSelectionKey(kind)) ?? "null");
    return { categoryId: saved?.categoryId ?? "", methodId: saved?.methodId ?? "" };
  } catch {
    return { categoryId: "", methodId: "" };
  }
}

export function HomeView({ focusExpense, onExpenseFocused, onViewEntry }: {
  focusExpense?: boolean;
  onExpenseFocused?: () => void;
  onViewEntry?: (entryId: string) => void;
}): JSX.Element {
  const locale = useLocale();
  const t = messages[locale];
  const { config } = useLlmConfig();
  const [llmSettings, setLlmSettings] = useState(loadLocalSettings);
  useEffect(() => subscribeLocalSettings(() => setLlmSettings(loadLocalSettings())), []);
  const canSuggestCategory = !!resolveModel(config, llmSettings.tasks.default.ref);
  const [month, setMonth] = useState<string>(() => todayYmd().slice(0, 7));
  const monthLabel = useRef<HTMLButtonElement>(null);
  const [entries, setEntries] = useState<JournalEntry[]>(() => loadEntries());

  useEffect(() => subscribeBooks(() => setEntries(loadEntries())), []);

  const summary = useMemo(() => monthlySummary(entries, month), [entries, month]);
  const monthEntries = useMemo(
    () => entries.filter((e) => e.date.startsWith(month)),
    [entries, month],
  );
  const recentEntries = monthEntries.slice(0, 10);

  // --- クイック入力フォーム ---
  const [kind, setKind] = useState<QuickKind>("expense");
  const [{ categoryId, methodId }, setSelection] = useState(() => loadQuickSelection("expense"));
  const [amount, setAmount] = useState<string>("");
  const [date, setDate] = useState<string>(() => todayYmd());
  const [memo, setMemo] = useState<string>("");
  const [savedEntry, setSavedEntry] = useState<{ id: string; bookId: string; month: string } | null>(null);
  const confirmedEntry = savedEntry?.bookId === getActiveBookId() ? savedEntry : null;
  const otherSavedMonth = confirmedEntry && confirmedEntry.month !== month ? confirmedEntry.month : null;
  const [invalidFields, setInvalidFields] = useState<QuickField[]>([]);
  const focusTarget = useRef<HTMLElement | null>(null);
  const formId = useId();
  const amountExampleId = `${formId}-amount-example`;
  const amountHintId = entries.length === 0 ? `${formId}-amount-hint` : undefined;
  const aiHintId = canSuggestCategory ? undefined : `${formId}-ai-hint`;
  const [formError, setFormError] = useState<string | null>(null);
  const [aiLoading, setAiLoading] = useState<boolean>(false);
  const [aiError, setAiError] = useState<{
    key: "suggestCategoryMissing" | "suggestCategoryFailed";
    detail?: string;
  } | null>(null);

  function quickAccountName(account: Account): string {
    return accountDisplayName(account, locale);
  }

  const categories = kind === "expense" ? quickExpenseCategories() : quickIncomeCategories();
  const methods = paymentMethods();
  const effectiveCategoryId = categories.some((c) => c.id === categoryId)
    ? categoryId
    : (categories[0]?.id ?? "");
  const effectiveMethodId = methods.some((m) => m.id === methodId)
    ? methodId
    : (methods.find((m) => m.id === "cash")?.id ?? methods[0]?.id ?? "");

  const amountValue = parseQuickAmount(amount);
  const amountError = quickAmountError(amount);
  const methodMessage = kind === "expense" ? "payment" : "deposit";
  const validationMessages = quickEntryMessages[locale];
  const fieldErrors = {
    amount: amountError ? validationMessages[amountError] : "",
    category: effectiveCategoryId ? "" : validationMessages.category,
    method: effectiveMethodId ? "" : validationMessages[methodMessage],
    date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? "" : validationMessages.date,
  };
  const visibleErrors = invalidFields.filter((field) => fieldErrors[field]);

  useLayoutEffect(() => {
    focusTarget.current?.focus();
    focusTarget.current = null;
    if (visibleErrors.length !== invalidFields.length) setInvalidFields(visibleErrors);
  });

  function fieldAttributes(field: QuickField) {
    const invalid = visibleErrors.includes(field);
    const id = `${formId}-${field}`;
    const descriptions = field === "amount" ? [amountExampleId, amountHintId] : [];
    if (invalid) descriptions.push(`${id}-error`);
    return {
      id,
      "aria-invalid": invalid || undefined,
      "aria-describedby": descriptions.filter(Boolean).join(" ") || undefined,
    };
  }

  function focusQuickEntry() {
    const input = document.getElementById(fieldAttributes("amount").id);
    input?.closest("form")?.scrollIntoView?.({ block: "start" });
    input?.focus({ preventScroll: true });
  }

  function fieldError(field: QuickField) {
    return visibleErrors.includes(field) && (
      <p id={`${formId}-${field}-error`} class="home-form-error" role="alert">
        {fieldErrors[field]}
      </p>
    );
  }

  function selectKind(next: QuickKind) {
    setKind(next);
    if (next !== kind) setSelection(loadQuickSelection(next));
  }

  useEffect(() => {
    if (!focusExpense) return;
    if (kind !== "expense") {
      selectKind("expense");
      return;
    }
    focusQuickEntry();
    onExpenseFocused?.();
  }, [focusExpense, kind, onExpenseFocused]);

  async function handleAiAssist() {
    const text = memo.trim();
    if (!canSuggestCategory || !text || aiLoading) return;
    setAiLoading(true);
    setAiError(null);
    try {
      const accounts: SuggestAccountOption[] = [
        ...quickExpenseCategories(),
        ...quickIncomeCategories(),
        ...paymentMethods(),
      ].map((a) => ({ id: a.id, name: a.name, type: a.type }));
      const suggestion = await suggestEntry({ text, today: todayYmd(), accounts });

      const candidates = [suggestion.debitAccountId, suggestion.creditAccountId]
        .filter((id): id is string => id !== null)
        .map((id) => accountById(id))
        .filter((a): a is NonNullable<typeof a> => a !== undefined);
      const categoryAccount = candidates.find(
        (a) => a.type === "expense" || a.type === "revenue",
      );
      const methodAccount = candidates.find(
        (a) => a.type === "asset" || a.type === "liability",
      );

      setFormError(null);
      // カテゴリが推定できなくても、読み取れた項目（支払い方法・金額・日付・摘要）は
      // 反映して、カテゴリだけ手動選択を促す。
      const nextKind = categoryAccount
        ? (categoryAccount.type === "expense" ? "expense" : "income")
        : kind;
      selectKind(nextKind);
      if (!categoryAccount) setAiError({ key: "suggestCategoryMissing" });
      setSelection((current) => ({
        categoryId: categoryAccount?.id ?? current.categoryId,
        methodId: methodAccount?.id ?? current.methodId,
      }));
      if (suggestion.amount !== null) setAmount(String(suggestion.amount));
      if (suggestion.date !== null) setDate(suggestion.date);
      if (suggestion.description !== null) setMemo(suggestion.description);
    } catch (err) {
      setAiError({ key: "suggestCategoryFailed", detail: err instanceof Error ? err.message : undefined });
    } finally {
      setAiLoading(false);
    }
  }

  function handleSubmit(e: JSX.TargetedEvent<HTMLFormElement>) {
    e.preventDefault();
    setSavedEntry(null);
    setFormError(null);
    const fields: QuickField[] = ["amount", "category", "method", "date"];
    const errorsByField = fields.filter((field) => fieldErrors[field]);
    setInvalidFields(errorsByField);
    const firstError = errorsByField[0];
    if (firstError) {
      focusTarget.current = document.getElementById(fieldAttributes(firstError).id);
    }
    if (firstError || amountValue === null) return;
    const categoryAccount = accountById(effectiveCategoryId);
    const input: QuickEntryInput = {
      kind,
      date,
      amount: amountValue,
      categoryAccountId: effectiveCategoryId,
      methodAccountId: effectiveMethodId,
      description: memo.trim() || categoryAccount?.name || messages.ja[kind],
    };
    const entry = buildQuickEntry(input);
    const errors = validateEntry(entry);
    if (errors.length > 0) {
      setFormError(errors.join(" / "));
      return;
    }
    const bookId = getActiveBookId();
    if (!appendEntry(bookId, entry)) {
      setFormError(t.quickEntryFailed);
      return;
    }
    const selection = { categoryId: effectiveCategoryId, methodId: effectiveMethodId };
    setSelection(selection);
    try {
      localStorage.setItem(quickSelectionKey(kind), JSON.stringify(selection));
    } catch {
      // The entry is already saved even if the preference cannot be stored.
    }
    setSavedEntry({ id: entry.id, bookId, month: entry.date.slice(0, 7) });
    setEntries(loadEntries());
    setAmount("");
    setMemo("");
    setFormError(null);
  }

  const maxExpense = summary.byExpenseCategory[0]?.amount || 1;
  const maxIncome = summary.byIncomeCategory[0]?.amount || 1;

  return (
    <div class="home-view">
      <div class="home-month-nav">
        <button
          type="button"
          class="home-month-btn"
          onClick={() => setMonth((m) => shiftMonth(m, -1))}
          aria-label={t.previousMonth}
        >
          <ChevronLeft size={18} />
        </button>
        <button
          type="button"
          class="home-month-label"
          ref={monthLabel}
          onClick={() => setMonth(todayYmd().slice(0, 7))}
          title={t.backToThisMonth}
        >
          {formatMonthLabel(month, locale)}
        </button>
        <button
          type="button"
          class="home-month-btn"
          onClick={() => setMonth((m) => shiftMonth(m, 1))}
          aria-label={t.nextMonth}
        >
          <ChevronRight size={18} />
        </button>
      </div>

      <section class="home-summary-grid">
        <div class="home-summary-card">
          <div class="home-summary-icon home-summary-icon--income">
            <TrendingUp size={18} />
          </div>
          <div class="home-summary-body">
            <span class="home-summary-label">{t.income}</span>
            <span class="home-summary-value num">¥{summary.income.toLocaleString()}</span>
          </div>
        </div>
        <div class="home-summary-card">
          <div class="home-summary-icon home-summary-icon--expense">
            <TrendingDown size={18} />
          </div>
          <div class="home-summary-body">
            <span class="home-summary-label">{t.expense}</span>
            <span class="home-summary-value num">¥{summary.expense.toLocaleString()}</span>
          </div>
        </div>
        <div class="home-summary-card">
          <div class="home-summary-icon home-summary-icon--net">
            <Scale size={18} />
          </div>
          <div class="home-summary-body">
            <span class="home-summary-label">{t.monthNet}</span>
            <span
              class={`home-summary-value num ${summary.net >= 0 ? "home-net-positive" : "home-net-negative"}`}
            >
              {summary.net >= 0 ? "+" : "-"}¥{Math.abs(summary.net).toLocaleString()}
            </span>
          </div>
        </div>
      </section>

      <section class="home-card home-quick-card">
        <div class="home-quick-header">
          <h2 class="home-card-title">
            <CirclePlus size={18} />
            {t.quickEntry}
          </h2>
          <ReceiptImportButton
            label={t.scanReceipt}
            onCreated={() => setEntries(loadEntries())}
          />
        </div>
        <form class="home-quick-form" onSubmit={handleSubmit}>
          <div class="home-kind-toggle" role="group" aria-label={t.entryType}>
            <button
              type="button"
              class={`home-kind-btn${kind === "expense" ? " home-kind-btn-active-expense" : ""}`}
              onClick={() => selectKind("expense")}
            >
              <TrendingDown size={16} />
              {t.expense}
            </button>
            <button
              type="button"
              class={`home-kind-btn${kind === "income" ? " home-kind-btn-active-income" : ""}`}
              onClick={() => selectKind("income")}
            >
              <TrendingUp size={16} />
              {t.income}
            </button>
          </div>

          <div class="home-field">
            <div class="home-amount-label-row">
              <label class="home-field-label" for={fieldAttributes("amount").id}>{t.amount}</label>
              <span id={amountExampleId} class="home-amount-hint">{t.amountExample}</span>
            </div>
            <div class="home-amount-wrap">
              <span class="home-amount-yen">¥</span>
              <input
                class="home-amount-input"
                type="text"
                inputMode="numeric"
                {...fieldAttributes("amount")}
                placeholder="0"
                value={amount}
                onInput={(e) => {
                  setFormError(null);
                  setAmount(e.currentTarget.value);
                }}
              />
            </div>
            {amountHintId && <p id={amountHintId} class="home-amount-hint">{t.firstAmountHint}</p>}
            {fieldError("amount")}
          </div>

          <div
            class="home-field"
            role="group"
            aria-label={t.category}
            tabIndex={visibleErrors.includes("category") ? -1 : undefined}
            {...fieldAttributes("category")}
          >
            <span class="home-field-label">{t.category}</span>
            <div class="home-chip-row">
              {categories.map((c) => (
                <button
                  type="button"
                  key={c.id}
                  class={`home-chip${c.id === effectiveCategoryId ? " home-chip-active" : ""}`}
                  onClick={() => setSelection((current) => ({ ...current, categoryId: c.id }))}
                >
                  {quickAccountName(c)}
                </button>
              ))}
            </div>
            {fieldError("category")}
          </div>

          <div class="home-field-row">
            <div class="home-field">
              <label class="home-field-label" for={fieldAttributes("method").id}>
                {t[methodMessage]}
              </label>
              <select
                {...fieldAttributes("method")}
                value={effectiveMethodId}
                onChange={(e) => setSelection({ categoryId, methodId: e.currentTarget.value })}
              >
                {methods.map((m) => (
                  <option value={m.id} key={m.id}>
                    {quickAccountName(m)}
                  </option>
                ))}
              </select>
              {fieldError("method")}
            </div>
            <div class="home-field">
              <label class="home-field-label" for={fieldAttributes("date").id}>{t.date}</label>
              <input type="date" {...fieldAttributes("date")} value={date} onInput={(e) => setDate(e.currentTarget.value)} />
              {fieldError("date")}
            </div>
          </div>

          <label class="home-field">
            <span class="home-field-label">{t.quickMemo}</span>
            <input
              type="text"
              placeholder={t.quickMemoPlaceholder}
              value={memo}
              onInput={(e) => {
                setMemo(e.currentTarget.value);
                setAiError(null);
              }}
            />
          </label>

          <div class="home-ai-row">
            <button
              type="button"
              class={`home-ai-btn${aiLoading ? " home-ai-btn-loading" : ""}`}
              disabled={!canSuggestCategory || aiLoading || !memo.trim()}
              aria-describedby={aiHintId}
              onClick={handleAiAssist}
            >
              <Sparkles size={16} />
              <span>{aiLoading ? t.suggestingCategory : t.suggestCategory}</span>
            </button>
          </div>
          {aiHintId && <p id={aiHintId} class="home-ai-hint">{t.suggestCategorySetup}</p>}
          {aiError && <p class="home-form-error">{(locale === "ja" ? aiError.detail : undefined) ?? t[aiError.key]}</p>}

          {formError && <p class="home-form-error">{locale === "ja" ? formError : t.quickEntryFailed}</p>}

          <button type="submit" class="home-submit-btn">
            {t.add}
          </button>
        </form>
        <div class="home-save-status" role="status">
          {confirmedEntry && (
            <span key={confirmedEntry.id}>
              {otherSavedMonth
                ? t.quickEntrySavedInMonth.replace("{month}", formatMonthLabel(otherSavedMonth, locale))
                : t.quickEntrySaved}
            </span>
          )}
        </div>
        {confirmedEntry && (
          <div class="home-save-actions">
            {otherSavedMonth && (
              <button type="button" class="btn" onClick={() => {
                setMonth(otherSavedMonth);
                monthLabel.current?.focus();
              }}>
                {t.showSavedMonth}
              </button>
            )}
            {onViewEntry && (
              <button type="button" class="btn home-view-entry" onClick={() => onViewEntry(confirmedEntry.id)}>
                {t.viewInJournal}
              </button>
            )}
          </div>
        )}
      </section>

      {monthEntries.length === 0 ? (
        <section class="home-card home-empty-card">
          <div class="home-empty-state">
            <div class="home-empty-icon">
              <PackageOpen size={28} />
            </div>
            <p class="home-empty-title">{t.emptyMonth.replace("{month}", formatMonthLabel(month, locale))}</p>
            <p class="home-empty-desc">
              {t.emptyMonthHint}
            </p>
            <button type="button" class="btn btn-primary home-empty-action" onClick={focusQuickEntry}>
              {t.emptyAction}
            </button>
          </div>
        </section>
      ) : (
        <div class="home-content-grid">
          <section class="home-card">
            <h2 class="home-card-title">
              <ChartPie size={18} />
              {t.categoryBreakdown}
            </h2>
            {summary.byExpenseCategory.length === 0 ? (
              <p class="home-breakdown-empty">{t.emptyMonthExpenses}</p>
            ) : (
              <ul class="home-breakdown-list">
                {summary.byExpenseCategory.map((c) => (
                  <li class="home-breakdown-row" key={c.account.id}>
                    <span class="home-breakdown-name">{accountDisplayName(c.account, locale)}</span>
                    <span class="home-breakdown-bar-track">
                      <span
                        class="home-breakdown-bar-fill"
                        style={{ width: `${Math.round((c.amount / maxExpense) * 100)}%` }}
                      />
                    </span>
                    <span class="home-breakdown-amount num">¥{c.amount.toLocaleString()}</span>
                  </li>
                ))}
              </ul>
            )}

            {summary.byIncomeCategory.length > 0 && (
              <div class="home-breakdown-income">
                <h3 class="home-breakdown-subtitle">{t.incomeBreakdown}</h3>
                <ul class="home-breakdown-list home-breakdown-list--small">
                  {summary.byIncomeCategory.map((c) => (
                    <li class="home-breakdown-row home-breakdown-row--income" key={c.account.id}>
                      <span class="home-breakdown-name">{accountDisplayName(c.account, locale)}</span>
                      <span class="home-breakdown-bar-track home-breakdown-bar-track--income">
                        <span
                          class="home-breakdown-bar-fill home-breakdown-bar-fill--income"
                          style={{ width: `${Math.round((c.amount / maxIncome) * 100)}%` }}
                        />
                      </span>
                      <span class="home-breakdown-amount num">¥{c.amount.toLocaleString()}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>

          <section class="home-card">
            <h2 class="home-card-title">
              <History size={18} />
              {t.recentEntries}
            </h2>
            <ul class="home-recent-list">
              {recentEntries.map((entry) => {
                const gist = describeEntry(entry, locale);
                return (
                  <li class="home-recent-row" key={entry.id}>
                    <span class="home-recent-date">{formatDay(entry.date)}</span>
                    <span class="home-recent-desc">{entry.description}</span>
                    <span class="home-recent-category">{gist.label}</span>
                    <span
                      class={`home-recent-amount num${
                        gist.tone === "expense"
                          ? " home-amount-expense"
                          : gist.tone === "income"
                            ? " home-amount-income"
                            : ""
                      }`}
                    >
                      {gist.tone === "expense" ? "-" : gist.tone === "income" ? "+" : ""}¥
                      {gist.amount.toLocaleString()}
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>
        </div>
      )}
    </div>
  );
}
