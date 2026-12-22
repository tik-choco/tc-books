// 領収書発行 (receipt issuance) の操作。自分が受け取った金銭に対して渡す領収書を
// 発行・訂正・再交付・取消する。受け取った領収書の OCR 取り込み (ReceiptImport) とは別物。
//
// どの操作も、原本の画像を保存してから、履歴 (receiptLog.ts) と仕訳を一度に書き込む。
// 途中で失敗したときは何も発行されない。

import type { JournalEntry } from "../types";
import { calendarDate, nowIso, todayYmd } from "./journalCore";
import { buildQuickEntry, validateEntry } from "./journal";
import {
  finishEvent, eventPayload, nextEventBase, nextReceiptNo, receiptStates, reversalEntry, reversalId, sameTransaction,
  type ReceiptDocument, type ReceiptEvent, type ReceiptEventBody, type ReceiptInput, type ReceiptRelation, type ReceiptState,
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
  return `¥${amount.toLocaleString("ja-JP")}`;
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

/** closed: 別の端末やタブが先に訂正・取消した / journal: 仕訳が不正 / busy: 他の書き込みと競合し続けた */
export class ReceiptError extends Error {
  readonly code: "closed" | "journal" | "busy";
  constructor(code: ReceiptError["code"], message: string = code) {
    super(message);
    this.code = code;
  }
}

/** 仕訳: 借方=受取手段 / 貸方=収益科目、日付は取引日 */
export function buildReceiptJournalEntry(receipt: ReceiptDocument, { methodAccountId, revenueAccountId }: JournalChoice): JournalEntry {
  return buildQuickEntry({
    kind: "income",
    date: receipt.transactionDate,
    amount: receipt.amount,
    categoryAccountId: revenueAccountId,
    methodAccountId,
    description: `領収書発行 ${formatReceiptNo(receipt.no)} ${formatPayerName(receipt.payerName)}`,
    source: "receipt",
  });
}

function openReceipt(events: ReceiptEvent[], id: string): ReceiptState {
  const state = receiptStates(events).find(item => item.receipt.id === id);
  if (!state || state.status !== "active") throw new ReceiptError("closed");
  return state;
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
