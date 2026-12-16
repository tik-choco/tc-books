// 領収書発行ビュー: 発行履歴テーブル + 新規発行フォーム(モーダル) + 印刷プレビュー。
// データは store.ts を直読みし、subscribeBooks で他タブ等の変更を即座に反映する
// （props無し・自己完結、docs/CONTRACTS.md の Views 節を参照）。
// 印刷はPDFライブラリを使わず window.print() + @media print CSSに委譲する
// （既存のReceiptImport＝受け取った領収書のOCR取り込みとは別物）。
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { ImageDown, Plus, Printer, ReceiptJapaneseYen, Trash2, X } from "lucide-preact";
import type { IssuedReceipt, ReceiptIssueInput } from "../types";
import {
  deleteIssuedReceipt,
  loadIssuedReceipts,
  loadReceiptIssuerName,
  nextReceiptIssueNo,
  reissueConflictingReceipt,
  saveReceiptIssuerName,
  subscribeBooks,
  upsertEntry,
  upsertIssuedReceipt,
} from "../lib/store";
import {
  buildIssuedReceipt,
  buildReceiptJournalEntry,
  formatPayerName,
  formatReceiptNo,
  receiptNumberConflicts,
  formatYen,
  validateReceiptInput,
} from "../lib/receipts";
import { downloadBlob, receiptPngFileName, receiptSheetToPngBlob } from "../lib/receiptImage";
import { accountDisplayName, paymentMethods, quickIncomeCategories } from "../lib/accounts";
import { todayYmd, validateEntry } from "../lib/journal";
import { LEDGER_MESSAGES } from "../lib/ledgerMessages";
import { ReceiptPrintable } from "../components/ReceiptPrintable";
import { useLocale } from "../lib/locale";
import { messages } from "../lib/messages";
import "../styles/receipts.css";

type ModalState = { kind: "form" } | { kind: "preview"; id: string } | null;

function triggerPrint() {
  document.body.classList.add("receipt-printing");
  function onAfterPrint() {
    document.body.classList.remove("receipt-printing");
    window.removeEventListener("afterprint", onAfterPrint);
  }
  window.addEventListener("afterprint", onAfterPrint);
  window.print();
  // フォールバック: afterprint を発火しないブラウザ向けに、
  // (ブロッキングである前提の) print() が戻った直後にも解除しておく。
  document.body.classList.remove("receipt-printing");
}

