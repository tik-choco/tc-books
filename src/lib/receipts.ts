// 領収書発行 (receipt issuance) の操作。自分が受け取った金銭に対して渡す領収書を
// 発行・訂正・再交付・取消する。受け取った領収書の OCR 取り込み (ReceiptImport) とは別物。
//
// どの操作も、原本の画像を保存してから、履歴 (receiptLog.ts) と仕訳を一度に書き込む。
// 途中で失敗したときは何も発行されない。

import type { JournalEntry } from "../types";
import { calendarDate, nowIso, todayYmd } from "./journalCore";
import { buildQuickEntry, validateEntry } from "./journal";
import {
  finishEvent, eventPayload, fitsReturns, includedTax, nextEventBase, nextReceiptNo, normalizeRegistrationNo, receiptStates, receivedStates, returnable,
  reversalEntry, reversalId, sameTransaction,
  type ReceiptDocument, type ReceiptEvent, type ReceiptEventBody, type ReceiptInput, type ReceiptRelation, type ReceiptState, type ReceivedDocument, type ReceivedState,
} from "./receiptLog";
import { claimPayload, receiptClaim, receiptCode, receiptCodeUrl } from "./receiptSeal";
import { makeSeal, receiptSigner, type DidSigner } from "./receiptSigning";
import { appendReceiptEvent, loadEntries, loadReceiptEvents, ownReceiptLog } from "./store";
import { partId, writePart } from "./vault/parts";

/** "No. K7M2Q-0001" */
export function formatReceiptNo(no: string): string {
  return `No. ${no}`;
}

/** "¥12,345" */
export function formatYen(amount: number): string {
  return `${amount < 0 ? "-" : ""}¥${Math.abs(amount).toLocaleString("ja-JP")}`;
}

/** 末尾が"様"ならそのまま (例 "上様")、"御中" もそのまま、それ以外は `${payerName} 様` */
export function formatPayerName(payerName: string): string {
  return /(様|御中)$/.test(payerName) ? payerName : `${payerName} 様`;
}

export interface JournalChoice {
  methodAccountId: string;
  revenueAccountId: string;
}

export interface IssueRequest {
  input: ReceiptInput;
  /** 仕訳にも記録するときの科目 */
  journal?: JournalChoice;
  /** 訂正または再交付の元 */
  replaces?: Pick<ReceiptRelation, "id" | "type" | "reason">;
}

/** 渡す領収書を画像にする。`url` は QR コードの中身で、署名できないときは null */
export type RenderReceipt = (receipt: ReceiptDocument, url: string | null) => Promise<{ bytes: Uint8Array; mime: string }>;

/** closed: 別の端末やタブが先に訂正・取消した / returned: 返還済みなので先に返還を取り消す / tooMuch: 返還額が残りを超える / journal: 仕訳が不正 / busy: 他の書き込みと競合し続けた */
export class ReceiptError extends Error {
  readonly code: "closed" | "returned" | "tooMuch" | "journal" | "busy";
  constructor(code: ReceiptError["code"], message: string = code) {
    super(message);
    this.code = code;
  }
}

/** 仕訳: 借方=受取手段 / 貸方=収益科目、日付は取引日。返還は貸借が逆になる */
export function buildReceiptJournalEntry(receipt: ReceiptDocument, { methodAccountId, revenueAccountId }: JournalChoice): JournalEntry {
  const entry = buildQuickEntry({
    kind: "income",
    date: receipt.transactionDate,
    amount: receipt.amount,
    categoryAccountId: revenueAccountId,
    methodAccountId,
    description: `${receipt.returnOf ? "返還" : "領収書発行"} ${formatReceiptNo(receipt.no)} ${formatPayerName(receipt.payerName)}`,
    source: "receipt",
  });
  return receipt.returnOf ? { ...entry, lines: entry.lines.map(line => ({ ...line, debit: line.credit, credit: line.debit })) } : entry;
}

function openReceipt(events: ReceiptEvent[], id: string): ReceiptState {
  const state = receiptStates(events).find(item => item.receipt.id === id);
  if (!state || state.status !== "active") throw new ReceiptError("closed");
  return state;
}

/** 返還した領収書を取消・訂正すると二重に打ち消すことになるので、返還の取消を先に求める。 */
function requireNoReturns(state: ReceiptState): void {
  if (state.returns) throw new ReceiptError("returned");
}

function checkReturn(events: ReceiptEvent[], receipt: ReceiptDocument): void {
  const original = openReceipt(events, receipt.returnOf!.id);
  if (original.receipt.returnOf) throw new ReceiptError("closed");
  if (!fitsReturns(original.receipt, [...original.returns ?? [], receipt])) throw new ReceiptError("tooMuch");
}

