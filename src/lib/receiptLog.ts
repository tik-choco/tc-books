// The receipt log: an append-only history of issued receipts.
//
// Each device appends to its own hash chain (a "log"), so devices that issue
// receipts offline never compete for the same number or the same position.
// An event's id is the SHA-256 of its content. Syncing is therefore a plain
// union of events: nothing is ever replaced or deleted. See
// docs/receipts-design.ja.md for the reasoning and the limits.
//
// This module is pure: no store, browser or network. The CLI shares it.

import { sha256 } from "@noble/hashes/sha2.js";
import type { IssuedReceipt, JournalEntry } from "../types";
import { calendarDate } from "./journalCore";

export type ReceiptMethod = "cash" | "card" | "transfer" | "code" | "other";
export type ReceiptDelivery = "electronic" | "paper";
export const RECEIPT_METHODS: ReceiptMethod[] = ["cash", "card", "transfer", "code", "other"];

export interface ReceiptTaxLine {
  /** Percent. 0 is for exempt, non-taxable and out-of-scope amounts. */
  rate: number;
  /** Tax included */
  amount: number;
  tax: number;
  label?: string;
}

export interface ReceiptItem {
  name: string;
  quantity?: string;
  rate: number;
  /** Tax included. Negative for a discount. */
  amount: number;
}

/** The receipt that a refund (適格返還請求書) belongs to. */
export interface ReturnedReceipt {
  id: string;
  no: string;
  transactionDate: string;
}

export interface ReceiptRelation {
  type: "correct" | "reissue";
  id: string;
  no: string;
  reason: string;
}

/** The content of a receipt as it was handed over. Never changes once issued. */
export interface ReceiptDocument {
  id: string;
  no: string;
  payerName: string;
  amount: number;
  transactionDate: string;
  issueDate: string;
  note: string;
  issuerName: string;
  /** Unknown for receipts from before the log. */
  method?: ReceiptMethod;
  delivery?: ReceiptDelivery;
  /** Whether it was received in the course of business (stamp duty). */
  business?: boolean;
  registrationNo?: string;
  taxLines?: ReceiptTaxLine[];
  items?: ReceiptItem[];
  /** Set when this is a refund instead of a receipt. `transactionDate` is then the date of the refund. */
  returnOf?: ReturnedReceipt;
  relation?: ReceiptRelation;
}

/** An Ed25519 signature made by MistSign, without the parts that can be rebuilt. */
export interface Seal {
  did: string;
  at: string;
  sig: string;
}

export interface ReceiptOriginal {
  imagePart: string;
  imageMime: string;
  imageSize: number;
}

interface EventBase {
  v: 1;
  id: string;
  /** 32 hex digits */
  log: string;
  /** Position in the log, from 1. Imported receipts are outside any log and have 0. */
  seq: number;
  prev: string | null;
  at: string;
  /** Latest events of the other logs known when this was written. */
  seen?: Record<string, [seq: number, id: string]>;
  /** Imported receipts this event vouches for. */
  adopts?: string[];
  seal?: Seal;
}

export interface IssueEvent extends EventBase {
  type: "issue";
  receipt: ReceiptDocument;
  proof?: Seal;
  original?: ReceiptOriginal;
  /** Snapshots, so the journal can be checked and restored. */
  entry?: JournalEntry;
  reversal?: JournalEntry;
}

export interface VoidEvent extends EventBase {
  type: "void";
  receiptId: string;
  reason: string;
  reversal?: JournalEntry;
}

/** A receipt issued before the log existed. Every device derives the same event from it. */
export interface ImportEvent extends EventBase {
  type: "import";
  legacy: IssuedReceipt;
}

export type ReceivedKind = "receipt" | "invoice" | "estimate" | "contract" | "other";
export const RECEIVED_KINDS: ReceivedKind[] = ["receipt", "invoice", "estimate", "contract", "other"];
/** electronic: received as data, such as a PDF by mail. paper: a picture of a paper document. */
export type ReceivedSource = "electronic" | "paper";

/** What is recorded about a document that someone else issued. */
export interface ReceivedDocument {
  id: string;
  kind: ReceivedKind;
  source: ReceivedSource;
  partner: string;
  amount: number;
  transactionDate: string;
  note: string;
  registrationNo?: string;
  /** The journal entry it is evidence for. */
  entryId?: string;
  relation?: { id: string; reason: string };
}

/** A received document with its file as it arrived. A correction is another event with the same file. */
export interface ReceiveEvent extends EventBase {
  type: "receive";
  document: ReceivedDocument;
  original: ReceiptOriginal & { name: string };
}

