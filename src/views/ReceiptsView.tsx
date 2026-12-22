// 領収書発行ビュー: 発行履歴の一覧・検索・一括出力と、履歴の検証結果。
// 記録は store.ts の領収書ログ (receiptLog.ts) を読み、subscribeBooks で他タブや同期の変更を反映する。
import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { Eye, Plus, ReceiptJapaneseYen, ShieldCheck } from "lucide-preact";
import { ReceiptDetail, statusLabel } from "../components/ReceiptDetail";
import { ReceiptIssueForm } from "../components/ReceiptIssueForm";
import { ReceiptVerify } from "../components/ReceiptVerify";
import { LEDGER_MESSAGES } from "../lib/ledgerMessages";
import { useLocale } from "../lib/locale";
import { messages } from "../lib/messages";
import { downloadBlob } from "../lib/receiptImage";
import { exportReceipts } from "../lib/receiptExport";
import { filterReceipts, journalProblems, receiptStates, verifyReceiptLog, type LogReport, type ReceiptStatus } from "../lib/receiptLog";
import { fill, RECEIPT_MESSAGES } from "../lib/receiptMessages";
import { formatPayerName, formatReceiptNo, formatYen } from "../lib/receipts";
import { checkSeal } from "../lib/receiptSeal";
import { getActiveBook, getActiveBookId, loadEntries, loadReceiptEvents, receiptLogEvidence, restoreReceiptEntries, subscribeBooks } from "../lib/store";
import "../styles/receipts.css";

type ModalState = { kind: "form"; correcting?: string } | { kind: "detail"; id: string } | { kind: "verify" } | null;

/** この画面を開き直しても、確認済みの署名を調べ直さない */
const checkedSignatures = new Set<string>();

async function report(bookId: string): Promise<LogReport> {
  return verifyReceiptLog(loadReceiptEvents(bookId), { ...receiptLogEvidence(bookId), checkSeal, checked: checkedSignatures });
}

function load() {
  const bookId = getActiveBookId();
  const events = loadReceiptEvents(bookId);
  return { bookId, events, entries: loadEntries(bookId) };
}

const EMPTY_FILTER = { from: "", to: "", min: "", max: "", payer: "", status: "" };