function reversalOf(state: ReceiptState, events: ReceiptEvent[], journal: Map<string, JournalEntry>, date?: string): JournalEntry | undefined {
  // 別々の端末での訂正が競合すると、有効な 2 枚が同じ仕訳を使うことがある。残る方の仕訳は打ち消さない。
  if (receiptStates(events).some(other => other.status === "active" && other.entryId === state.entryId && other.receipt.id !== state.receipt.id)) return undefined;
  const entry = state.entryId ? journal.get(state.entryId) ?? snapshotOf(state) : undefined;
  if (!entry) return undefined;
  // 別の端末がもう打ち消していれば、その仕訳を引き継ぐ。
  return journal.get(reversalId(entry.id)) ?? reversalEntry(entry, state.receipt.no, date ?? entry.date, nowIso());
}

function snapshotOf(state: ReceiptState): JournalEntry | undefined {
  return state.event.type === "issue" ? state.event.entry : undefined;
}

/**
 * 訂正や再交付のとき、元の仕訳をどうするか。日付・金額・科目が同じなら引き継ぎ、違えば
 * 打ち消して新しい仕訳を立てる。打消しは元と同じ日付にし、月ごとの集計が正しくなるようにする。
 */
function planEntries(receipt: ReceiptDocument, choice: JournalChoice | undefined, previous: ReceiptState | undefined, events: ReceiptEvent[], journal: Map<string, JournalEntry>) {
  const old = previous?.entryId ? journal.get(previous.entryId) ?? snapshotOf(previous) : undefined;
  const entry = choice && buildReceiptJournalEntry(receipt, choice);
  if (entry) {
    const errors = validateEntry(entry);
    if (errors.length) throw new ReceiptError("journal", errors.join("\n"));
  }
  if (old && entry && sameTransaction(old, entry) && JSON.stringify(old.lines) === JSON.stringify(entry.lines) && !journal.has(reversalId(old.id))) return { entry: old };
  return { entry, reversal: previous && reversalOf(previous, events, journal) };
}

/** 1 つのブラウザの中では、履歴への書き込みを 1 つずつ行う。 */
function exclusive<T>(bookId: string, work: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  return locks ? locks.request(`tc-books:receipt-log:${bookId}`, work) as Promise<T> : work();
}

/** 準備している間に履歴が進んでいたら、番号からやり直す。 */
function append<T extends ReceiptEvent>(bookId: string, prepare: (events: ReceiptEvent[], log: string, signer: DidSigner | null) => Promise<{ event: T; entries: JournalEntry[] }>): Promise<T> {
  return exclusive(bookId, async () => {
    const signer = await receiptSigner();
    for (let attempt = 0; attempt < 5; attempt++) {
      const events = loadReceiptEvents(bookId);
      const { event, entries } = await prepare(events, ownReceiptLog(bookId, events, signer?.did ?? null), signer);
      if (appendReceiptEvent(bookId, event, entries)) return event;
    }
    throw new ReceiptError("busy");
  });
}

async function sign<T extends ReceiptEventBody>(body: T, signer: DidSigner | null) {
  return finishEvent(signer ? { ...body, seal: await makeSeal(eventPayload(body), signer) } : body);
}

const present = <T>(items: (T | undefined)[]) => items.filter((item): item is T => item !== undefined);

export function issueReceipt(bookId: string, { input, journal: choice, replaces }: IssueRequest, render: RenderReceipt) {
  const id = crypto.randomUUID();
  return append(bookId, async (events, log, signer) => {
    const previous = replaces && openReceipt(events, replaces.id);
    const receipt: ReceiptDocument = {
      ...input, id, no: nextReceiptNo(events, log),
      ...(previous ? { relation: { type: replaces.type, id: previous.receipt.id, no: previous.receipt.no, reason: replaces.reason.trim() } } : {}),
    };
    if (previous && replaces.type === "correct") {
      if (previous.receipt.returnOf || receipt.returnOf) throw new ReceiptError("closed");
      requireNoReturns(previous);
    }
    if (receipt.returnOf && !previous) checkReturn(events, receipt);
    const journal = new Map(loadEntries(bookId).map(entry => [entry.id, entry]));
    // 再交付は紙やファイルを渡し直すだけなので、仕訳は元のものを引き継ぐ。
    const carried = previous && replaces.type === "reissue" ? { entry: previous.entryId ? journal.get(previous.entryId) ?? snapshotOf(previous) : undefined, reversal: undefined } : null;
    const { entry, reversal } = carried ?? planEntries(receipt, choice, previous, events, journal);

    const claim = receiptClaim(receipt);
    const proof = signer ? await makeSeal(claimPayload(claim), signer) : undefined;
    const { bytes, mime } = await render(receipt, proof ? receiptCodeUrl(receiptCode(claim, proof)) : null);
    const imagePart = await partId(bytes);
    await writePart(imagePart, bytes);

    const event = await sign({
      ...nextEventBase(events, log, nowIso()), type: "issue", receipt, original: { imagePart, imageMime: mime, imageSize: bytes.byteLength },
      ...(proof ? { proof } : {}), ...(entry ? { entry } : {}), ...(reversal ? { reversal } : {}),
    } as const, signer);
    return { event, entries: present([entry, reversal]) };
  });
}