export type ReceiptEvent = IssueEvent | VoidEvent | ImportEvent | ReceiveEvent;
type WithoutId<T> = T extends ReceiptEvent ? Omit<T, "id"> : never;
export type ReceiptEventBody = WithoutId<ReceiptEvent>;
export type ReceiptHeads = Record<string, [seq: number, id: string]>;

export const IMPORT_LOG = "0".repeat(32);
export const MAX_EVENT_CHARS = 256 * 1024;
const encoder = new TextEncoder();

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).filter(key => object[key] !== undefined).sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sha256Bytes(text: string): Uint8Array {
  return sha256(encoder.encode(text));
}

export function sha256Hex(text: string): string {
  return Array.from(sha256Bytes(text), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** The bytes that the event's signature covers: everything except the id and the signature itself. */
export function eventPayload(event: ReceiptEventBody | ReceiptEvent): Uint8Array {
  const { seal: _seal, id: _id, ...body } = event as ReceiptEvent;
  return encoder.encode(canonicalJson(body));
}

/** The id covers the signature too, so a signature cannot be removed or replaced unnoticed. */
export function eventId(event: ReceiptEventBody | ReceiptEvent): string {
  const { id: _id, ...body } = event as ReceiptEvent;
  return sha256Hex(canonicalJson(body));
}

export function finishEvent<T extends ReceiptEventBody>(body: T): T & { id: string } {
  // Drop undefined fields so the stored event equals what was hashed.
  const clean = JSON.parse(canonicalJson(body)) as T;
  return { ...clean, id: eventId(clean) };
}

// --- Receipt numbers ----------------------------------------------------

const BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Five characters (25 bits) that tell the numbers of one device's log from another's. */
export function logPrefix(log: string): string {
  let bits = parseInt(log.slice(0, 7), 16) >>> 3;
  let prefix = "";
  for (let i = 0; i < 5; i++) {
    prefix = BASE32[bits & 31] + prefix;
    bits >>>= 5;
  }
  return prefix;
}

export function newLogId(events: ReceiptEvent[] = []): string {
  const used = new Set(events.map(event => logPrefix(event.log)));
  for (;;) {
    const log = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
    if (log !== IMPORT_LOG && !used.has(logPrefix(log))) return log;
  }
}

export function nextReceiptNo(events: ReceiptEvent[], log: string): string {
  const count = events.filter(event => event.type === "issue" && event.log === log).length;
  return `${logPrefix(log)}-${String(count + 1).padStart(4, "0")}`;
}

// --- Reading ------------------------------------------------------------

const HASH = /^[0-9a-f]{64}$/;
const LOG = /^[0-9a-f]{32}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string";
const optional = (value: unknown, check: (value: unknown) => boolean) => value === undefined || check(value);
const whole = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function isSeal(value: unknown): boolean {
  return isObject(value) && text(value.did) && text(value.at) && text(value.sig);
}

function isEntry(value: unknown): boolean {
  return isObject(value) && text(value.id) && !!value.id && value.id.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value.id) &&
    text(value.date) && text(value.description) &&
    (value.source === "receipt" || value.source === "manual" || value.source === "quick" || value.source === "ocr") &&
    text(value.createdAt) && text(value.updatedAt) && optional(value.memo, text) && Array.isArray(value.lines) &&
    value.lines.every(line => isObject(line) && text(line.accountId) && whole(line.debit) && whole(line.credit));
}

function isDocument(value: unknown): boolean {
  return isObject(value) && ["id", "no", "payerName", "note", "issuerName"].every(key => text(value[key])) && !!value.id && !!value.no &&
    whole(value.amount) && [value.transactionDate, value.issueDate].every(date => text(date) && DATE.test(date)) &&
    optional(value.method, text) && optional(value.delivery, text) && optional(value.registrationNo, text) &&
    optional(value.business, item => typeof item === "boolean") &&
    optional(value.taxLines, lines => Array.isArray(lines) && lines.every(line => isObject(line) &&
      whole(line.rate) && whole(line.amount) && whole(line.tax) && optional(line.label, text))) &&
    optional(value.items, items => Array.isArray(items) && items.every(item => isObject(item) && text(item.name) &&
      optional(item.quantity, text) && whole(item.rate) && Number.isSafeInteger(item.amount))) &&
    optional(value.returnOf, item => isObject(item) && text(item.id) && text(item.no) && text(item.transactionDate) && DATE.test(item.transactionDate)) &&
    optional(value.relation, item => isObject(item) && (item.type === "correct" || item.type === "reissue") &&
      ["id", "no", "reason"].every(key => text(item[key])));
}

function isReceived(value: unknown): boolean {
  return isObject(value) && ["id", "kind", "partner", "note"].every(key => text(value[key])) && !!value.id && // A later version may add kinds.
   
    (value.source === "electronic" || value.source === "paper") && whole(value.amount) &&
    text(value.transactionDate) && DATE.test(value.transactionDate) && optional(value.registrationNo, text) && optional(value.entryId, text) &&
    optional(value.relation, item => isObject(item) && text(item.id) && text(item.reason));
}

function isOriginal(value: unknown): boolean {
  return isObject(value) && text(value.imagePart) && /^f:[a-f0-9]{64}$/.test(value.imagePart) &&
    text(value.imageMime) && /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(value.imageMime) && whole(value.imageSize);
}

function isLegacy(value: unknown): boolean {
  return isObject(value) && text(value.id) && !!value.id && whole(value.issueNo) && Number.isSafeInteger(value.amount) &&
    ["payerName", "issueDate", "note", "issuerName", "createdAt"].every(key => text(value[key])) && optional(value.journalEntryId, text);
}

function wellFormed(value: Json): boolean {
  if (value.v !== 1 || !text(value.id) || !HASH.test(value.id) || !text(value.log) || !LOG.test(value.log) || !whole(value.seq) ||
    !(value.prev === null || text(value.prev) && HASH.test(value.prev)) || !text(value.at) || !Number.isFinite(Date.parse(value.at)) ||
    !optional(value.seen, seen => isObject(seen) && Object.entries(seen).every(([log, head]) =>
      LOG.test(log) && Array.isArray(head) && head.length === 2 && whole(head[0]) && text(head[1]) && HASH.test(head[1]))) ||
    !optional(value.adopts, ids => Array.isArray(ids) && ids.every(id => text(id) && HASH.test(id))) ||
    !optional(value.seal, isSeal)) return false;
  switch (value.type) {
    case "import": return value.seq === 0 && value.log === IMPORT_LOG && value.prev === null && isLegacy(value.legacy);
    case "void": return value.seq > 0 && text(value.receiptId) && text(value.reason) && optional(value.reversal, isEntry);
    case "issue": return value.seq > 0 && isDocument(value.receipt) && optional(value.proof, isSeal) &&
      optional(value.entry, isEntry) && optional(value.reversal, isEntry) &&
      optional(value.original, isOriginal);
    case "receive": return value.seq > 0 && isReceived(value.document) && isOriginal(value.original) && text((value.original as Json).name);
    default: return false;
  }
}

/** The event, or null when it is malformed or its content no longer matches its id. */
export function parseReceiptEvent(value: unknown): ReceiptEvent | null {
  if (!isObject(value) || !wellFormed(value)) return null;
  const json = canonicalJson(value);
  if (json.length > MAX_EVENT_CHARS) return null;
  const event = JSON.parse(json) as ReceiptEvent;
  return eventId(event) === event.id ? event : null;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A total order every device agrees on. Clocks may be wrong, so it is for display and tie-breaks only. */
export function compareEvents(a: ReceiptEvent, b: ReceiptEvent): number {
  return Date.parse(a.at) - Date.parse(b.at) || compareText(a.log, b.log) || a.seq - b.seq || compareText(a.id, b.id);
}

export function importEvent(legacy: IssuedReceipt): ImportEvent {
  const at = Number.isFinite(Date.parse(legacy.createdAt)) ? new Date(legacy.createdAt).toISOString() : new Date(0).toISOString();
  return finishEvent({ v: 1, type: "import", log: IMPORT_LOG, seq: 0, prev: null, at, legacy });
}

export function mergeEvents(...lists: ReceiptEvent[][]): ReceiptEvent[] {
  return [...new Map(lists.flat().map(event => [event.id, event])).values()].sort(compareEvents);
}

/** The latest event of each log. In a fork (one position written twice) the smaller id wins, on every device. */
export function logHeads(events: ReceiptEvent[]): ReceiptHeads {
  const heads: ReceiptHeads = {};
  for (const { log, seq, id } of events) {
    if (!seq) continue;
    const head = heads[log];
    if (!head || seq > head[0] || seq === head[0] && id < head[1]) heads[log] = [seq, id];
  }
  return heads;
}

export function unadoptedImports(events: ReceiptEvent[]): string[] {
  const adopted = new Set(events.flatMap(event => event.adopts ?? []));
  return events.filter(event => event.type === "import" && !adopted.has(event.id)).map(event => event.id).sort();
}

/** The common fields of the next event of a log. */
export function nextEventBase(events: ReceiptEvent[], log: string, at: string) {
  const { [log]: own, ...seen } = logHeads(events);
  const adopts = unadoptedImports(events).slice(0, 1000);
  return {
    v: 1 as const, log, seq: (own?.[0] ?? 0) + 1, prev: own?.[1] ?? null, at,
    ...(Object.keys(seen).length ? { seen } : {}), ...(adopts.length ? { adopts } : {}),
  };
}

/** Whether a log was written by two devices, which happens when a browser profile is copied. */
export function isForked(events: ReceiptEvent[], log: string): boolean {
  const seqs = events.filter(event => event.log === log && event.seq).map(event => event.seq);
  return new Set(seqs).size !== seqs.length;
}

// --- State --------------------------------------------------------------

export type ReceiptStatus = "active" | "void" | "corrected" | "reissued";

export interface ReceiptState {
  receipt: ReceiptDocument;
  status: ReceiptStatus;
  /** The event that created it. */
  event: IssueEvent | ImportEvent;
  /** Every event about this receipt, oldest first. */
  history: ReceiptEvent[];
  entryId?: string;
  replacedBy?: string;
  numberConflict?: "original" | "later";
  /** Devices closed this receipt in different ways while offline. Someone has to decide which one stands. */
  conflict?: boolean;
  /** Refunds of this receipt that stand, also those made before it was reissued. */
  returns?: ReceiptDocument[];
  /** Devices closed the receipt and refunded it, or refunded too much, while offline. */
  returnConflict?: boolean;
}

function legacyDocument(legacy: IssuedReceipt): ReceiptDocument {
  return {
    id: legacy.id, no: String(legacy.issueNo).padStart(4, "0"), payerName: legacy.payerName, amount: legacy.amount,
    transactionDate: legacy.issueDate, issueDate: legacy.issueDate, note: legacy.note, issuerName: legacy.issuerName,
  };
}

/** Receipts with their current state, newest first. */
export function receiptStates(events: ReceiptEvent[]): ReceiptState[] {
  const states = new Map<string, ReceiptState>();
  const sorted = [...events].sort(compareEvents);
  for (const event of sorted) {
    if (event.type === "void" || event.type === "receive") continue;
    const receipt = event.type === "issue" ? event.receipt : legacyDocument(event.legacy);
    const existing = states.get(receipt.id);
    if (existing) {
      existing.history.push(event);
      // An older version of the app may have renumbered an imported receipt; the last number is the one it kept.
      if (event.type === "import" && existing.event.type === "import" && (event.legacy.issueNo - existing.event.legacy.issueNo || compareText(event.id, existing.event.id)) > 0) {
        existing.event = event;
        existing.receipt = receipt;
      }
      continue;
    }
    const entryId = event.type === "issue" ? event.entry?.id : event.legacy.journalEntryId;
    states.set(receipt.id, { receipt, status: "active", event, history: [event], ...(entryId ? { entryId } : {}) });
  }
  for (const event of sorted) {
    const closed = event.type === "void" ? event.receiptId : event.type === "issue" ? event.receipt.relation?.id : undefined;
    const state = closed === undefined ? undefined : states.get(closed);
    if (state && !state.history.includes(event)) state.history.push(event);
  }
  for (const state of states.values()) {
    state.history.sort(compareEvents);
    const closings = state.history.filter(event => event.type === "void" ? true : event.type === "issue" && event.receipt.relation?.id === state.receipt.id);
    if (!closings.length) continue;
    // A replacement that was itself voided no longer competes.
    const replacements = closings.filter((event): event is IssueEvent => event.type === "issue");
    const standing = replacements.filter(event => !sorted.some(other => other.type === "void" && other.receiptId === event.receipt.id));
    const voided = closings.some(event => event.type === "void");
    const chosen = standing[0] ?? replacements[0];
    if (chosen) {
      state.status = chosen.receipt.relation!.type === "correct" ? "corrected" : "reissued";
      state.replacedBy = chosen.receipt.id;
    } else state.status = "void";
    if (standing.length > 1 || voided && standing.length) state.conflict = true;
  }
  for (const state of states.values()) {
    const { returnOf } = state.receipt;
    if (!returnOf || state.status !== "active") continue;
    // A reissued receipt stands for the same sale, so its refunds move on to the new one.
    let target = states.get(returnOf.id);
    const passed = new Set<ReceiptState>();
    while (target?.status === "reissued" && target.replacedBy && !passed.has(target)) {
      passed.add(target);
      target = states.get(target.replacedBy) ?? target;
    }
    if (target) (target.returns ??= []).push(state.receipt);
  }
  for (const state of states.values()) {
    if (state.returns && (state.status !== "active" || !fitsReturns(state.receipt, state.returns))) state.returnConflict = true;
  }
  const result = [...states.values()].sort((a, b) => compareEvents(b.event, a.event) || compareText(b.receipt.no, a.receipt.no));
  const byNo = new Map<string, ReceiptState>();
  for (const state of [...result].reverse()) {
    const first = byNo.get(state.receipt.no);
    if (!first) { byNo.set(state.receipt.no, state); continue; }
    // Reissuing or voiding the later one settles it.
    if (state.status !== "active") continue;
    first.numberConflict = "original";
    state.numberConflict = "later";
  }
  return result;
}

/** Whether refunds stay within what was received, in total and for each tax rate. */
export function fitsReturns(receipt: ReceiptDocument, returns: Pick<ReceiptDocument, "amount" | "taxLines">[]): boolean {
  const left = returnable(receipt, returns);
  const rates = new Set(left.taxLines.map(line => line.rate));
  return left.amount >= 0 && left.taxLines.every(line => line.amount >= 0) &&
    (!rates.size || returns.every(item => (item.taxLines ?? []).every(line => rates.has(line.rate))));
}

/** What can still be refunded. */
export function returnable(receipt: ReceiptDocument, returns: Pick<ReceiptDocument, "amount" | "taxLines">[]) {
  const sum = (rate: number) => returns.reduce((total, item) => total + (item.taxLines?.find(line => line.rate === rate)?.amount ?? 0), 0);
  return {
    amount: receipt.amount - returns.reduce((total, item) => total + item.amount, 0),
    taxLines: (receipt.taxLines ?? []).map(line => ({ ...line, amount: line.amount - sum(line.rate) })),
  };
}

export interface ReceivedState {
  document: ReceivedDocument;
  original: ReceiveEvent["original"];
  event: ReceiveEvent;
  status: "active" | "corrected" | "void";
  history: (ReceiveEvent | VoidEvent)[];
  replacedBy?: string;
  /** Devices corrected the same record while offline, so it now counts more than once. */
  conflict?: boolean;
}

/** Received documents with their current state, by transaction date, newest first. */
export function receivedStates(events: ReceiptEvent[]): ReceivedState[] {
  const sorted = [...events].sort(compareEvents);
  const states = new Map<string, ReceivedState>();
  for (const event of sorted) {
    if (event.type === "receive" && !states.has(event.document.id)) {
      states.set(event.document.id, { document: event.document, original: event.original, event, status: "active", history: [event] });
    }
  }
  for (const event of sorted) {
    const closed = event.type === "void" ? event.receiptId : event.type === "receive" ? event.document.relation?.id : undefined;
    const state = closed === undefined ? undefined : states.get(closed);
    if (!state || event.type !== "void" && event.type !== "receive" || state.history.includes(event)) continue;
    state.history.push(event);
    if (event.type === "receive") {
      state.status = "corrected";
      state.replacedBy ??= event.document.id;
    } else if (state.status === "active") state.status = "void";
  }
  for (const state of states.values()) {
    const rivals = state.history.flatMap(event => event.type === "receive" && event !== state.event ? [states.get(event.document.id)!] : [])
      .filter(rival => rival.status !== "void");
    if (rivals.length > 1) for (const rival of rivals) rival.conflict = true;
  }
  return [...states.values()].sort((a, b) => compareText(b.document.transactionDate, a.document.transactionDate) || compareEvents(b.event, a.event));
}

// --- Journal ------------------------------------------------------------

/** Derived from the entry, so two devices that void the same receipt offline write one reversal, not two. */
export function reversalId(entryId: string): string {
  return `receipt-void:${entryId}`.slice(0, 256);
}

export function reversalEntry(entry: JournalEntry, no: string, date: string, now: string): JournalEntry {
  return {
    id: reversalId(entry.id), date, description: `領収書取消 No. ${no}`,
    lines: entry.lines.map(({ accountId, debit, credit }) => ({ accountId, debit: credit, credit: debit })),
    source: "receipt", createdAt: now, updatedAt: now,
  };
}

/** Entries that the log refers to, with the receipt number they belong to. */
export function linkedEntries(events: ReceiptEvent[]): Map<string, string> {
  const linked = new Map<string, string>();
  const numbers = new Map<string, string>();
  for (const event of events) {
    if (event.type === "issue") {
      numbers.set(event.receipt.id, event.receipt.no);
      if (event.entry) linked.set(event.entry.id, event.receipt.no);
      if (event.reversal && event.receipt.relation) linked.set(event.reversal.id, event.receipt.relation.no);
    } else if (event.type === "import") {
      const { no } = legacyDocument(event.legacy);
      numbers.set(event.legacy.id, no);
      if (event.legacy.journalEntryId) linked.set(event.legacy.journalEntryId, no);
    }
  }
  for (const event of events) {
    if (event.type === "void" && event.reversal) linked.set(event.reversal.id, numbers.get(event.receiptId) ?? "");
  }
  return linked;
}

const total = (entry: JournalEntry) => entry.lines.reduce((sum, line) => sum + line.debit, 0);

/** What a linked entry must keep. Its accounts, description and memo may be changed. */
export function sameTransaction(a: JournalEntry, b: JournalEntry): boolean {
  return a.date === b.date && total(a) === total(b);
}

export interface JournalProblem {
  kind: "missingEntry" | "changedEntry" | "missingReversal" | "reversedActive";
  receiptId: string;
  no: string;
  entryId: string;
  /** The entry to put back. Absent when a person has to decide. */
  restore?: JournalEntry;
}

/** Compares the journal with the receipts. */
export function journalProblems(events: ReceiptEvent[], entries: JournalEntry[]): JournalProblem[] {
  const journal = new Map(entries.map(entry => [entry.id, entry]));
  const snapshots = new Map<string, JournalEntry[]>();
  for (const event of [...events].sort(compareEvents)) {
    for (const entry of event.type === "issue" ? [event.entry, event.reversal] : event.type === "void" ? [event.reversal] : []) {
      if (entry) snapshots.set(entry.id, [...snapshots.get(entry.id) ?? [], entry]);
    }
  }
  const problems: JournalProblem[] = [];
  const reported = new Set<string>();
  const states = receiptStates(events);
  const inUse = new Set(states.filter(state => state.status === "active" && state.entryId).map(state => state.entryId));
  function compare(state: ReceiptState, entryId: string, missing: "missingEntry" | "missingReversal") {
    const known = snapshots.get(entryId);
    // A receipt from before the log has no snapshot, and its entry could be deleted back then.
    if (!known || reported.has(entryId)) return;
    const current = journal.get(entryId);
    if (current && known.some(entry => sameTransaction(entry, current))) return;
    reported.add(entryId);
    problems.push({ kind: current ? "changedEntry" : missing, receiptId: state.receipt.id, no: state.receipt.no, entryId, restore: known.at(-1) });
  }
  for (const state of states) {
    const { entryId } = state;
    if (!entryId) continue;
    compare(state, entryId, "missingEntry");
    const reversal = reversalId(entryId);
    if (!inUse.has(entryId)) compare(state, reversal, "missingReversal");
    else if (state.status === "active" && journal.has(reversal)) {
      problems.push({ kind: "reversedActive", receiptId: state.receipt.id, no: state.receipt.no, entryId });
    }
  }
  return problems;
}

// --- Verification -------------------------------------------------------

export interface LogProblem {
  kind: "damaged" | "gap" | "broken" | "fork" | "missing" | "badSignature" | "signerChanged";
  log?: string;
  seq?: number;
  id?: string;
}

export interface LogReport {
  problems: LogProblem[];
  events: number;
  unsigned: number;
  /** DIDs that signed events. */
  signers: string[];
  /** One value for the whole history. Kept elsewhere, it shows later whether anything was changed. */
  fingerprint: string;
}

/**
 * Checks the chains. `heads` are the latest events this device remembers and
 * reveal a removed tail; `expected` are ids from an earlier copy.
 */
export async function verifyReceiptLog(events: ReceiptEvent[], options: {
  damaged?: number;
  heads?: ReceiptHeads;
  expected?: string[];
  checkSeal?: (payload: Uint8Array, seal: Seal) => Promise<boolean>;
  /** Ids whose signature was already checked. An id stands for the exact content, so they need no second check. */
  checked?: Set<string>;
} = {}): Promise<LogReport> {
  const problems: LogProblem[] = Array.from({ length: options.damaged ?? 0 }, () => ({ kind: "damaged" }));
  const ids = new Set(events.map(event => event.id));
  const missing = new Map<string, LogProblem>();
  const expect = (id: string, log?: string, seq?: number) => {
    if (!ids.has(id)) missing.set(id, { kind: "missing", id, ...(log ? { log, seq } : {}) });
  };
  const logs = new Map<string, ReceiptEvent[]>();
  for (const event of events) {
    if (event.seq) logs.set(event.log, [...logs.get(event.log) ?? [], event]);
    for (const [log, [seq, id]] of Object.entries(event.seen ?? {})) expect(id, log, seq);
    for (const id of event.adopts ?? []) expect(id);
  }
  for (const [log, [seq, id]] of Object.entries(options.heads ?? {})) expect(id, log, seq);
  for (const id of options.expected ?? []) expect(id);
  for (const [log, list] of logs) {
    list.sort((a, b) => a.seq - b.seq || compareText(a.id, b.id));
    const bySeq = new Map<number, ReceiptEvent[]>();
    for (const event of list) bySeq.set(event.seq, [...bySeq.get(event.seq) ?? [], event]);
    let signer: string | undefined;
    for (const [seq, same] of bySeq) {
      if (same.length > 1) problems.push({ kind: "fork", log, seq });
      const before = bySeq.get(seq - 1);
      if (seq > 1 && !before) problems.push({ kind: "gap", log, seq: seq - 1 });
      else if (same.some(event => seq === 1 ? event.prev !== null : !before!.some(item => item.id === event.prev))) problems.push({ kind: "broken", log, seq });
      for (const event of same) {
        if (signer !== undefined && event.seal?.did !== signer) problems.push({ kind: "signerChanged", log, seq, id: event.id });
        signer = event.seal?.did ?? signer;
      }
    }
  }
  const gaps = new Set(problems.filter(problem => problem.kind === "gap").map(problem => `${problem.log}:${problem.seq}`));
  problems.push(...[...missing.values()].filter(problem => !gaps.has(`${problem.log}:${problem.seq}`)));
  if (options.checkSeal) {
    for (const event of events) {
      if (!event.seal || options.checked?.has(event.id)) continue;
      if (await options.checkSeal(eventPayload(event), event.seal)) options.checked?.add(event.id);
      else problems.push({ kind: "badSignature", log: event.log, seq: event.seq, id: event.id });
    }
  }
  return {
    problems, events: events.length, unsigned: events.filter(event => event.seq && !event.seal).length,
    signers: [...new Set(events.flatMap(event => event.seal ? [event.seal.did] : []))].sort(),
    fingerprint: sha256Hex([...ids].sort().join("\n")),
  };
}

// --- Validation and tax -------------------------------------------------

export const REDUCED_RATES = [8, 1];
export const TAX_RATES = [10, 8, 1, 0];
/** 飲食料品の税率 1% の期間 (令和9年4月1日〜令和11年3月31日) */
export const ONE_PERCENT_PERIOD = { from: "2027-04-01", to: "2029-03-31" };

/** Tax within a tax-included amount. Rounded down once per rate and receipt (消費税法施行令70条の10). */
export function includedTax(amount: number, rate: number): number {
  return Number(BigInt(Math.trunc(amount)) * BigInt(rate) / BigInt(100 + rate));
}

/** Half-width T and 13 digits, or null. */
export function normalizeRegistrationNo(value: string): string | null {
  const match = /^T-?(\d{13})$/.exec(value.normalize("NFKC").trim().toUpperCase());
  return match ? `T${match[1]}` : null;
}

export type ReceiptInputError = "payer" | "amount" | "issueDate" | "transactionDate" | "note" | "issuer" | "registrationNo"
  | "items" | "returnTooMuch" | "taxLine" | "taxTotal" | "taxPeriod" | "taxMissing" | "reducedLabel" | "reason";

export type ReceiptInput = Omit<ReceiptDocument, "id" | "no" | "relation">;

/** The breakdown by tax rate that follows from the items. */
export function itemTaxLines(items: ReceiptItem[]): ReceiptTaxLine[] {
  return TAX_RATES.filter(rate => items.some(item => item.rate === rate)).map(rate => {
    const amount = items.reduce((sum, item) => sum + (item.rate === rate ? item.amount : 0), 0);
    return { rate, amount, tax: Number.isSafeInteger(amount) ? includedTax(amount, rate) : 0 };
  });
}

/** The page of the National Tax Agency's register for a number. It is only opened when the user follows the link. */
export function registrationUrl(registrationNo: string): string {
  return `https://www.invoice-kohyo.nta.go.jp/regno-search/detail?selRegNo=${registrationNo.replace(/^T/, "")}`;
}

const validDate = (value: string) => { try { calendarDate(value); return true; } catch { return false; } };

export function receiptInputErrors(input: ReceiptInput): ReceiptInputError[] {
  const errors: ReceiptInputError[] = [];
  if (!input.payerName.trim()) errors.push("payer");
  if (!Number.isSafeInteger(input.amount) || input.amount <= 0) errors.push("amount");
  if (!validDate(input.issueDate)) errors.push("issueDate");
  if (!validDate(input.transactionDate)) errors.push("transactionDate");
  if (!input.note.trim()) errors.push("note");
  if (!input.issuerName.trim()) errors.push("issuer");
  if (input.registrationNo !== undefined && normalizeRegistrationNo(input.registrationNo) !== input.registrationNo) errors.push("registrationNo");
  const lines = input.taxLines ?? [];
  if (input.items && (!input.items.length || input.items.some(item => !item.name.trim() || !TAX_RATES.includes(item.rate) || !Number.isSafeInteger(item.amount) || !item.amount) ||
    canonicalJson(itemTaxLines(input.items)) !== canonicalJson(lines))) errors.push("items");
  if (input.registrationNo && !lines.length) errors.push("taxMissing");
  if (lines.some(line => !TAX_RATES.includes(line.rate) || !Number.isSafeInteger(line.amount) || line.amount <= 0 ||
    line.tax !== includedTax(line.amount, line.rate)) || new Set(lines.map(line => line.rate)).size !== lines.length) errors.push("taxLine");
  if (lines.length && lines.reduce((sum, line) => sum + line.amount, 0) !== input.amount) errors.push("taxTotal");
  // A refund keeps the rate of the sale.
  const taxDate = input.returnOf?.transactionDate ?? input.transactionDate;
  if (lines.some(line => line.rate === 1) && (taxDate < ONE_PERCENT_PERIOD.from || taxDate > ONE_PERCENT_PERIOD.to)) errors.push("taxPeriod");
  // 税率が混在するときは、どれが軽減税率の対象か分かる記載が要る。
  if (input.registrationNo && !input.items && lines.length > 1 && lines.some(line => REDUCED_RATES.includes(line.rate) && !line.label?.trim())) errors.push("reducedLabel");
  return errors;
}

const STAMP_DUTY: [upTo: number, duty: number][] = [
  [1_000_000, 200], [2_000_000, 400], [3_000_000, 600], [5_000_000, 1_000], [10_000_000, 2_000], [20_000_000, 4_000],
  [30_000_000, 6_000], [50_000_000, 10_000], [100_000_000, 20_000], [200_000_000, 40_000], [300_000_000, 60_000],
  [500_000_000, 100_000], [1_000_000_000, 150_000],
];

/**
 * 印紙税額の目安 (第17号の1文書、売上代金)。電子データで渡すもの、クレジットカード払いと
 * 明記したもの、営業に関しないものは 0。税額を区分記載した課税事業者は税抜きで判定する。
 */
export function stampDuty(receipt: Pick<ReceiptDocument, "returnOf" | "amount" | "delivery" | "method" | "business" | "registrationNo" | "taxLines">): number {
  if (receipt.returnOf || receipt.delivery !== "paper" || receipt.method === "card" || !receipt.business) return 0;
  const tax = receipt.registrationNo ? (receipt.taxLines ?? []).reduce((sum, line) => sum + line.tax, 0) : 0;
  const amount = receipt.amount - tax;
  if (amount < 50_000) return 0;
  return STAMP_DUTY.find(([upTo]) => amount <= upTo)?.[1] ?? 200_000;
}

/** 個人事業者 (暦年課税) の保存期限の目安: 翌年3月15日の翌日から7年。 */
export function retentionUntil(receipt: Pick<ReceiptDocument, "issueDate">): string {
  return `${Number(receipt.issueDate.slice(0, 4)) + 8}-03-15`;
}

// --- Search -------------------------------------------------------------

export interface ReceiptFilter {
  from?: string;
  to?: string;
  min?: number;
  max?: number;
  payer?: string;
  status?: ReceiptStatus;
}

const normalize = (value: string) => value.normalize("NFKC").toLowerCase();

/** Date range, amount range and the other party can be combined (電子帳簿保存法施行規則2条6項5号). */
function matches(filter: ReceiptFilter, date: string, amount: number, party: string, status: string): boolean {
  const payer = normalize(filter.payer?.trim() ?? "");
  return (!filter.from || date >= filter.from) && (!filter.to || date <= filter.to) &&
    (filter.min === undefined || amount >= filter.min) && (filter.max === undefined || amount <= filter.max) &&
    (!payer || normalize(party).includes(payer)) && (!filter.status || status === filter.status);
}

export function filterReceipts(states: ReceiptState[], filter: ReceiptFilter): ReceiptState[] {
  return states.filter(({ receipt, status }) => matches(filter, receipt.transactionDate, receipt.amount, receipt.payerName, status));
}

export function filterReceived(states: ReceivedState[], filter: ReceiptFilter): ReceivedState[] {
  return states.filter(({ document, status }) => matches(filter, document.transactionDate, document.amount, document.partner, status));
}
