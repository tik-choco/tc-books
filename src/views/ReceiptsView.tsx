// 領収書ビュー: 発行した領収書と受け取った書類の一覧・検索・一括出力と、履歴の検証結果。
// 記録は store.ts の領収書ログ (receiptLog.ts) を読み、subscribeBooks で他タブや同期の変更を反映する。
import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { Eye, Plus, ReceiptJapaneseYen, ShieldCheck } from "lucide-preact";
import { ReceiptDetail, statusLabel } from "../components/ReceiptDetail";
import { ReceiptIssueForm } from "../components/ReceiptIssueForm";
import { ReceivedDetail, ReceivedForm, ReceivedTable } from "../components/ReceivedDocuments";
import { ReceiptVerify } from "../components/ReceiptVerify";
import { LEDGER_MESSAGES } from "../lib/ledgerMessages";
import { useLocale } from "../lib/locale";
import { messages } from "../lib/messages";
import { downloadBlob } from "../lib/receiptImage";
import { exportReceipts } from "../lib/receiptExport";
import { filterReceipts, filterReceived, journalProblems, receiptStates, receivedStates, verifyReceiptLog, type LogReport, type ReceiptStatus } from "../lib/receiptLog";
import { fill, RECEIPT_MESSAGES } from "../lib/receiptMessages";
import { formatPayerName, formatReceiptNo, formatYen } from "../lib/receipts";
import { checkSeal } from "../lib/receiptSeal";
import { getActiveBook, getActiveBookId, loadEntries, loadReceiptEvents, receiptLogEvidence, restoreReceiptEntries, subscribeBooks } from "../lib/store";
import "../styles/receipts.css";