export function ReceiptsView(): JSX.Element {
  const locale = useLocale();
  const t = messages[locale];
  const [receipts, setReceipts] = useState<IssuedReceipt[]>(() => loadIssuedReceipts());
  const [modal, setModal] = useState<ModalState>(null);

  useEffect(() => subscribeBooks(() => setReceipts(loadIssuedReceipts())), []);

  const conflicts = useMemo(() => receiptNumberConflicts(receipts), [receipts]);
  const preview = modal?.kind === "preview" ? receipts.find(r => r.id === modal.id) : undefined;
  const ledgerText = LEDGER_MESSAGES[locale];
  function conflictNotice(receipt: IssuedReceipt) {
    const conflict = conflicts.get(receipt.id);
    return conflict && <span class="rv-number-conflict">
      <strong>{ledgerText.receiptConflict}</strong>
      {conflict === "later" && <button type="button" class="rv-inline-btn" onClick={() => reissueConflictingReceipt(receipt.id)}>{ledgerText.reissueReceipt}</button>}
    </span>;
  }

  // 敬称「様」は日本語表示のときだけ付ける（印刷される領収書には常に付く）。
  function payerLabel(receipt: IssuedReceipt) {
    return locale === "ja" ? formatPayerName(receipt.payerName) : receipt.payerName;
  }

  function openForm() {
    setModal({ kind: "form" });
  }

  function openPreview(receipt: IssuedReceipt) {
    setModal({ kind: "preview", id: receipt.id });
  }

  function closeModal() {
    setModal(null);
  }

  function handleDelete(receipt: IssuedReceipt) {
    const ok = confirm(
      t.receiptConfirmDelete.replace("{receipt}", () => `${formatReceiptNo(receipt.issueNo)} ${payerLabel(receipt)}`),
    );
    if (!ok) return;
    deleteIssuedReceipt(receipt.id);
  }

  function handleIssued(receipt: IssuedReceipt) {
    setModal({ kind: "preview", id: receipt.id });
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
            <button type="button" class="rv-btn rv-btn-primary" onClick={openForm}>
              <Plus size={15} /> {t.receiptNew}
            </button>
          </div>
        </div>

        {receipts.length === 0 ? (
          <div class="rv-empty">
            <ReceiptJapaneseYen size={28} />
            <p class="rv-empty-title">{t.receiptEmptyTitle}</p>
            <p class="rv-empty-sub">{t.receiptEmptyHint}</p>
          </div>
        ) : (
          <div class="rv-table-wrap">
            <table class="rv-table">
              <thead>
                <tr>
                  <th>No</th>
                  <th>{t.receiptIssueDate}</th>
                  <th>{t.receiptPayer}</th>
                  <th>{t.amount}</th>
                  <th>{t.receiptNote}</th>
                  <th>{t.receiptJournalEntry}</th>
                  <th>{t.actions}</th>
                </tr>
              </thead>
              <tbody>
                {receipts.map((r) => (
                  <tr key={r.id}>
                    <td class="rv-no">{formatReceiptNo(r.issueNo)}{conflictNotice(r)}</td>
                    <td class="rv-date">{r.issueDate}</td>
                    <td>{payerLabel(r)}</td>
                    <td class="num">{formatYen(r.amount)}</td>
                    <td class="rv-note-cell">{r.note}</td>
                    <td>
                      {r.journalEntryId ? (
                        <span class="rv-badge">{t.receiptJournalRecorded}</span>
                      ) : (
                        <span class="rv-badge rv-badge--none">—</span>
                      )}
                    </td>
                    <td>
                      <div class="rv-row-actions">
                        <button
                          type="button"
                          class="rv-icon-btn"
                          onClick={() => openPreview(r)}
                          title={t.receiptPrint}
                          aria-label={t.receiptPrint}
                        >
                          <Printer size={15} />
                        </button>
                        <button
                          type="button"
                          class="rv-icon-btn rv-icon-btn--danger"
                          onClick={() => handleDelete(r)}
                          title={t.delete}
                          aria-label={t.delete}
                        >
                          <Trash2 size={15} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {modal?.kind === "form" ? <ReceiptIssueForm onClose={closeModal} onIssued={handleIssued} /> : null}
      {preview && <ReceiptPreviewModal receipt={preview} conflict={conflictNotice(preview)} onClose={closeModal} />}
    </div>
  );
}

function ReceiptIssueForm(props: { onClose: () => void; onIssued: (receipt: IssuedReceipt) => void }): JSX.Element {
  const { onClose, onIssued } = props;
  const locale = useLocale();
  const t = messages[locale];

  const methods = useMemo(() => paymentMethods(), []);
  const incomeCategories = useMemo(() => quickIncomeCategories(), []);

  const [payerName, setPayerName] = useState("");
  const [amount, setAmount] = useState("");
  const [issueDate, setIssueDate] = useState(todayYmd());
  const [note, setNote] = useState("お品代として");
  const [issuerName, setIssuerName] = useState(() => loadReceiptIssuerName());
  const storedIssuerName = useRef(issuerName);
  const [recordJournal, setRecordJournal] = useState(false);
  const [methodId, setMethodId] = useState(
    () => methods.find((a) => a.id === "cash")?.id ?? methods[0]?.id ?? "",
  );
  const [revenueId, setRevenueId] = useState(
    () => incomeCategories.find((a) => a.id === "sales")?.id ?? incomeCategories[0]?.id ?? "",
  );
  const [errors, setErrors] = useState<string[]>([]);
  const pointerDownOnOverlay = useRef(false);

  useEffect(() => subscribeBooks(() => {
    const previous = storedIssuerName.current;
    const next = loadReceiptIssuerName();
    storedIssuerName.current = next;
    setIssuerName(current => current === previous ? next : current);
  }), []);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  function handleSubmit() {
    const input: ReceiptIssueInput = {
      payerName: payerName.trim(),
      amount: Math.trunc(Number(amount)) || 0,
      issueDate,
      note: note.trim(),
      issuerName: issuerName.trim(),
    };

    const inputErrors = validateReceiptInput(input, locale);
    if (inputErrors.length > 0) {
      setErrors(inputErrors);
      return;
    }

    const issueNo = nextReceiptIssueNo();
    let receipt = buildIssuedReceipt(input, issueNo);

    if (recordJournal) {
      const entry = buildReceiptJournalEntry(receipt, methodId, revenueId);
      const entryErrors = validateEntry(entry);
      if (entryErrors.length > 0) {
        setErrors(locale === "ja" ? entryErrors : [t.quickEntryFailed]);
        return;
      }
      upsertEntry(entry);
      receipt = { ...receipt, journalEntryId: entry.id };
    }

    upsertIssuedReceipt(receipt);
    saveReceiptIssuerName(input.issuerName);
    onIssued(receipt);
  }

  return (
    <div
      class="rv-overlay"
      onPointerDown={(e) => {
        // テキスト選択のドラッグでオーバーレイ上に mouseup しても閉じないようにする
        pointerDownOnOverlay.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (pointerDownOnOverlay.current && e.target === e.currentTarget) onClose();
      }}
    >
      <div class="rv-panel" role="dialog" aria-modal="true" aria-label={t.receiptFormTitle} onClick={(e) => e.stopPropagation()}>
        <div class="rv-modal-header">
          <h2 class="rv-modal-title">{t.receiptFormTitle}</h2>
          <button type="button" class="rv-close" onClick={onClose} title={t.close} aria-label={t.close}>
            <X size={18} />
          </button>
        </div>

        <div class="rv-modal-body">
          {locale !== "ja" && <p class="rv-format-hint">{t.receiptFormatHint}</p>}
          <div class="rv-payer-row">
            <label class="rv-field">
              <span>{t.receiptPayer}</span>
              <input
                value={payerName}
                placeholder={t.receiptPayerExample}
                onInput={(e) => setPayerName(e.currentTarget.value)}
              />
            </label>
            <button type="button" class="rv-inline-btn" onClick={() => setPayerName("上様")}>
              {t.receiptUnnamedPayer}
            </button>
          </div>

          <div class="rv-field-row">
            <label class="rv-field">
              <span>{t.amount}</span>
              <input
                type="number"
                min={1}
                step={1}
                value={amount}
                placeholder="0"
                onInput={(e) => setAmount(e.currentTarget.value)}
              />
            </label>
            <label class="rv-field">
              <span>{t.receiptIssueDate}</span>
              <input type="date" value={issueDate} onInput={(e) => setIssueDate(e.currentTarget.value)} />
            </label>
          </div>

          <label class="rv-field">
            <span>{t.receiptNote}</span>
            <input value={note} onInput={(e) => setNote(e.currentTarget.value)} />
          </label>

          <label class="rv-field">
            <span>{t.receiptIssuer}</span>
            <input
              value={issuerName}
              placeholder={t.receiptIssuerExample}
              onInput={(e) => setIssuerName(e.currentTarget.value)}
            />
          </label>

          <label class="rv-checkbox-field">
            <input
              type="checkbox"
              checked={recordJournal}
              onChange={(e) => setRecordJournal(e.currentTarget.checked)}
            />
            <span>{t.receiptRecordJournal}</span>
          </label>

          {recordJournal ? (
            <div class="rv-journal-fields">
              <div class="rv-field-row">
                <label class="rv-field rv-field--grow">
                  <span>{t.receiptMethod}</span>
                  <select value={methodId} onChange={(e) => setMethodId(e.currentTarget.value)}>
                    {methods.map((a) => (
                      <option key={a.id} value={a.id}>
                        {accountDisplayName(a, locale)}
                      </option>
                    ))}
                  </select>
                </label>
                <label class="rv-field rv-field--grow">
                  <span>{t.receiptRevenueAccount}</span>
                  <select value={revenueId} onChange={(e) => setRevenueId(e.currentTarget.value)}>
                    {incomeCategories.map((a) => (
                      <option key={a.id} value={a.id}>
                        {accountDisplayName(a, locale)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </div>
          ) : null}

          {errors.length > 0 ? (
            <ul class="rv-errors">
              {errors.map((e, i) => (
                <li key={i}>{e}</li>
              ))}
            </ul>
          ) : null}
        </div>

        <div class="rv-modal-footer">
          <button type="button" class="rv-btn rv-btn-ghost" onClick={onClose}>
            {t.cancel}
          </button>
          <button type="button" class="rv-btn rv-btn-primary" onClick={handleSubmit}>
            {t.receiptIssue}
          </button>
        </div>
      </div>
    </div>
  );
}

function ReceiptPreviewModal(props: { receipt: IssuedReceipt; conflict?: JSX.Element; onClose: () => void }): JSX.Element {
  const { receipt, onClose } = props;
  const t = messages[useLocale()];
  const pointerDownOnOverlay = useRef(false);
  const sheetWrapRef = useRef<HTMLDivElement>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  async function handleSavePng() {
    if (saving) return;
    const sheet = sheetWrapRef.current?.querySelector<HTMLElement>(".receipt-print-sheet");
    if (!sheet) return;
    setSaving(true);
    try {
      const blob = await receiptSheetToPngBlob(sheet);
      downloadBlob(blob, receiptPngFileName(receipt));
    } catch (e) {
      alert(
        t.receiptSaveFailed + "\n" +
          (e instanceof Error ? e.message : String(e)),
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      class="rv-overlay"
      onPointerDown={(e) => {
        // テキスト選択のドラッグでオーバーレイ上に mouseup しても閉じないようにする
        pointerDownOnOverlay.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (pointerDownOnOverlay.current && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        class="rv-panel rv-panel--wide"
        role="dialog"
        aria-modal="true"
        aria-label={t.receiptPreview}
        onClick={(e) => e.stopPropagation()}
      >
        <div class="rv-modal-header">
          <h2 class="rv-modal-title">{t.receiptPreview}</h2>
          <button type="button" class="rv-close" onClick={onClose} title={t.close} aria-label={t.close}>
            <X size={18} />
          </button>
        </div>

        <div class="rv-modal-body rv-preview-body">
          {props.conflict}
          <div ref={sheetWrapRef}>
            <ReceiptPrintable receipt={receipt} />
          </div>
        </div>

        <div class="rv-modal-footer">
          <button type="button" class="rv-btn rv-btn-ghost" onClick={onClose}>
            {t.close}
          </button>
          <button type="button" class="rv-btn rv-btn-ghost" disabled={saving} onClick={handleSavePng}>
            <ImageDown size={15} /> {saving ? t.receiptSaving : t.receiptSavePng}
          </button>
          <button type="button" class="rv-btn rv-btn-primary" onClick={triggerPrint}>
            <Printer size={15} /> {t.receiptPrint}
          </button>
        </div>
      </div>
    </div>
  );
}
