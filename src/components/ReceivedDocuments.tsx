// 受け取った書類 (領収書・請求書など) の登録・一覧・詳細。届いたままのファイルを保存する。
import { useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { Ban, Download, ExternalLink, Eye, Pencil } from "lucide-preact";
import { todayYmd } from "../lib/journal";
import { entryDebitTotal } from "../lib/journalCore";
import { useLocale } from "../lib/locale";
import { messages } from "../lib/messages";
import { downloadBlob } from "../lib/receiptImage";
import {
  normalizeRegistrationNo, RECEIVED_KINDS, retentionUntil, type ReceivedKind, type ReceivedSource, type ReceivedState,
} from "../lib/receiptLog";
import { fill, RECEIPT_MESSAGES, type ReceiptMessages } from "../lib/receiptMessages";
import {
  correctReceived, formatYen, receivedInputErrors, receiveDocument, voidReceived, type ReceivedInput, type ReceivedInputError,
} from "../lib/receipts";
import { getActiveBookId } from "../lib/store";
import { MAX_PART_BYTES, partId } from "../lib/vault/parts";
import type { JournalEntry } from "../types";
import { statusLabel, useOriginal } from "./ReceiptDetail";
import { receiptErrorText, RegistrationLink } from "./ReceiptIssueForm";
import { ReceiptModal } from "./ReceiptModal";

const KIND_TEXT: Record<ReceivedKind, keyof ReceiptMessages> = {
  receipt: "kindReceipt", invoice: "kindInvoice", estimate: "kindEstimate", contract: "kindContract", other: "kindOther",
};
const ERROR_TEXT: Record<ReceivedInputError, keyof ReceiptMessages> = {
  file: "fileRequired", partner: "partnerRequired", receivedAmount: "receivedAmountInvalid", transactionDate: "transactionDateInvalid", registrationNo: "registrationInvalid",
};

const entryText = (entry: JournalEntry) => `${entry.date} ${entry.description} ${formatYen(entryDebitTotal(entry))}`;

export function ReceivedTable({ states, onOpen }: { states: ReceivedState[]; onOpen: (id: string) => void }): JSX.Element {
  const locale = useLocale();
  const t = messages[locale];
  const rt = RECEIPT_MESSAGES[locale];
  return (
    <div class="rv-table-wrap">
      <table class="rv-table">
        <thead><tr>
          <th>{rt.transactionDate}</th><th>{rt.partner}</th><th>{t.amount}</th><th>{rt.receivedKind}</th><th>{rt.memo}</th>
          <th>{rt.linkedEntry}</th><th>{rt.status}</th><th>{t.actions}</th>
        </tr></thead>
        <tbody>
          {states.map(({ document, status, conflict }) => (
            <tr key={document.id} class={status === "active" ? undefined : "rv-row-closed"}>
              <td class="rv-date">{document.transactionDate}</td>
              <td>{document.partner}</td>
              <td class="num">{formatYen(document.amount)}</td>
              <td>{rt[KIND_TEXT[document.kind]] ?? document.kind}</td>
              <td class="rv-note-cell">{document.note}</td>
              <td><span class={`rv-badge${document.entryId ? "" : " rv-badge--none"}`}>{document.entryId ? t.receiptJournalRecorded : "—"}</span></td>
              <td>{statusLabel(status, rt)}{conflict && " ⚠"}</td>
              <td><button type="button" class="rv-icon-btn" onClick={() => onOpen(document.id)} title={rt.open} aria-label={`${rt.open} ${document.partner} ${document.transactionDate}`}><Eye size={15} /></button></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ReceivedForm({ states, entries, correcting, onClose, onSaved }: {
  states: ReceivedState[]; entries: JournalEntry[]; correcting?: ReceivedState; onClose: () => void; onSaved: (id: string) => void;
}): JSX.Element {
  const locale = useLocale();
  const t = messages[locale];
  const rt = RECEIPT_MESSAGES[locale];
  const [bookId] = useState(getActiveBookId);
  const old = correcting?.document;
  const [file, setFile] = useState<File | null>(null);
  const [duplicate, setDuplicate] = useState<ReceivedState | null>(null);
  const [kind, setKind] = useState<ReceivedKind>(old?.kind ?? "receipt");
  const [source, setSource] = useState<ReceivedSource>(old?.source ?? "electronic");
  const [date, setDate] = useState(old?.transactionDate ?? todayYmd());
  const [amount, setAmount] = useState(old ? String(old.amount) : "");
  const [partner, setPartner] = useState(old?.partner ?? "");
  const [registrationNo, setRegistrationNo] = useState(old?.registrationNo ?? "");
  const [note, setNote] = useState(old?.note ?? "");
  const [entryId, setEntryId] = useState(old?.entryId ?? "");
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const value = /^\d+$/.test(amount.trim()) ? Number(amount) : -1;
  // 金額が同じ仕訳を先に、残りは新しい順に並べる
  const choices = useMemo(() => {
    const sorted = [...entries].sort((a, b) => b.date.localeCompare(a.date));
    const same = sorted.filter(entry => entryDebitTotal(entry) === value);
    return [...new Set([...entries.filter(entry => entry.id === entryId), ...same, ...sorted])].slice(0, 200);
  }, [entries, value]);

  async function pick(next: File | null) {
    setFile(next);
    setDuplicate(null);
    if (!next) return;
    if (next.size > MAX_PART_BYTES) { setErrors([rt.fileTooLarge]); return; }
    setErrors([]);
    const id = await partId(new Uint8Array(await next.arrayBuffer()));
    setDuplicate(states.find(state => state.status === "active" && state.original.imagePart === id) ?? null);
  }

  async function save() {
    if (busy) return;
    const input: ReceivedInput = {
      kind, source, partner: partner.trim(), amount: value, transactionDate: date, note: note.trim(),
      ...(registrationNo.trim() ? { registrationNo: normalizeRegistrationNo(registrationNo) ?? registrationNo.trim() } : {}),
      ...(entryId ? { entryId } : {}),
    };
    const found = [
      ...(!correcting && !file ? [rt.fileRequired] : []), ...(file && file.size > MAX_PART_BYTES ? [rt.fileTooLarge] : []),
      ...receivedInputErrors(input).map(error => rt[ERROR_TEXT[error]]), ...(correcting && !reason.trim() ? [rt.reasonRequired] : []),
    ];
    setErrors(found);
    if (found.length) return;
    setBusy(true);
    try {
      const event = correcting ? await correctReceived(bookId, correcting.document.id, input, reason)
        : await receiveDocument(bookId, input, { name: file!.name, mime: file!.type, bytes: new Uint8Array(await file!.arrayBuffer()) });
      onSaved(event.document.id);
    } catch (error) {
      setErrors([receiptErrorText(error, rt, rt.actionFailed)]);
      setBusy(false);
    }
  }

  return (
    <ReceiptModal
      title={correcting ? rt.receivedCorrectTitle : rt.receivedNew}
      onClose={onClose}
      footer={<>
        <button type="button" class="rv-btn rv-btn-ghost" onClick={onClose}>{t.cancel}</button>
        <button type="button" class="rv-btn rv-btn-primary" disabled={busy} onClick={save}>{busy ? rt.processing : correcting ? rt.saveChanges : rt.register}</button>
      </>}
    >
      {correcting ? <>
        <p class="rv-help">{rt.receivedCorrectHelp}</p>
        <label class="rv-field"><span>{rt.reason}</span><input value={reason} onInput={(e) => setReason(e.currentTarget.value)} /></label>
      </> : <label class="rv-field"><span>{rt.receivedFile}</span><input type="file" onChange={(e) => void pick(e.currentTarget.files?.[0] ?? null)} /></label>}
      {duplicate && <p class="rv-notice" role="alert">{fill(rt.duplicateFile, { partner: duplicate.document.partner, date: duplicate.document.transactionDate })}</p>}
      <div class="rv-field-row">
        <label class="rv-field rv-field--grow"><span>{rt.source}</span>
          <select value={source} onChange={(e) => setSource(e.currentTarget.value as ReceivedSource)}>
            <option value="electronic">{rt.sourceElectronic}</option><option value="paper">{rt.sourcePaper}</option>
          </select>
        </label>
        <label class="rv-field rv-field--grow"><span>{rt.receivedKind}</span>
          <select value={kind} onChange={(e) => setKind(e.currentTarget.value as ReceivedKind)}>
            {RECEIVED_KINDS.map(item => <option key={item} value={item}>{rt[KIND_TEXT[item]]}</option>)}
          </select>
        </label>
      </div>
      <p class="rv-help">{source === "paper" ? rt.paperHelp : rt.electronicHelp}</p>
      <label class="rv-field"><span>{rt.partner}</span><input value={partner} onInput={(e) => setPartner(e.currentTarget.value)} /></label>
      <div class="rv-field-row">
        <label class="rv-field rv-field--grow"><span>{t.amount}</span><input type="number" min={0} step={1} value={amount} onInput={(e) => setAmount(e.currentTarget.value)} /></label>
        <label class="rv-field rv-field--grow"><span>{rt.transactionDate}</span><input type="date" value={date} onInput={(e) => setDate(e.currentTarget.value)} /></label>
      </div>
      <label class="rv-field"><span>{rt.linkedEntry}</span>
        <select value={entryId} onChange={(e) => setEntryId(e.currentTarget.value)}>
          <option value="">{rt.noEntry}</option>
          {choices.map(entry => <option key={entry.id} value={entry.id}>{entryText(entry)}</option>)}
        </select>
      </label>
      <label class="rv-field"><span>{rt.registrationNo}</span><input value={registrationNo} placeholder="T0000000000000" onInput={(e) => setRegistrationNo(e.currentTarget.value)} /></label>
      <RegistrationLink value={registrationNo} t={rt} />
      <label class="rv-field"><span>{rt.memo}</span><input value={note} onInput={(e) => setNote(e.currentTarget.value)} /></label>
      {errors.length > 0 && <ul class="rv-errors" role="alert">{errors.map((error, i) => <li key={i}>{error}</li>)}</ul>}
    </ReceiptModal>
  );
}

export function ReceivedDetail({ state, entry, onClose, onOpen, onCorrect }: {
  state: ReceivedState; entry?: JournalEntry; onClose: () => void; onOpen: (id: string) => void; onCorrect: () => void;
}): JSX.Element {
  const locale = useLocale();
  const t = messages[locale];
  const rt = RECEIPT_MESSAGES[locale];
  const [bookId] = useState(getActiveBookId);
  const { document, original, status } = state;
  const file = useOriginal(original);
  const [voiding, setVoiding] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // HTML などをこのアプリと同じ権限で開かないよう、画像と PDF だけを表示する。
  const isImage = /^image\/(png|jpeg|gif|webp|avif|bmp|svg\+xml)$/.test(original.imageMime);
  const isPdf = original.imageMime === "application/pdf";

  async function runVoid() {
    if (busy) return;
    if (!reason.trim()) { setError(rt.reasonRequired); return; }
    setBusy(true);
    try {
      await voidReceived(bookId, document.id, reason);
      setVoiding(false);
      setError("");
    } catch (cause) { setError(receiptErrorText(cause, rt, rt.actionFailed)); }
    setBusy(false);
  }

  if (voiding) return (
    <ReceiptModal title={rt.receivedVoidTitle} onClose={() => setVoiding(false)} footer={<>
      <button type="button" class="rv-btn rv-btn-ghost" onClick={() => setVoiding(false)}>{t.cancel}</button>
      <button type="button" class="rv-btn rv-btn-primary" disabled={busy} onClick={runVoid}>{busy ? rt.processing : rt.void}</button>
    </>}>
      <p>{rt.receivedVoidHelp}</p>
      <label class="rv-field"><span>{rt.reason}</span><input value={reason} placeholder={rt.receivedVoidReason} onInput={(e) => setReason(e.currentTarget.value)} /></label>
      {error && <p class="rv-errors" role="alert">{error}</p>}
    </ReceiptModal>
  );

  return (
    <ReceiptModal title={rt.receivedTitle} wide onClose={onClose} footer={<>
      {status === "active" && <>
        <button type="button" class="rv-btn rv-btn-ghost" onClick={() => setVoiding(true)}><Ban size={15} /> {rt.void}</button>
        <button type="button" class="rv-btn rv-btn-ghost" onClick={onCorrect}><Pencil size={15} /> {rt.correct}</button>
      </>}
      {file && (isPdf || isImage && !original.imageMime.includes("svg")) && <a class="rv-btn rv-btn-ghost" href={file.url} target="_blank" rel="noreferrer"><ExternalLink size={15} /> {rt.openFile}</a>}
      <button type="button" class="rv-btn rv-btn-primary" disabled={!file} onClick={() => file && downloadBlob(new Blob([file.bytes], { type: original.imageMime }), original.name)}><Download size={15} /> {rt.downloadFile}</button>
    </>}>
      {status !== "active" && <div class="rv-notice" role="status">
        <strong>{statusLabel(status, rt)}</strong>
        {state.replacedBy && <button type="button" class="rv-inline-btn" onClick={() => onOpen(state.replacedBy!)}>{rt.replacement}</button>}
      </div>}
      {state.conflict && <div class="rv-notice" role="alert">{rt.receivedConflict}</div>}
      {file === null && <p class="rv-notice" role="status">{rt.fileMissing}</p>}
      {file && isImage && <div class="rv-preview-body"><img class="rv-received-image" src={file.url} alt={original.name} /></div>}
      {document.source === "paper" && <p class="rv-help">{rt.paperHelp}</p>}
      <dl class="rv-facts">
        <dt>{rt.receivedFile.replace(/ ?[(（].*/, "")}</dt><dd>{original.name} ({Math.ceil(original.imageSize / 1024).toLocaleString(locale)} KB)</dd>
        <dt>{rt.receivedKind}</dt><dd>{rt[KIND_TEXT[document.kind]] ?? document.kind}</dd>
        <dt>{rt.partner}</dt><dd>{document.partner}</dd>
        <dt>{t.amount}</dt><dd>{formatYen(document.amount)}</dd>
        <dt>{rt.transactionDate}</dt><dd>{document.transactionDate}</dd>
        {document.registrationNo && <><dt>{rt.registrationNo}</dt><dd>{document.registrationNo}</dd></>}
        {document.note && <><dt>{rt.memo}</dt><dd>{document.note}</dd></>}
        <dt>{rt.linkedEntry}</dt><dd>{entry ? entryText(entry) : "—"}</dd>
        <dt>{rt.retention}</dt><dd>{retentionUntil({ issueDate: document.transactionDate })}<br /><span class="rv-help">{rt.retentionHelp}</span></dd>
      </dl>
      {document.registrationNo && <RegistrationLink value={document.registrationNo} t={rt} />}
      <section class="rv-details">
        <strong>{rt.history}</strong>
        <ol class="rv-history">
          {state.history.map(item => {
            const why = item.type === "void" ? item.reason : item.document.relation?.reason;
            const label = item.type === "void" ? rt.eventVoid : item.document.id === document.id ? rt.eventReceive : rt.eventCorrect;
            return <li key={item.id}>{new Date(item.at).toLocaleString(locale)} {label}{why ? ` (${why})` : ""} · {item.seal ? rt.signed : rt.notSigned}</li>;
          })}
        </ol>
      </section>
    </ReceiptModal>
  );
}