export interface VoidRequest {
  receiptId: string;
  reason: string;
  /** 仕訳を打ち消す日付。省略時は今日 */
  date?: string;
}

/** 領収書を取り消す。記録は残し、仕訳は反対仕訳で打ち消す。 */
export function voidReceipt(bookId: string, { receiptId, reason, date = todayYmd() }: VoidRequest) {
  calendarDate(date);
  return append(bookId, async (events, log, signer) => {
    const state = openReceipt(events, receiptId);
    requireNoReturns(state);
    const reversal = reversalOf(state, events, new Map(loadEntries(bookId).map(entry => [entry.id, entry])), date);
    const event = await sign({ ...nextEventBase(events, log, nowIso()), type: "void", receiptId, reason: reason.trim(), ...(reversal ? { reversal } : {}) } as const, signer);
    return { event, entries: present([reversal]) };
  });
}

/** 再交付する領収書の内容。発行日だけが変わる。 */
export function reissueInput(receipt: ReceiptDocument): ReceiptInput {
  const { id: _id, no: _no, relation: _relation, ...input } = receipt;
  return { ...input, issueDate: todayYmd() };
}

/** 返還 (返品・値引き) の書類の初期値。まだ返還していない分を全額返す内容にする。 */
export function returnInput(state: ReceiptState): ReceiptInput {
  const { receipt } = state;
  const { id: _id, no: _no, relation: _relation, items: _items, ...input } = receipt;
  const left = returnable(receipt, state.returns ?? []);
  const taxLines = left.taxLines.filter(line => line.amount > 0).map(line => ({ ...line, tax: includedTax(line.amount, line.rate) }));
  return {
    ...input, amount: left.amount, issueDate: todayYmd(), transactionDate: todayYmd(),
    returnOf: { id: receipt.id, no: receipt.no, transactionDate: receipt.transactionDate },
    ...(taxLines.length ? { taxLines } : {}),
  };
}

// --- 受け取った証憑 ---------------------------------------------------------

export type ReceivedInput = Omit<ReceivedDocument, "id" | "relation">;
export type ReceivedInputError = "file" | "partner" | "receivedAmount" | "transactionDate" | "registrationNo";

export function receivedInputErrors(input: ReceivedInput): ReceivedInputError[] {
  const errors: ReceivedInputError[] = [];
  if (!input.partner.trim()) errors.push("partner");
  if (!Number.isSafeInteger(input.amount) || input.amount < 0) errors.push("receivedAmount");
  try { calendarDate(input.transactionDate); } catch { errors.push("transactionDate"); }
  if (input.registrationNo !== undefined && normalizeRegistrationNo(input.registrationNo) !== input.registrationNo) errors.push("registrationNo");
  return errors;
}

function openReceived(events: ReceiptEvent[], id: string): ReceivedState {
  const state = receivedStates(events).find(item => item.document.id === id);
  if (!state || state.status !== "active") throw new ReceiptError("closed");
  return state;
}

/** 受け取った書類を、届いたままのファイルと一緒に記録する。ファイルを保存できなければ記録しない。 */
export async function receiveDocument(bookId: string, input: ReceivedInput, file: { name: string; mime: string; bytes: Uint8Array }) {
  const imagePart = await partId(file.bytes);
  await writePart(imagePart, file.bytes);
  const original = {
    imagePart, imageSize: file.bytes.byteLength, name: file.name.slice(0, 200),
    imageMime: /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(file.mime) ? file.mime : "application/octet-stream",
  };
  const document: ReceivedDocument = { ...input, id: crypto.randomUUID() };
  return append(bookId, async (events, log, signer) => ({
    event: await sign({ ...nextEventBase(events, log, nowIso()), type: "receive", document, original } as const, signer), entries: [],
  }));
}

/** 日付や金額などの記録を直す。直す前の記録も残り、ファイルは変わらない。 */
export function correctReceived(bookId: string, id: string, input: ReceivedInput, reason: string) {
  const document: ReceivedDocument = { ...input, id: crypto.randomUUID(), relation: { id, reason: reason.trim() } };
  return append(bookId, async (events, log, signer) => {
    const { original } = openReceived(events, id);
    return { event: await sign({ ...nextEventBase(events, log, nowIso()), type: "receive", document, original } as const, signer), entries: [] };
  });
}

/** 誤って登録した書類を無効にする。記録とファイルは残る。 */
export function voidReceived(bookId: string, id: string, reason: string) {
  return append(bookId, async (events, log, signer) => {
    openReceived(events, id);
    return { event: await sign({ ...nextEventBase(events, log, nowIso()), type: "void", receiptId: id, reason: reason.trim() } as const, signer), entries: [] };
  });
}
