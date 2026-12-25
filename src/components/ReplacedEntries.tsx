import { useEffect, useState } from "preact/hooks";
import type { JSX } from "preact";
import { RotateCcw, Trash2 } from "lucide-preact";
import type { JournalLine } from "../types";
import { accountById, accountDisplayName } from "../lib/accounts";
import { dismissReplacedEntry, getActiveBookId, loadReplacedEntries, receiptNoOfEntry, restoreReplacedEntry, subscribeBooks, type ReplacedEntry } from "../lib/store";
import { useLocale } from "../lib/locale";
import { messages } from "../lib/messages";
import { fill, RECEIPT_MESSAGES } from "../lib/receiptMessages";

const load = () => {
  const bookId = getActiveBookId();
  return { bookId, items: loadReplacedEntries(bookId) };
};

/** The versions of entries that a change from another device replaced. Shows nothing when there are none. */
export function ReplacedEntries(): JSX.Element | null {
  const locale = useLocale();
  const t = messages[locale];
  const [{ bookId, items }, setHistory] = useState(load);
  useEffect(() => subscribeBooks(() => setHistory(load())), []);
  if (!items.length) return null;

  function accountName(accountId: string): string {
    const account = accountById(accountId);
    return account ? accountDisplayName(account, locale) : t.unknownAccount;
  }

  function side(lines: JournalLine[], key: "debit" | "credit"): string {
    return lines.filter(line => line[key] > 0).map(line => `${accountName(line.accountId)} ¥${line[key].toLocaleString("ja-JP")}`).join(", ");
  }

  function restore(item: ReplacedEntry) {
    if (restoreReplacedEntry(bookId, item)) return;
    const no = receiptNoOfEntry(item.entry.id, bookId);
    alert(no === null ? t.restoreVersionFailed : fill(RECEIPT_MESSAGES[locale].entryLocked, { no }));
  }

  function dismiss(item: ReplacedEntry) {
    if (confirm(`${t.confirmDismissVersion}\n${item.entry.date} ${item.entry.description}`)) dismissReplacedEntry(bookId, item);
  }

  return (
    <details class="jv-replaced">
      <summary>{t.replacedEntries} ({items.length})</summary>
      <p>{t.replacedEntriesHint}</p>
      <ul>
        {items.map(item => {
          const { entry, at, deleted } = item;
          const time = new Date(at);
          return (
            <li key={`${entry.id} ${entry.updatedAt} ${at}`}>
              <div class="jv-replaced-body">
                <div class="jv-desc">{entry.date} {entry.description || t.noDescription}</div>
                <div>{side(entry.lines, "debit")} / {side(entry.lines, "credit")}</div>
                {entry.memo ? <div class="jv-memo">{entry.memo}</div> : null}
                <div class="jv-memo">
                  {deleted ? t.replacedByDelete : t.replacedByEdit}
                  {Number.isNaN(time.getTime()) ? null : <> · <time dateTime={at}>{time.toLocaleString(locale)}</time></>}
                </div>
              </div>
              <div class="jv-row-actions">
                <button type="button" class="jv-btn jv-btn-plain" onClick={() => restore(item)}>
                  <RotateCcw size={15} /> {t.restoreThisVersion}
                </button>
                <button type="button" class="jv-icon-btn jv-icon-btn--danger" onClick={() => dismiss(item)} title={t.dismissVersion} aria-label={t.dismissVersion}>
                  <Trash2 size={15} />
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
