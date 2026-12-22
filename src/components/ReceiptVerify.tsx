// QR コードの確認。署名の検証はこの端末の中だけで行う。
import { useEffect, useState } from "preact/hooks";
import type { JSX } from "preact";
import { useLocale } from "../lib/locale";
import { messages } from "../lib/messages";
import { receiptStates, type ReceiptStatus } from "../lib/receiptLog";
import { fill, RECEIPT_MESSAGES } from "../lib/receiptMessages";
import { formatReceiptNo, formatYen } from "../lib/receipts";
import { checkSeal, claimPayload, parseReceiptCode, receiptClaim, type ReceiptClaim } from "../lib/receiptSeal";
import { loadBooks, loadReceiptEvents } from "../lib/store";
import { statusLabel } from "./ReceiptDetail";
import { ReceiptModal } from "./ReceiptModal";

type Result = { kind: "unreadable" | "bad" } | {
  kind: "good"; claim: ReceiptClaim; did: string; signedAt: string; known?: { book: string; status: ReceiptStatus };
};

async function check(code: string): Promise<Result> {
  const parsed = parseReceiptCode(code);
  if (!parsed) return { kind: "unreadable" };
  const { claim, seal } = parsed;
  if (!await checkSeal(claimPayload(claim), seal)) return { kind: "bad" };
  for (const book of loadBooks()) {
    const state = receiptStates(loadReceiptEvents(book.id)).find(item => item.receipt.no === claim.no && receiptClaim(item.receipt).doc === claim.doc);
    if (state) return { kind: "good", claim, did: seal.did, signedAt: seal.at, known: { book: book.name, status: state.status } };
  }
  return { kind: "good", claim, did: seal.did, signedAt: seal.at };
}

export function ReceiptVerify({ code, onClose }: { code: string; onClose: () => void }): JSX.Element {
  const locale = useLocale();
  const t = messages[locale];
  const rt = RECEIPT_MESSAGES[locale];
  const [text, setText] = useState(code);
  const [result, setResult] = useState<Result | null>(null);
  useEffect(() => setText(code), [code]);
  useEffect(() => {
    let stale = false;
    setResult(null);
    if (text.trim()) void check(text).catch((): Result => ({ kind: "bad" })).then(next => { if (!stale) setResult(next); });
    return () => { stale = true; };
  }, [text]);

  return (
    <ReceiptModal title={rt.verifyTitle} onClose={onClose} footer={<button type="button" class="rv-btn rv-btn-ghost" onClick={onClose}>{t.close}</button>}>
      <p class="rv-help">{rt.verifyHelp}</p>
      <label class="rv-field">
        <span>{rt.verifyInput}</span>
        <input value={text} onInput={(e) => setText(e.currentTarget.value)} />
      </label>
      {result?.kind === "unreadable" && <p class="rv-notice" role="alert">{rt.verifyInvalidCode}</p>}
      {result?.kind === "bad" && <p class="rv-notice" role="alert">{rt.verifyBad}</p>}
      {result?.kind === "good" && <div role="status">
        <p><strong>{rt.verifyGood}</strong> {rt.verifyCompare}</p>
        <dl class="rv-facts">
          <dt>No</dt><dd>{formatReceiptNo(result.claim.no)}</dd>
          <dt>{result.claim.amount < 0 ? `${t.amount} (${rt.returnTag})` : t.amount}</dt><dd>{formatYen(result.claim.amount)}</dd>
          <dt>{rt.transactionDate}</dt><dd>{result.claim.date}</dd>
          <dt>{rt.signedAt}</dt><dd>{new Date(result.signedAt).toLocaleString(locale)}</dd>
          <dt>{rt.signerKey}</dt><dd class="rv-code">{result.did}</dd>
        </dl>
        <p>{result.known ? fill(rt.verifyKnown, { book: result.known.book, status: statusLabel(result.known.status, rt) }) : rt.verifyUnknown}</p>
      </div>}
    </ReceiptModal>
  );
}
