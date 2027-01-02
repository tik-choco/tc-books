// 1 枚の領収書: 交付原本の表示・保存・印刷、訂正・再交付・取消、履歴。
import { useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { Ban, ImageDown, Pencil, Printer, RotateCcw, Undo2 } from "lucide-preact";
import { todayYmd } from "../lib/journal";
import { useLocale } from "../lib/locale";
import { messages } from "../lib/messages";
import { downloadBlob, receiptFileName } from "../lib/receiptImage";
import { retentionUntil, returnable, stampDuty, type ReceiptEvent, type ReceiptOriginal, type ReceiptState, type ReceiptStatus } from "../lib/receiptLog";
import { fill, RECEIPT_MESSAGES, type ReceiptMessages } from "../lib/receiptMessages";
import { renderReceipt } from "../lib/receiptRender";
import { formatYen, issueReceipt, reissueInput, voidReceipt } from "../lib/receipts";
import { receiptClaim, receiptCode, receiptCodeUrl } from "../lib/receiptSeal";
import { getActiveBookId, subscribeBooks } from "../lib/store";
import { readPart } from "../lib/vault/parts";
import { receiptErrorText, RegistrationLink } from "./ReceiptIssueForm";
import { ReceiptModal } from "./ReceiptModal";
import { ReceiptPrintable } from "./ReceiptPrintable";

const STATUS_TEXT: Record<ReceiptStatus, keyof ReceiptMessages> = {
  active: "statusActive", void: "statusVoid", corrected: "statusCorrected", reissued: "statusReissued",
};

export function statusLabel(status: ReceiptStatus, t: ReceiptMessages): string {
  return t[STATUS_TEXT[status]];
}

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

/** 保存してあるファイル。undefined は読み込み中、null はこの端末に無い */
export function useOriginal(original: ReceiptOriginal | undefined): { bytes: Uint8Array<ArrayBuffer>; url: string } | null | undefined {
  const [file, setFile] = useState<{ bytes: Uint8Array<ArrayBuffer>; url: string } | null | undefined>(original ? undefined : null);
  useEffect(() => {
    if (!original) { setFile(null); return; }
    let closed = false, loading = false;
    let url = "";
    async function load() {
      if (loading || url) return;
      loading = true;
      const bytes = await readPart(original!.imagePart, original!.imageSize).catch(() => null);
      loading = false;
      if (closed) return;
      if (bytes) {
        const copy = new Uint8Array(bytes);
        url = URL.createObjectURL(new Blob([copy], { type: original!.imageMime }));
        setFile({ bytes: copy, url });
      } else setFile(null);
    }
    void load();
    // 別の端末から後で届くことがある
    const off = subscribeBooks(() => void load());
    return () => { closed = true; off(); if (url) URL.revokeObjectURL(url); };
  }, [original?.imagePart, original?.imageSize]);
  return file;
}

function eventLabel(event: ReceiptEvent, id: string, t: ReceiptMessages): { label: string; reason?: string } {
  if (event.type === "import") return { label: t.eventImport };
  if (event.type === "receive") return { label: t.eventReceive };
  if (event.type === "void") return { label: t.eventVoid, reason: event.reason };
  const { relation } = event.receipt;
  if (!relation || event.receipt.id === id) return { label: t.eventIssue };
  return { label: `${relation.type === "correct" ? t.eventCorrect : t.eventReissue} → No. ${event.receipt.no}`, reason: relation.reason };
}

interface Props {
  state: ReceiptState;
  replacementNo?: string;
  onClose: () => void;
  onOpen: (receiptId: string) => void;
  onCorrect: () => void;
  onReturn: () => void;
}

export function ReceiptDetail({ state, replacementNo, onClose, onOpen, onCorrect, onReturn }: Props): JSX.Element {
  const locale = useLocale();
  const t = messages[locale];
  const rt = RECEIPT_MESSAGES[locale];
  const { receipt, event, status } = state;
  const image = useOriginal(event.type === "issue" ? event.original : undefined);
  const left = returnable(receipt, state.returns ?? []).amount;
  const sheet = useRef<HTMLDivElement>(null);
  const [action, setAction] = useState<"reissue" | "void" | null>(null);
  const proof = event.type === "issue" ? event.proof : undefined;
  const url = proof ? receiptCodeUrl(receiptCode(receiptClaim(receipt), proof)) : null;
  const duty = stampDuty(receipt);

  function saveOriginal() {
    if (image && event.type === "issue") downloadBlob(new Blob([image.bytes], { type: event.original!.imageMime }), receiptFileName(receipt, event.original!.imageMime));
  }
  async function saveCopy() {
    const { bytes, mime } = await renderReceipt(receipt, url);
    downloadBlob(new Blob([new Uint8Array(bytes)], { type: mime }), receiptFileName(receipt, mime));
  }

  if (action) return <ActionDialog action={action} state={state} onClose={() => setAction(null)} onDone={id => { setAction(null); onOpen(id); }} />;

  return (
    <ReceiptModal
      title={`${receipt.returnOf ? rt.returnDoc : rt.details} No. ${receipt.no}`}
      wide
      onClose={onClose}
      footer={<>
        {status === "active" && <>
          <button type="button" class="rv-btn rv-btn-ghost" onClick={() => setAction("void")}><Ban size={15} /> {rt.void}</button>
          <button type="button" class="rv-btn rv-btn-ghost" onClick={() => setAction("reissue")}><RotateCcw size={15} /> {rt.reissue}</button>
          {!receipt.returnOf && !state.returns && <button type="button" class="rv-btn rv-btn-ghost" onClick={onCorrect}><Pencil size={15} /> {rt.correct}</button>}
          {!receipt.returnOf && left > 0 && <button type="button" class="rv-btn rv-btn-ghost" onClick={onReturn}><Undo2 size={15} /> {rt.returnAction}</button>}
        </>}
        <button type="button" class="rv-btn rv-btn-ghost" disabled={image === undefined} onClick={image ? saveOriginal : saveCopy}>
          <ImageDown size={15} /> {image ? rt.saveOriginal : t.receiptSavePng}
        </button>
        <button type="button" class="rv-btn rv-btn-primary" disabled={image === undefined} onClick={triggerPrint}><Printer size={15} /> {rt.print}</button>
      </>}
    >
      {status !== "active" && <div class="rv-notice" role="status">
        <strong>{fill(rt.closedBanner, { status: statusLabel(status, rt) })}</strong>
        {state.replacedBy && replacementNo && <button type="button" class="rv-inline-btn" onClick={() => onOpen(state.replacedBy!)}>{fill(rt.showReplacement, { no: replacementNo })}</button>}
      </div>}
      {state.conflict && <div class="rv-notice" role="alert">{rt.conflict}</div>}
      {state.numberConflict && <div class="rv-notice" role="alert">{rt.numberConflict}</div>}
      {state.returnConflict && <div class="rv-notice" role="alert">{rt.returnConflict}</div>}
      {receipt.returnOf && <button type="button" class="rv-inline-btn" onClick={() => onOpen(receipt.returnOf!.id)}>{fill(rt.returnOfNo, { no: receipt.returnOf.no })}</button>}
      {image === null && <p class="rv-help">{event.type === "import" ? rt.noOriginal : rt.originalMissing}</p>}
      <div class="rv-preview-body" ref={sheet}>
        {image
          ? <div class="receipt-print-sheet receipt-original"><img src={image.url} alt={`${rt.details} No. ${receipt.no}`} /></div>
          : image === null && <ReceiptPrintable receipt={receipt} url={url} />}
      </div>

      <dl class="rv-facts">
        {state.returns && <><dt>{rt.returnedList}</dt><dd>{state.returns.map(item =>
          <button type="button" key={item.id} class="rv-inline-btn" onClick={() => onOpen(item.id)}>{formatYen(item.amount)} (No. {item.no})</button>)}</dd></>}
        <dt>{rt.stamp}</dt><dd>{receipt.delivery ? formatYen(duty) : "—"}</dd>
        <dt>{rt.retention}</dt><dd>{retentionUntil(receipt)}<br /><span class="rv-help">{rt.retentionHelp}</span></dd>
      </dl>
      {receipt.registrationNo && <RegistrationLink value={receipt.registrationNo} t={rt} />}
      <section class="rv-details">
        <strong>{rt.history}</strong>
        <ol class="rv-history">
          {state.history.map(item => {
            const { label, reason } = eventLabel(item, receipt.id, rt);
            return <li key={item.id}>{new Date(item.at).toLocaleString(locale)} {label}{reason ? ` (${reason})` : ""} · {item.seal ? rt.signed : rt.notSigned}</li>;
          })}
        </ol>
      </section>
    </ReceiptModal>
  );
}

function ActionDialog({ action, state, onClose, onDone }: {
  action: "reissue" | "void"; state: ReceiptState; onClose: () => void; onDone: (receiptId: string) => void;
}): JSX.Element {
  const locale = useLocale();
  const t = messages[locale];
  const rt = RECEIPT_MESSAGES[locale];
  const [bookId] = useState(getActiveBookId);
  const [reason, setReason] = useState("");
  const [date, setDate] = useState(todayYmd());
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const { receipt } = state;

  async function run() {
    if (busy) return;
    if (!reason.trim()) { setError(rt.reasonRequired); return; }
    setBusy(true);
    setError("");
    try {
      if (action === "void") {
        await voidReceipt(bookId, { receiptId: receipt.id, reason, date });
        onDone(receipt.id);
      } else {
        const event = await issueReceipt(bookId, { input: reissueInput(receipt), replaces: { id: receipt.id, type: "reissue", reason } }, renderReceipt);
        onDone(event.receipt.id);
      }
    } catch (cause) {
      setError(receiptErrorText(cause, rt, rt.actionFailed));
      setBusy(false);
    }
  }

  return (
    <ReceiptModal
      title={action === "void" ? rt.voidTitle : rt.reissueTitle}
      onClose={onClose}
      footer={<>
        <button type="button" class="rv-btn rv-btn-ghost" onClick={onClose}>{t.cancel}</button>
        <button type="button" class="rv-btn rv-btn-primary" disabled={busy} onClick={run}>{busy ? rt.processing : action === "void" ? rt.void : rt.reissue}</button>
      </>}
    >
      <p>{fill(action === "void" ? rt.voidHelp : rt.reissueHelp, { no: receipt.no })}</p>
      <label class="rv-field">
        <span>{rt.reason}</span>
        <input value={reason} placeholder={action === "void" ? rt.voidReason : rt.reissueReason} onInput={(e) => setReason(e.currentTarget.value)} />
      </label>
      {action === "void" && state.entryId && <label class="rv-field">
        <span>{rt.voidDate}</span>
        <input type="date" value={date} onInput={(e) => setDate(e.currentTarget.value)} />
      </label>}
      {error && <p class="rv-errors" role="alert">{error}</p>}
    </ReceiptModal>
  );
}