type ModalState = { kind: "form"; correcting?: string; returning?: string } | { kind: "detail"; id: string } | { kind: "verify" }
  | { kind: "receivedForm"; correcting?: string } | { kind: "received"; id: string } | null;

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
  const [tab, setTab] = useState<"issued" | "received">("issued");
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
  const received = useMemo(() => receivedStates(events), [eventKey]);
  const criteria = useMemo(() => ({
    from: filter.from, to: filter.to, min: amountOf(filter.min), max: amountOf(filter.max), payer: filter.payer, status: (filter.status || undefined) as ReceiptStatus | undefined,
  }), [filter]);
  const shown = useMemo(() => filterReceipts(states, criteria), [states, criteria]);
  const shownReceived = useMemo(() => filterReceived(received, criteria), [received, criteria]);
  const isReceived = tab === "received";
  const count = isReceived ? shownReceived.length : shown.length;
  const total = isReceived ? shownReceived.reduce((sum, state) => sum + (state.status === "active" ? state.document.amount : 0), 0)
    : shown.reduce((sum, state) => sum + (state.status !== "active" ? 0 : state.receipt.returnOf ? -state.receipt.amount : state.receipt.amount), 0);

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
  const returning = modal?.kind === "form" ? find(modal.returning) : undefined;
  const findReceived = (id: string | undefined) => received.find(state => state.document.id === id);
  const receivedDetail = modal?.kind === "received" ? findReceived(modal.id) : undefined;
  const correctingReceived = modal?.kind === "receivedForm" ? findReceived(modal.correcting) : undefined;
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
      const { bytes, missing } = await exportReceipts(getActiveBook(), isReceived ? [] : shown, isReceived ? shownReceived : [], await report(bookId));
      downloadBlob(new Blob([bytes], { type: "application/zip" }), `tc-books-receipts-${new Date().toISOString().slice(0, 10)}.zip`);
      if (missing.length) setExportNote(fill(rt.exportMissing, { numbers: missing.join(", ") }));
    } catch (error) {
      console.warn("tc-books: failed to export receipts", error);
      setExportNote(rt.exportFailed);
    } finally {
      setExporting(false);
    }
  }

  function chooseTab(next: "issued" | "received") {
    setTab(next);
    setFilter(EMPTY_FILTER);
    setExportNote("");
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
            <span class="rv-title" role="heading" aria-level={1}>{isReceived ? rt.tabReceived : t.receiptIssuing}</span>
            <span class="rv-subtitle">{isReceived ? rt.receivedSubtitle : t.receiptSubtitle}</span>
          </div>
          <div class="rv-actions">
            <button type="button" class="rv-btn rv-btn-ghost" onClick={() => setModal({ kind: "verify" })}>
              <ShieldCheck size={15} /> {rt.verifyOpen}
            </button>
            <button type="button" class="rv-btn rv-btn-primary" onClick={() => setModal({ kind: isReceived ? "receivedForm" : "form" })}>
              <Plus size={15} /> {isReceived ? rt.receivedNew : t.receiptNew}
            </button>
          </div>
        </div>
        <div class="rv-tabs" role="tablist">
          {(["issued", "received"] as const).map(id => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} class="rv-tab" onClick={() => chooseTab(id)}>{id === "issued" ? rt.tabIssued : rt.tabReceived}</button>
          ))}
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

        {(isReceived ? received : states).length === 0 ? (
          <div class="rv-empty">
            <ReceiptJapaneseYen size={28} />
            <p class="rv-empty-title">{isReceived ? rt.receivedEmpty : t.receiptEmptyTitle}</p>
            <p class="rv-empty-sub">{isReceived ? rt.receivedEmptyHint : t.receiptEmptyHint}</p>
          </div>
        ) : <>
          <details class="rv-details">
            <summary>{rt.search}</summary>
            <div class="rv-filters">
              <label class="rv-field"><span>{rt.from}</span><input type="date" value={filter.from} onInput={setField("from")} /></label>
              <label class="rv-field"><span>{rt.to}</span><input type="date" value={filter.to} onInput={setField("to")} /></label>
              <label class="rv-field"><span>{rt.min}</span><input type="number" min={0} value={filter.min} onInput={setField("min")} /></label>
              <label class="rv-field"><span>{rt.max}</span><input type="number" min={0} value={filter.max} onInput={setField("max")} /></label>
              <label class="rv-field"><span>{isReceived ? rt.partnerSearch : rt.payer}</span><input value={filter.payer} onInput={setField("payer")} /></label>
              <label class="rv-field"><span>{rt.status}</span>
                <select value={filter.status} onChange={setField("status")}>
                  <option value="">{rt.all}</option>
                  {(["active", "corrected", "reissued", "void"] as const).filter(status => !isReceived || status !== "reissued").map(status => <option key={status} value={status}>{statusLabel(status, rt)}</option>)}
                </select>
              </label>
              <button type="button" class="rv-btn rv-btn-ghost" disabled={exporting || !count} onClick={handleExport}>{exporting ? rt.exporting : rt.exportZip}</button>
            </div>
            {exportNote && <p role="alert">{exportNote}</p>}
          </details>
          <p class="rv-help">{fill(rt.total, { count, amount: formatYen(total) })}</p>
          {count === 0 ? <div class="rv-empty"><p class="rv-empty-title">{rt.noMatch}</p></div> : isReceived ? (
            <ReceivedTable states={shownReceived} onOpen={id => setModal({ kind: "received", id })} />
          ) : (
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
                        <td class="num">{formatYen(receipt.returnOf ? -receipt.amount : receipt.amount)}</td>
                        <td class="rv-note-cell">{receipt.note}</td>
                        <td><span class={`rv-badge${state.entryId ? "" : " rv-badge--none"}`}>{state.entryId ? t.receiptJournalRecorded : "—"}</span></td>
                        <td>{receipt.returnOf ? `${rt.returnTag} · ` : ""}{statusLabel(status, rt)}{state.returns && ` (${rt.returnedList} ${formatYen(state.returns.reduce((sum, item) => sum + item.amount, 0))})`}{(state.conflict || state.returnConflict) && " ⚠"}</td>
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

      {modal?.kind === "form" && (!modal.correcting || correcting) && (!modal.returning || returning) && <ReceiptIssueForm
        correcting={correcting} returning={returning} last={states.find(state => state.event.type === "issue" && !state.receipt.returnOf)}
        onClose={() => setModal(null)} onIssued={id => { setData(load()); setModal({ kind: "detail", id }); }}
      />}
      {detail && <ReceiptDetail
        key={detail.receipt.id} state={detail} replacementNo={find(detail.replacedBy)?.receipt.no}
        onClose={() => setModal(null)} onOpen={id => { setData(load()); setModal({ kind: "detail", id }); }}
        onCorrect={() => setModal({ kind: "form", correcting: detail.receipt.id })}
        onReturn={() => setModal({ kind: "form", returning: detail.receipt.id })}
      />}
      {modal?.kind === "receivedForm" && (!modal.correcting || correctingReceived) && <ReceivedForm
        states={received} entries={entries} correcting={correctingReceived}
        onClose={() => setModal(null)} onSaved={id => { setData(load()); setModal({ kind: "received", id }); }}
      />}
      {receivedDetail && <ReceivedDetail
        key={receivedDetail.document.id} state={receivedDetail} entry={entries.find(entry => entry.id === receivedDetail.document.entryId)}
        onClose={() => setModal(null)} onOpen={id => setModal({ kind: "received", id })}
        onCorrect={() => setModal({ kind: "receivedForm", correcting: receivedDetail.document.id })}
      />}
      {(modal?.kind === "verify" || verifyCode !== undefined && !modal) && <ReceiptVerify code={verifyCode ?? ""} onClose={closeVerify} />}
    </div>
  );
}