export function ReceiptsView({ verifyCode, onVerifyClosed }: { verifyCode?: string; onVerifyClosed?: () => void }): JSX.Element {
  const locale = useLocale();
  const t = messages[locale];
  const rt = RECEIPT_MESSAGES[locale];
  const [data, setData] = useState(load);
  const [modal, setModal] = useState<ModalState>(null);
  const [filter, setFilter] = useState(EMPTY_FILTER);
  const [check, setCheck] = useState<LogReport | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportNote, setExportNote] = useState("");

  useEffect(() => subscribeBooks(() => setData(load())), []);

  const { bookId, events, entries } = data;
  const eventKey = `${bookId} ${events.map(event => event.id).join()}`;
  const states = useMemo(() => receiptStates(events), [eventKey]);
  const problems = useMemo(() => journalProblems(events, entries), [eventKey, entries]);
  const amountOf = (text: string) => text.trim() === "" || !Number.isFinite(Number(text)) ? undefined : Number(text);
  const shown = useMemo(() => filterReceipts(states, {
    from: filter.from, to: filter.to, min: amountOf(filter.min), max: amountOf(filter.max), payer: filter.payer, status: (filter.status || undefined) as ReceiptStatus | undefined,
  }), [states, filter]);

  useEffect(() => {
    let stale = false;
    setCheck(null);
    void report(bookId).then(next => { if (!stale) setCheck(next); }, error => console.warn("tc-books: failed to check the receipt history", error));
    return () => { stale = true; };
  }, [eventKey]);
  // 帳簿を切り替えたら、開いていた領収書は閉じる
  useEffect(() => { setModal(null); setExportNote(""); }, [bookId]);

  const find = (id: string | undefined) => states.find(state => state.receipt.id === id);
  const detail = modal?.kind === "detail" ? find(modal.id) : undefined;
  const correcting = modal?.kind === "form" ? find(modal.correcting) : undefined;
  const restorable = problems.flatMap(problem => problem.restore ? [problem.restore] : []);

  // 敬称は日本語表示のときだけ付ける（発行する領収書には常に付く）。
  const payerLabel = (name: string) => locale === "ja" ? formatPayerName(name) : name;
  const setField = (field: keyof typeof EMPTY_FILTER) => (event: JSX.TargetedEvent<HTMLInputElement | HTMLSelectElement>) => {
    const { value } = event.currentTarget;
    setFilter(current => ({ ...current, [field]: value }));
  };

  async function handleExport() {
    if (exporting) return;
    setExporting(true);
    setExportNote("");
    try {
      const { bytes, missing } = await exportReceipts(getActiveBook(), shown, await report(bookId));
      downloadBlob(new Blob([bytes], { type: "application/zip" }), `tc-books-receipts-${new Date().toISOString().slice(0, 10)}.zip`);
      if (missing.length) setExportNote(fill(rt.exportMissing, { numbers: missing.join(", ") }));
    } catch (error) {
      console.warn("tc-books: failed to export receipts", error);
      setExportNote(rt.exportFailed);
    } finally {
      setExporting(false);
    }
  }

  function closeVerify() {
    setModal(null);
    onVerifyClosed?.();
  }

  return (
    <div class="rv-view">
      <div class="rv-inner">
        <div class="rv-toolbar">
          <div class="rv-heading">
            <span class="rv-title" role="heading" aria-level={1}>{t.receiptIssuing}</span>
            <span class="rv-subtitle">{t.receiptSubtitle}</span>
          </div>
          <div class="rv-actions">
            <button type="button" class="rv-btn rv-btn-ghost" onClick={() => setModal({ kind: "verify" })}>
              <ShieldCheck size={15} /> {rt.verifyOpen}
            </button>
            <button type="button" class="rv-btn rv-btn-primary" onClick={() => setModal({ kind: "form" })}>
              <Plus size={15} /> {t.receiptNew}
            </button>
          </div>
        </div>

        {check && check.problems.length > 0 && <div class="rv-notice" role="alert">
          <strong>{rt.logProblems}</strong>
          <ul>{[...new Set(check.problems.map(problem => problem.kind))].map(kind =>
            <li key={kind}>{rt[kind]} ({check.problems.filter(problem => problem.kind === kind).length})</li>)}</ul>
          <span>{rt.problemHelp}</span>
        </div>}
        {problems.length > 0 && <div class="rv-notice" role="alert">
          <strong>{rt.journalProblems}</strong>
          <ul>{problems.map(problem => <li key={`${problem.kind}:${problem.entryId}`}>{fill(rt[problem.kind], { no: problem.no })}</li>)}</ul>
          {restorable.length > 0 && <button type="button" class="rv-inline-btn" onClick={() => restoreReceiptEntries(restorable, bookId)}>{rt.restore}</button>}
        </div>}

        {states.length === 0 ? (
          <div class="rv-empty">
            <ReceiptJapaneseYen size={28} />
            <p class="rv-empty-title">{t.receiptEmptyTitle}</p>
            <p class="rv-empty-sub">{t.receiptEmptyHint}</p>
          </div>
        ) : <>
          <details class="rv-details">
            <summary>{rt.search}</summary>
            <div class="rv-filters">
              <label class="rv-field"><span>{rt.from}</span><input type="date" value={filter.from} onInput={setField("from")} /></label>
              <label class="rv-field"><span>{rt.to}</span><input type="date" value={filter.to} onInput={setField("to")} /></label>
              <label class="rv-field"><span>{rt.min}</span><input type="number" min={0} value={filter.min} onInput={setField("min")} /></label>
              <label class="rv-field"><span>{rt.max}</span><input type="number" min={0} value={filter.max} onInput={setField("max")} /></label>
              <label class="rv-field"><span>{rt.payer}</span><input value={filter.payer} onInput={setField("payer")} /></label>
              <label class="rv-field"><span>{rt.status}</span>
                <select value={filter.status} onChange={setField("status")}>
                  <option value="">{rt.all}</option>
                  {(["active", "corrected", "reissued", "void"] as const).map(status => <option key={status} value={status}>{statusLabel(status, rt)}</option>)}
                </select>
              </label>
              <button type="button" class="rv-btn rv-btn-ghost" disabled={exporting || !shown.length} onClick={handleExport}>{exporting ? rt.exporting : rt.exportZip}</button>
            </div>
            {exportNote && <p role="alert">{exportNote}</p>}
          </details>
          <p class="rv-help">{fill(rt.total, { count: shown.length, amount: formatYen(shown.reduce((sum, state) => sum + (state.status === "active" ? state.receipt.amount : 0), 0)) })}</p>
          {shown.length === 0 ? <div class="rv-empty"><p class="rv-empty-title">{rt.noMatch}</p></div> : (
            <div class="rv-table-wrap">
              <table class="rv-table">
                <thead>
                  <tr>
                    <th>No</th><th>{rt.transactionDate}</th><th>{t.receiptPayer}</th><th>{t.amount}</th><th>{t.receiptNote}</th>
                    <th>{t.receiptJournalEntry}</th><th>{rt.status}</th><th>{t.actions}</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map(state => {
                    const { receipt, status } = state;
                    return (
                      <tr key={receipt.id} class={status === "active" ? undefined : "rv-row-closed"}>
                        <td class="rv-no">{formatReceiptNo(receipt.no)}{state.numberConflict && <span class="rv-number-conflict"><strong>{LEDGER_MESSAGES[locale].receiptConflict}</strong></span>}</td>
                        <td class="rv-date">{receipt.transactionDate}</td>
                        <td>{payerLabel(receipt.payerName)}</td>
                        <td class="num">{formatYen(receipt.amount)}</td>
                        <td class="rv-note-cell">{receipt.note}</td>
                        <td><span class={`rv-badge${state.entryId ? "" : " rv-badge--none"}`}>{state.entryId ? t.receiptJournalRecorded : "—"}</span></td>
                        <td>{statusLabel(status, rt)}{state.conflict && " ⚠"}</td>
                        <td>
                          <button type="button" class="rv-icon-btn" onClick={() => setModal({ kind: "detail", id: receipt.id })} title={rt.open} aria-label={`${rt.open} ${formatReceiptNo(receipt.no)}`}>
                            <Eye size={15} />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {check && <details class="rv-details">
            <summary>{rt.integrity}</summary>
            {!check.problems.length && <p>{fill(rt.integrityOk, { count: check.events })}</p>}
            {check.unsigned > 0 && <p>{fill(rt.unsigned, { count: check.unsigned })}</p>}
            <p>{rt.fingerprint}: <span class="rv-code">{check.fingerprint}</span><br /><span class="rv-help">{rt.fingerprintHelp}</span></p>
          </details>}
        </>}
      </div>

      {modal?.kind === "form" && (!modal.correcting || correcting) && <ReceiptIssueForm
        correcting={correcting} last={states.find(state => state.event.type === "issue")}
        onClose={() => setModal(null)} onIssued={id => { setData(load()); setModal({ kind: "detail", id }); }}
      />}
      {detail && <ReceiptDetail
        key={detail.receipt.id} state={detail} replacementNo={find(detail.replacedBy)?.receipt.no}
        onClose={() => setModal(null)} onOpen={id => { setData(load()); setModal({ kind: "detail", id }); }}
        onCorrect={() => setModal({ kind: "form", correcting: detail.receipt.id })}
      />}
      {(modal?.kind === "verify" || verifyCode !== undefined && !modal) && <ReceiptVerify code={verifyCode ?? ""} onClose={closeVerify} />}
    </div>
  );
}
