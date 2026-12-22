// 領収書の発行・訂正と、返還の書類のフォーム。よく使う項目だけを常に出し、取引日・インボイス・印紙は折りたたむ。
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { X } from "lucide-preact";
import { accountDisplayName, paymentMethods, quickIncomeCategories } from "../lib/accounts";
import { todayYmd } from "../lib/journal";
import { useLocale } from "../lib/locale";
import { messages } from "../lib/messages";
import {
  fitsReturns, includedTax, itemTaxLines, normalizeRegistrationNo, registrationUrl, returnable, ONE_PERCENT_PERIOD, RECEIPT_METHODS, receiptInputErrors, REDUCED_RATES, stampDuty, TAX_RATES,
  type ReceiptDelivery, type ReceiptInput, type ReceiptItem, type ReceiptInputError, type ReceiptMethod, type ReceiptState, type ReceiptTaxLine,
} from "../lib/receiptLog";
import { fill, RECEIPT_MESSAGES, type ReceiptMessages } from "../lib/receiptMessages";
import { renderReceipt } from "../lib/receiptRender";
import { formatYen, issueReceipt, ReceiptError, returnInput } from "../lib/receipts";
import { getActiveBook, loadEntries, loadReceiptIssuerName, saveReceiptIssuerName, subscribeBooks } from "../lib/store";
import { ReceiptModal } from "./ReceiptModal";

const ERROR_TEXT: Record<ReceiptInputError, keyof ReceiptMessages> = {
  payer: "payerRequired", amount: "amountInvalid", issueDate: "issueDateInvalid", transactionDate: "transactionDateInvalid", note: "noteRequired",
  issuer: "issuerRequired", registrationNo: "registrationInvalid", taxLine: "taxLineInvalid", taxTotal: "taxTotalInvalid", taxPeriod: "taxPeriodInvalid",
  items: "itemsInvalid", returnTooMuch: "returnTooMuch", taxMissing: "taxMissing", reducedLabel: "reducedLabelRequired", reason: "reasonRequired",
};
const METHOD_TEXT: Record<ReceiptMethod, keyof ReceiptMessages> = {
  cash: "methodCash", card: "methodCard", transfer: "methodTransfer", code: "methodCode", other: "methodOther",
};
const RATE_TEXT: Record<number, keyof ReceiptMessages> = { 10: "rate10", 8: "rate8", 1: "rate1", 0: "rate0" };

export function methodLabel(method: ReceiptMethod, t: ReceiptMessages): string {
  return t[METHOD_TEXT[method]] ?? method;
}

/** 形の正しい登録番号だけ、国税庁の公表サイトの該当ページへつなぐ */
export function RegistrationLink({ value, t }: { value: string; t: ReceiptMessages }): JSX.Element | null {
  const no = normalizeRegistrationNo(value);
  if (!no) return null;
  return <p class="rv-help"><a href={registrationUrl(no)} target="_blank" rel="noreferrer">{t.registrationLookup}</a> {t.registrationLookupHelp}</p>;
}

export function receiptErrorText(error: unknown, t: ReceiptMessages, fallback: string): string {
  if (error instanceof ReceiptError) {
    if (error.code === "closed") return t.closed;
    if (error.code === "returned") return t.returnedFirst;
    if (error.code === "tooMuch") return t.returnTooMuch;
  }
  return `${fallback}${error instanceof ReceiptError && error.code !== "journal" ? "" : `\n${error instanceof Error ? error.message : String(error)}`}`;
}

interface Props {
  /** 訂正する領収書 */
  correcting?: ReceiptState;
  /** 返還の書類を作る、元の領収書 */
  returning?: ReceiptState;
  /** 最後に発行した領収書。発行者側の項目の初期値に使う */
  last?: ReceiptState;
  onClose: () => void;
  onIssued: (receiptId: string) => void;
}

