import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { NotebookPen, Pencil, Plus, Search, Trash2 } from "lucide-preact";
import type { EntrySource, JournalEntry } from "../types";
import { deleteEntry, loadEntries, receiptNoOfEntry, subscribeBooks } from "../lib/store";
import { accountById, accountDisplayName } from "../lib/accounts";
import { todayYmd } from "../lib/journal";
import { EntryEditor } from "../components/EntryEditor";
import { ReplacedEntries } from "../components/ReplacedEntries";
import { FirstTransactionEmptyState } from "../components/FirstTransactionEmptyState";
import { ReceiptImportButton } from "../components/ReceiptImport";
import { useLocale } from "../lib/locale";
import { messages } from "../lib/messages";
import { fill, RECEIPT_MESSAGES } from "../lib/receiptMessages";
import "../styles/journal.css";

const SOURCE_LABEL: Record<EntrySource, keyof typeof messages.ja> = {
  manual: "sourceManual",
  quick: "sourceQuick",
  ocr: "sourceOcr",
  receipt: "sourceReceipt",
};

type EditorState = { mode: "new" } | { mode: "edit"; entry: JournalEntry };

export function JournalView({ focusEntryId }: { focusEntryId?: string }): JSX.Element {
  const entryRow = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    const row = entryRow.current;
    row?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: "center", inline: "start" });
  }, [focusEntryId]);
  const locale = useLocale();
  const t = messages[locale];
  const monthFormat = useMemo(
    () => new Intl.DateTimeFormat(locale, { year: "numeric", month: "long", timeZone: "UTC" }),
    [locale],
  );

  function accountName(accountId: string): string {
    const account = accountById(accountId);
    return account ? accountDisplayName(account, locale) : t.unknownAccount;
  }

  const [entries, setEntries] = useState<JournalEntry[]>(() => loadEntries());
  const [month, setMonth] = useState("");
  const [search, setSearch] = useState("");
  const [editor, setEditor] = useState<EditorState | null>(null);

  useEffect(() => subscribeBooks(() => setEntries(loadEntries())), []);

  const monthOptions = useMemo(() => {
    const set = new Set<string>();
    set.add(todayYmd().slice(0, 7));
    for (const entry of entries) set.add(entry.date.slice(0, 7));
    return Array.from(set).sort((a, b) => b.localeCompare(a));
  }, [entries]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return entries.filter((entry) => {
      if (month && !entry.date.startsWith(month)) return false;
      if (q) {
        const haystack = `${entry.description} ${entry.memo ?? ""}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [entries, month, search]);

  function openNew() {
    setEditor({ mode: "new" });
  }

  function openEdit(entry: JournalEntry) {
    setEditor({ mode: "edit", entry });
  }

  function closeEditor() {
    setEditor(null);
  }

  function lockedByReceipt(entry: JournalEntry): boolean {
    const no = receiptNoOfEntry(entry.id);
    if (no !== null) alert(fill(RECEIPT_MESSAGES[locale].entryLocked, { no }));
    return no !== null;
  }

  function handleDeleteRow(entry: JournalEntry) {
    if (lockedByReceipt(entry)) return;
    const ok = confirm(`${t.confirmDeleteEntry}\n${entry.date} ${entry.description}`);
    if (!ok) return;
    deleteEntry(entry.id);
  }

  function handleDeleteFromEditor(entry: JournalEntry) {
    if (lockedByReceipt(entry)) return;
    const ok = confirm(`${t.confirmDeleteEntry}\n${entry.date} ${entry.description}`);
    if (!ok) return;
    deleteEntry(entry.id);
    closeEditor();
  }

  return (
    <div class="jv-view">
      <div class="jv-inner">
        <p class="view-purpose">{t.tourJournal}</p>
        <div class="jv-toolbar">
          <div class="jv-filters">
            <select class="jv-select" value={month} onChange={(e) => setMonth(e.currentTarget.value)}>
              <option value="">{t.allPeriods}</option>
              {monthOptions.map((ym) => {
                const date = new Date(`${ym}-01T00:00:00Z`);
                return (
                  <option key={ym} value={ym}>
                    {Number.isNaN(date.getTime()) ? ym : monthFormat.format(date)}
                  </option>
                );
              })}
            </select>
            <label class="jv-search">
              <Search size={14} />
              <input
                value={search}
                placeholder={t.searchEntries}
                onInput={(e) => setSearch(e.currentTarget.value)}
              />
            </label>
          </div>
          <div class="jv-actions">
            <button type="button" class="jv-btn jv-btn-primary" onClick={openNew}>
              <Plus size={15} /> {t.newEntry}
            </button>
            <ReceiptImportButton label={t.importReceipt} />
          </div>
        </div>

        {entries.length === 0 ? (
          <FirstTransactionEmptyState />
        ) : filtered.length === 0 ? (
          <div class="jv-empty">
            <NotebookPen size={28} />
            <p class="jv-empty-title">{t.noMatchingEntries}</p>
            <p class="jv-empty-sub">{t.changeEntryFilters}</p>
          </div>
        ) : (
          <div class="jv-table-wrap">
            <table class="jv-table">
              <thead>
                <tr>
                  <th>{t.date}</th>
                  <th>{t.description}</th>
                  <th>{t.debitAccountAmount}</th>
                  <th>{t.creditAccountAmount}</th>
                  <th>{t.source}</th>
                  <th>{t.actions}</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((entry) => {
                  const debitLines = entry.lines.filter((line) => line.debit > 0);
                  const creditLines = entry.lines.filter((line) => line.credit > 0);
                  const isTarget = entry.id === focusEntryId;
                  return (
                    <tr key={entry.id} ref={isTarget ? entryRow : undefined} tabIndex={isTarget ? -1 : undefined}>
                      <td class="jv-date">{entry.date}</td>
                      <td class="jv-desc-cell">
                        <div class="jv-desc">{entry.description || t.noDescription}</div>
                        {entry.memo ? <div class="jv-memo">{entry.memo}</div> : null}
                      </td>
                      <td>
                        <div class="jv-lines">
                          {debitLines.map((line, i) => (
                            <div class="jv-line-row" key={`${entry.id}-d-${i}`}>
                              <span class="jv-account">{accountName(line.accountId)}</span>
                              <span class="num jv-amount jv-amount--debit">
                                ¥{line.debit.toLocaleString("ja-JP")}
                              </span>
                            </div>
                          ))}
                        </div>
                      </td>
                      <td>
                        <div class="jv-lines">
                          {creditLines.map((line, i) => (
                            <div class="jv-line-row" key={`${entry.id}-c-${i}`}>
                              <span class="jv-account">{accountName(line.accountId)}</span>
                              <span class="num jv-amount jv-amount--credit">
                                ¥{line.credit.toLocaleString("ja-JP")}
                              </span>
                            </div>
                          ))}
                        </div>
                      </td>
                      <td>
                        <span class={`jv-badge jv-badge--${entry.source}`}>{t[SOURCE_LABEL[entry.source]]}</span>
                      </td>
                      <td>
                        <div class="jv-row-actions">
                          <button
                            type="button"
                            class="jv-icon-btn"
                            onClick={() => openEdit(entry)}
                            title={t.edit}
                            aria-label={t.edit}
                          >
                            <Pencil size={15} />
                          </button>
                          <button
                            type="button"
                            class="jv-icon-btn jv-icon-btn--danger"
                            onClick={() => handleDeleteRow(entry)}
                            title={t.delete}
                            aria-label={t.delete}
                          >
                            <Trash2 size={15} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <ReplacedEntries />
      </div>

      {editor ? (
        <EntryEditor
          entry={editor.mode === "edit" ? editor.entry : null}
          onClose={closeEditor}
          onDelete={editor.mode === "edit" ? () => handleDeleteFromEditor(editor.entry) : undefined}
        />
      ) : null}
    </div>
  );
}