export function ReceiptIssueForm({ correcting, returning, last, onClose, onIssued }: Props): JSX.Element {
  const locale = useLocale();
  const t = messages[locale];
  const rt = RECEIPT_MESSAGES[locale];
  const [book] = useState(getActiveBook);
  const [refund] = useState(() => returning && returnInput(returning));
  const old = correcting?.receipt ?? refund;
  const base = correcting ?? returning;
  const defaults = old ?? last?.receipt;
  const oldEntry = useMemo(() => base?.entryId ? loadEntries(book.id).find(entry => entry.id === base.entryId) : undefined, []);

  const methods = useMemo(() => paymentMethods(), []);
  const incomeCategories = useMemo(() => quickIncomeCategories(), []);

  const [payerName, setPayerName] = useState(old?.payerName ?? "");
  const [amount, setAmount] = useState(old ? String(old.amount) : "");
  const [issueDate, setIssueDate] = useState(todayYmd());
  // 空のときは発行日と同じ
  const [transactionDate, setTransactionDate] = useState(old?.transactionDate ?? "");
  const [note, setNote] = useState(old?.note ?? "お品代として");
  const [issuerName, setIssuerName] = useState(() => old?.issuerName ?? loadReceiptIssuerName());
  const storedIssuerName = useRef(issuerName);
  const [method, setMethod] = useState<ReceiptMethod>(old?.method ?? "cash");
  const [delivery, setDelivery] = useState<ReceiptDelivery>(defaults?.delivery ?? "electronic");
  const [business, setBusiness] = useState(defaults?.business ?? book.kind === "business");
  const [registrationNo, setRegistrationNo] = useState(defaults?.registrationNo ?? "");
  const [tax, setTax] = useState<Record<number, { amount: string; label: string }>>(() =>
    Object.fromEntries(TAX_RATES.map(rate => {
      const line = old?.taxLines?.find(item => item.rate === rate);
      return [rate, { amount: line ? String(line.amount) : "", label: line?.label ?? "" }];
    })));
  const [items, setItems] = useState(() => (old?.items ?? []).map(item => ({ name: item.name, quantity: item.quantity ?? "", rate: item.rate, amount: String(item.amount) })));
  const [recordJournal, setRecordJournal] = useState(Boolean(oldEntry));
  const [methodId, setMethodId] = useState(
    () => oldEntry?.lines.find(line => line.debit > 0)?.accountId ?? methods.find((a) => a.id === "cash")?.id ?? methods[0]?.id ?? "",
  );
  const [revenueId, setRevenueId] = useState(
    () => oldEntry?.lines.find(line => line.credit > 0)?.accountId ?? incomeCategories.find((a) => a.id === "sales")?.id ?? incomeCategories[0]?.id ?? "",
  );
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => base ? undefined : subscribeBooks(() => {
    const previous = storedIssuerName.current;
    const next = loadReceiptIssuerName();
    storedIssuerName.current = next;
    setIssuerName(current => current === previous ? next : current);
  }), []);

  const yen = (text: string) => /^\d+$/.test(text.trim()) ? Number(text) : 0;
  const tradeDate = transactionDate || issueDate;
  const taxDate = refund?.returnOf?.transactionDate ?? tradeDate;
  const rates = TAX_RATES.filter(rate => rate !== 1 || tax[1].amount || items.some(item => item.rate === 1) || taxDate >= ONE_PERCENT_PERIOD.from && taxDate <= ONE_PERCENT_PERIOD.to);
  const lineItems: ReceiptItem[] = items.map(item => ({
    name: item.name.trim(), rate: item.rate, amount: /^-?\d+$/.test(item.amount.trim()) ? Number(item.amount) : 0,
    ...(item.quantity.trim() ? { quantity: item.quantity.trim() } : {}),
  }));
  const taxLines: ReceiptTaxLine[] = items.length ? itemTaxLines(lineItems) : rates.filter(rate => tax[rate].amount.trim()).map(rate => {
    const value = yen(tax[rate].amount), label = tax[rate].label.trim();
    return { rate, amount: value, tax: includedTax(value, rate), ...(label ? { label } : {}) };
  });
  const input: ReceiptInput = {
    payerName: payerName.trim(), amount: items.length ? lineItems.reduce((sum, item) => sum + item.amount, 0) : yen(amount), transactionDate: tradeDate, issueDate, note: note.trim(), issuerName: issuerName.trim(),
    method, delivery, business,
    ...(registrationNo.trim() ? { registrationNo: normalizeRegistrationNo(registrationNo) ?? registrationNo.trim() } : {}),
    ...(taxLines.length ? { taxLines } : {}),
    ...(items.length ? { items: lineItems } : {}),
    ...(refund?.returnOf ? { returnOf: refund.returnOf } : {}),
  };
  const duty = stampDuty(input);
  const setRate = (rate: number, change: Partial<{ amount: string; label: string }>) => setTax(current => ({ ...current, [rate]: { ...current[rate], ...change } }));

  const setItem = (index: number, change: Partial<typeof items[number]>) => setItems(current => current.map((item, i) => i === index ? { ...item, ...change } : item));
  function changeAmount(value: string) {
    // 税率が1つだけで全額だったときは、内訳も一緒に直す
    const filled = TAX_RATES.filter(rate => tax[rate].amount);
    if (filled.length === 1 && tax[filled[0]].amount === amount) setRate(filled[0], { amount: value });
    setAmount(value);
  }

  async function handleSubmit() {
    if (busy) return;
    const found = receiptInputErrors(input);
    if (correcting && !reason.trim()) found.push("reason");
    if (returning && !fitsReturns(returning.receipt, [...returning.returns ?? [], input])) found.push("returnTooMuch");
    if (found.length) {
      setErrors(found.map(error => rt[ERROR_TEXT[error]]));
      return;
    }
    setErrors([]);
    setBusy(true);
    try {
      const event = await issueReceipt(book.id, {
        input,
        ...(recordJournal ? { journal: { methodAccountId: methodId, revenueAccountId: revenueId } } : {}),
        ...(correcting ? { replaces: { id: correcting.receipt.id, type: "correct", reason } } : {}),
      }, renderReceipt);
      if (getActiveBook().id === book.id && loadReceiptIssuerName() !== input.issuerName) saveReceiptIssuerName(input.issuerName);
      onIssued(event.receipt.id);
    } catch (error) {
      setErrors([receiptErrorText(error, rt, rt.issueFailed)]);
      setBusy(false);
    }
  }

  return (
    <ReceiptModal
      title={returning ? rt.returnTitle : correcting ? rt.correctTitle : t.receiptFormTitle}
      onClose={onClose}
      footer={<>
        <button type="button" class="rv-btn rv-btn-ghost" onClick={onClose}>{t.cancel}</button>
        <button type="button" class="rv-btn rv-btn-primary" disabled={busy} onClick={handleSubmit}>{busy ? rt.issuing : t.receiptIssue}</button>
      </>}
    >
      {locale !== "ja" && <p class="rv-format-hint">{t.receiptFormatHint}</p>}
      {returning && <>
        <p class="rv-help">{fill(rt.returnHelp, { no: returning.receipt.no, amount: formatYen(returnable(returning.receipt, returning.returns ?? []).amount) })}</p>
        <p class="rv-help">{rt.returnInvoiceHelp}</p>
      </>}
      {correcting && <>
        <p class="rv-help">{fill(rt.correctHelp, { no: correcting.receipt.no })}</p>
        <label class="rv-field">
          <span>{rt.reason}</span>
          <input value={reason} onInput={(e) => setReason(e.currentTarget.value)} />
        </label>
      </>}
      <div class="rv-payer-row">
        <label class="rv-field">
          <span>{t.receiptPayer}</span>
          <input value={payerName} placeholder={t.receiptPayerExample} onInput={(e) => setPayerName(e.currentTarget.value)} />
        </label>
        <button type="button" class="rv-inline-btn" onClick={() => setPayerName("上様")}>{t.receiptUnnamedPayer}</button>
      </div>

      <div class="rv-field-row">
        <label class="rv-field">
          <span>{t.amount}</span>
          <input type="number" min={1} step={1} value={items.length ? input.amount : amount} disabled={items.length > 0} placeholder="0" onInput={(e) => changeAmount(e.currentTarget.value)} />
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
        <input value={issuerName} placeholder={t.receiptIssuerExample} onInput={(e) => setIssuerName(e.currentTarget.value)} />
      </label>

      <div class="rv-field-row">
        <label class="rv-field">
          <span>{returning ? rt.returnMethod : rt.method}</span>
          <select value={method} onChange={(e) => setMethod(e.currentTarget.value as ReceiptMethod)}>
            {RECEIPT_METHODS.map(item => <option key={item} value={item}>{methodLabel(item, rt)}</option>)}
          </select>
        </label>
        <label class="rv-field">
          <span>{rt.delivery}</span>
          <select value={delivery} onChange={(e) => setDelivery(e.currentTarget.value as ReceiptDelivery)}>
            <option value="electronic">{rt.electronic}</option>
            <option value="paper">{rt.paper}</option>
          </select>
        </label>
      </div>

      <details class="rv-details" open={items.length > 0}>
        <summary>{rt.items}</summary>
        <p class="rv-help">{rt.itemsHelp}</p>
        {items.map((item, index) => (
          <div class="rv-item-row" key={index}>
            <input value={item.name} placeholder={rt.itemLabel} aria-label={`${rt.itemLabel} ${index + 1}`} onInput={(e) => setItem(index, { name: e.currentTarget.value })} />
            <input value={item.quantity} placeholder={rt.quantity} aria-label={`${rt.quantity} ${index + 1}`} onInput={(e) => setItem(index, { quantity: e.currentTarget.value })} />
            <select value={item.rate} aria-label={`${rt.rate} ${index + 1}`} onChange={(e) => setItem(index, { rate: Number(e.currentTarget.value) })}>
              {rates.map(rate => <option key={rate} value={rate}>{rt[RATE_TEXT[rate]]}</option>)}
            </select>
            <input type="number" step={1} value={item.amount} placeholder={rt.itemAmount} aria-label={`${rt.itemAmount} ${index + 1}`} onInput={(e) => setItem(index, { amount: e.currentTarget.value })} />
            <button type="button" class="rv-icon-btn" title={rt.removeItem} aria-label={`${rt.removeItem} ${index + 1}`} onClick={() => setItems(current => current.filter((_, i) => i !== index))}><X size={14} /></button>
          </div>
        ))}
        <button type="button" class="rv-inline-btn" onClick={() => setItems(current => [...current, { name: "", quantity: "", rate: current.at(-1)?.rate ?? 10, amount: "" }])}>{rt.addItem}</button>
      </details>

      <details class="rv-details" open={Boolean(registrationNo || taxLines.length)}>
        <summary>{rt.invoice}</summary>
        <label class="rv-field">
          <span>{returning ? rt.returnDate : rt.transactionDate}</span>
          <input type="date" value={tradeDate} onInput={(e) => setTransactionDate(e.currentTarget.value)} />
        </label>
        <label class="rv-field">
          <span>{rt.registrationNo}</span>
          <input value={registrationNo} placeholder="T0000000000000" onInput={(e) => setRegistrationNo(e.currentTarget.value)} />
          <span class="rv-help">{rt.registrationHelp}</span>
        </label>
        <RegistrationLink value={registrationNo} t={rt} />
        <div>
          <p><strong>{rt.taxBreakdown}</strong></p>
          {items.length > 0 ? taxLines.map(line => (
            <div class="rv-tax-row" key={line.rate}>
              <span>{rt[RATE_TEXT[line.rate]]}</span><span>{formatYen(line.amount)}</span><span />
              <span>{line.rate ? fill(rt.taxIncluded, { tax: formatYen(line.tax) }) : ""}</span>
            </div>
          )) : rates.map(rate => (
            <div class="rv-tax-row" key={rate}>
              <span>{rt[RATE_TEXT[rate]]}</span>
              <input type="number" min={1} step={1} value={tax[rate].amount} aria-label={`${rt.taxBreakdown} ${rt[RATE_TEXT[rate]]}`}
                onInput={(e) => setRate(rate, { amount: e.currentTarget.value })} />
              {REDUCED_RATES.includes(rate)
                ? <input value={tax[rate].label} placeholder={rt.itemLabel} aria-label={`${rt.itemLabel} ${rt[RATE_TEXT[rate]]}`} onInput={(e) => setRate(rate, { label: e.currentTarget.value })} />
                : <span />}
              <span>{rate && tax[rate].amount ? fill(rt.taxIncluded, { tax: formatYen(includedTax(yen(tax[rate].amount), rate)) }) : ""}</span>
            </div>
          ))}
          {!items.length && <button type="button" class="rv-inline-btn" onClick={() => setTax(Object.fromEntries(TAX_RATES.map(rate => [rate, { amount: rate === 10 ? amount : "", label: "" }])))}>{rt.allAt10}</button>}
        </div>
        {!returning && <><label class="rv-checkbox-field">
          <input type="checkbox" checked={business} onChange={(e) => setBusiness(e.currentTarget.checked)} />
          <span>{rt.business}</span>
        </label>
        <p class="rv-help">{rt.businessHelp}</p>
        <p class="rv-help">{duty ? fill(rt.stampNeeded, { duty: duty.toLocaleString("ja-JP") }) : rt.stampNone}<br />{rt.stampHelp}</p></>}
      </details>

      <label class="rv-checkbox-field">
        <input type="checkbox" checked={recordJournal} onChange={(e) => setRecordJournal(e.currentTarget.checked)} />
        <span>{returning ? rt.returnJournal : t.receiptRecordJournal}</span>
      </label>

      {recordJournal && (
        <div class="rv-journal-fields">
          <div class="rv-field-row">
            <label class="rv-field rv-field--grow">
              <span>{t.receiptMethod}</span>
              <select value={methodId} onChange={(e) => setMethodId(e.currentTarget.value)}>
                {methods.map((a) => <option key={a.id} value={a.id}>{accountDisplayName(a, locale)}</option>)}
              </select>
            </label>
            <label class="rv-field rv-field--grow">
              <span>{t.receiptRevenueAccount}</span>
              <select value={revenueId} onChange={(e) => setRevenueId(e.currentTarget.value)}>
                {incomeCategories.map((a) => <option key={a.id} value={a.id}>{accountDisplayName(a, locale)}</option>)}
              </select>
            </label>
          </div>
        </div>
      )}

      {errors.length > 0 && <ul class="rv-errors" role="alert">{errors.map((e, i) => <li key={i}>{e}</li>)}</ul>}
    </ReceiptModal>
  );
}
