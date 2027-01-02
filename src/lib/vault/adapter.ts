import type { Account, Book, IssuedReceipt, JournalEntry, JournalLine, ReceiptDraft, ReceiptDraftForm } from "../../types";
import { DEFAULT_BOOK_ID, prepareVaultStore, readVaultRegistry, readVaultStore, subscribeVaultChanges } from "../store";
import type { VaultStoreBook, VaultStoreData } from "../store";
import { clampStamp, FUTURE_WINDOW, MAX_TIME, METADATA_KEY, initializeMetadata, recordKey, TOMBSTONE_AGE, writeMetadata } from "./metadata";
import type { RecordId, RecordKind, Revision } from "./metadata";
import type { VaultAdapter } from "./types";
import { cachePart, createVaultImageParts } from "./parts";
import type { ImagePart } from "./parts";
import { dataUrlToBytes } from "../image";
import { newBookRoom, validBookRoom } from "../bookRoom";
import { parseReceiptEvent } from "../receiptLog";
import type { ReceiptEvent } from "../receiptLog";

export type VaultDraft = Omit<ReceiptDraft, "imageDataUrl"> & ImagePart;
type VaultBook = Omit<Book, "roomId"> & { roomId?: string };
type VaultValue = VaultBook | JournalEntry | Account | IssuedReceipt | ReceiptEvent | ReceiptDraft | VaultDraft | string;

export interface VaultRecord extends RecordId {
  updatedAt: number;
  value: VaultValue;
}

export interface VaultTombstone extends RecordId {
  deletedAt: number;
}

export interface VaultState {
  v: 1;
  records: VaultRecord[];
  tombstones: VaultTombstone[];
}

export const VAULT_APP = "tc-books";
export const LEGACY_VAULT_SCHEMA = "tc-books/vault/1";

const MAX_RECORDS = 100000;
const MAX_STATE_BYTES = 120 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TEXT = 65536;
const KINDS: RecordKind[] = ["book", "active", "entry", "account", "issuer", "receipt", "receiptEvent", "draft"];
const encoder = new TextEncoder();

function fail(): never { throw new Error("Invalid books vault state"); }

function object(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail();
  const result = value as Record<string, unknown>;
  const keys = Object.keys(result);
  if (required.some(key => !Object.hasOwn(result, key)) || keys.some(key => !required.includes(key) && !optional.includes(key))) return fail();
  return result;
}

function string(value: unknown, max = MAX_TEXT): string {
  if (typeof value !== "string" || value.length > max) return fail();
  return value;
}

function id(value: unknown): string {
  const result = string(value, 256);
  if (!result || /[\u0000-\u001f\u007f]/.test(result)) return fail();
  return result;
}

function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) return fail();
  return value;
}

function oneOf<T extends string>(value: unknown, values: readonly T[]): T {
  if (typeof value !== "string" || !values.includes(value as T)) return fail();
  return value as T;
}

function boolean(value: unknown): boolean {
  if (typeof value !== "boolean") return fail();
  return value;
}

function stamp(value: unknown, ceiling: number, clamp: boolean): number {
  return clamp ? clampStamp(value, ceiling) : integer(value, 0, ceiling);
}

function timestamp(value: unknown, ceiling: number, clamp: boolean): string {
  const result = string(value, 128);
  const time = Date.parse(result);
  const bounded = stamp(time, ceiling, clamp);
  return time === bounded ? result : new Date(bounded).toISOString();
}

function imageData(value: unknown): string {
  const result = string(value, Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 256);
  const match = /^data:([a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+);base64,([a-zA-Z0-9+/]*={0,2})$/.exec(result);
  if (!match || match[2].length % 4 !== 0) return fail();
  try {
    const bytes = atob(match[2]);
    if (bytes.length > MAX_IMAGE_BYTES || btoa(bytes) !== match[2]) return fail();
  } catch { return fail(); }
  return result;
}

function parseValue(kind: RecordKind, value: unknown, recordId: string, ceiling: number, clamp: boolean): VaultValue {
  if (kind === "active") return id(value);
  if (kind === "issuer") return string(value);
  if (kind === "book") {
    const o = object(value, ["id", "name", "kind", "createdAt"], ["roomId", "shared"]);
    const result: VaultBook = { id: id(o.id), name: string(o.name), kind: oneOf(o.kind, ["household", "circle", "business"]), createdAt: timestamp(o.createdAt, ceiling, clamp) };
    if (Object.hasOwn(o, "roomId")) {
      if (!validBookRoom(o.roomId)) return fail();
      result.roomId = o.roomId;
    }
    if (Object.hasOwn(o, "shared")) result.shared = boolean(o.shared);
    if (result.id !== recordId) return fail();
    return result;
  }
  if (kind === "account") {
    const o = object(value, ["id", "code", "name", "type"], ["quickCategory", "paymentMethod", "isCustom", "archived"]);
    const result: Account = { id: id(o.id), code: string(o.code), name: string(o.name), type: oneOf(o.type, ["asset", "liability", "equity", "revenue", "expense"]) };
    for (const key of ["quickCategory", "paymentMethod", "isCustom", "archived"] as const) if (Object.hasOwn(o, key)) result[key] = boolean(o[key]);
    if (result.id !== recordId) return fail();
    return result;
  }
  if (kind === "entry") {
    const o = object(value, ["id", "date", "description", "lines", "source", "createdAt", "updatedAt"], ["memo"]);
    if (!Array.isArray(o.lines) || o.lines.length > 2000) return fail();
    const lines: JournalLine[] = o.lines.map(line => {
      const item = object(line, ["accountId", "debit", "credit"]);
      return { accountId: id(item.accountId), debit: integer(item.debit), credit: integer(item.credit) };
    });
    const result: JournalEntry = { id: id(o.id), date: string(o.date, 128), description: string(o.description), lines, source: oneOf(o.source, ["manual", "quick", "ocr", "receipt"]), createdAt: timestamp(o.createdAt, ceiling, clamp), updatedAt: timestamp(o.updatedAt, ceiling, clamp) };
    if (Object.hasOwn(o, "memo")) result.memo = string(o.memo);
    if (result.id !== recordId) return fail();
    return result;
  }
  if (kind === "receipt") {
    const o = object(value, ["id", "issueNo", "amount", "payerName", "issueDate", "note", "issuerName", "createdAt"], ["journalEntryId"]);
    const result: IssuedReceipt = { id: id(o.id), issueNo: integer(o.issueNo, 1), amount: integer(o.amount, -Number.MAX_SAFE_INTEGER), payerName: string(o.payerName), issueDate: string(o.issueDate, 128), note: string(o.note), issuerName: string(o.issuerName), createdAt: timestamp(o.createdAt, ceiling, clamp) };
    if (Object.hasOwn(o, "journalEntryId")) result.journalEntryId = id(o.journalEntryId);
    if (result.id !== recordId) return fail();
    return result;
  }
  const isPart = !!value && typeof value === "object" && "imagePart" in value;
  const o = object(value, ["id", "stage", "imageName", "form", "createdAt", "updatedAt", ...(isPart ? ["imagePart", "imageMime", "imageSize"] : ["imageDataUrl"])]);
  let form: ReceiptDraftForm | null = null;
  if (o.form !== null) {
    const f = object(o.form, ["date", "vendor", "amount", "categoryId", "methodId", "memo"]);
    form = { date: string(f.date), vendor: string(f.vendor), amount: string(f.amount), categoryId: string(f.categoryId), methodId: string(f.methodId), memo: string(f.memo) };
  }
  const base = { id: id(o.id), stage: oneOf(o.stage, ["preview", "result"] as const), imageName: string(o.imageName), form, createdAt: timestamp(o.createdAt, ceiling, clamp), updatedAt: timestamp(o.updatedAt, ceiling, clamp) };
  let result: ReceiptDraft | VaultDraft;
  if (isPart) {
    const imagePart = string(o.imagePart, 66), imageMime = string(o.imageMime, 128);
    if (!/^f:[a-f0-9]{64}$/.test(imagePart) || !/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(imageMime)) return fail();
    result = { ...base, imagePart, imageMime, imageSize: integer(o.imageSize, 0, MAX_IMAGE_BYTES) };
  } else result = { ...base, imageDataUrl: imageData(o.imageDataUrl) };
  if (result.id !== recordId || (result.stage === "result" && result.form === null)) return fail();
  return result;
}

function parseId(o: Record<string, unknown>): RecordId {
  const kind = oneOf(o.kind, KINDS);
  const bookId = string(o.bookId, 256);
  const recordId = id(o.id);
  if (kind === "book" || kind === "active") {
    if (bookId !== "" || (kind === "active" && recordId !== "active")) return fail();
  } else {
    id(bookId);
    if (kind === "issuer" && recordId !== "issuer") return fail();
  }
  return { kind, bookId, id: recordId };
}

export function compareIds(a: RecordId, b: RecordId): number {
  const left = recordKey(a), right = recordKey(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

export function parseVaultTombstone(value: unknown, ceiling: number, clamp = false): VaultTombstone {
  const o = object(value, ["kind", "bookId", "id", "deletedAt"]);
  return { ...parseId(o), deletedAt: stamp(o.deletedAt, ceiling, clamp) };
}

function parseState(value: unknown, ceiling: number, clamp = false): VaultState {
  const root = object(value, ["v", "records", "tombstones"]);
  if (root.v !== 1 || !Array.isArray(root.records) || !Array.isArray(root.tombstones) || root.records.length + root.tombstones.length > MAX_RECORDS) return fail();
  let bytes = 0;
  const seen = new Set<string>();
  const add = (record: VaultRecord | VaultTombstone) => {
    const key = recordKey(record);
    if (seen.has(key)) return fail();
    seen.add(key);
    bytes += encoder.encode(JSON.stringify(record)).byteLength;
    if (bytes > MAX_STATE_BYTES) return fail();
  };
  const records = root.records.flatMap(value => {
    const o = object(value, ["kind", "bookId", "id", "updatedAt", "value"]);
    const key = parseId(o);
    if (key.kind === "receiptEvent") {
      // A damaged or forged event is left out rather than failing the whole restore; the log then shows what is missing.
      const event = parseReceiptEvent(o.value);
      if (event?.id !== key.id) return [];
      const record: VaultRecord = { ...key, updatedAt: clampStamp(Date.parse(event.at), ceiling), value: event };
      add(record);
      return [record];
    }
    const record: VaultRecord = { ...key, updatedAt: stamp(o.updatedAt, ceiling, clamp), value: parseValue(key.kind, o.value, key.id, ceiling, clamp) };
    add(record);
    return [record];
  }).sort(compareIds);
  const tombstones = root.tombstones.flatMap(value => {
    const record = parseVaultTombstone(value, ceiling, clamp);
    // Nothing can delete a receipt event.
    if (record.kind === "receiptEvent") return [];
    add(record);
    return [record];
  }).sort(compareIds);
  return { v: 1, records, tombstones };
}

export function parseVaultState(value: unknown, clamp = false): VaultState {
  return parseState(value, Date.now() + FUTURE_WINDOW, clamp);
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map(key => `${JSON.stringify(key)}:${canonical(o[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function mergeVaultRecords(local: VaultState, remote: VaultState): VaultState {
  return mergeValidatedRecords([parseState(local, MAX_TIME), parseState(remote, MAX_TIME)]);
}

// Index reconciliation can map several validated local IDs to the same ledger.
export function mergeValidatedRecords(states: VaultState[]): VaultState {
  const winners = new Map<string, { time: number; deleted: boolean; item: VaultRecord | VaultTombstone }>();
  for (const state of states) {
    for (const item of [...state.records, ...state.tombstones]) {
      const deleted = "deletedAt" in item;
      const time = deleted ? item.deletedAt : item.updatedAt;
      const key = recordKey(item);
      const previous = winners.get(key);
      if (!previous || time > previous.time || (time === previous.time && ((deleted && !previous.deleted) || (deleted === previous.deleted && canonical(item) > canonical(previous.item))))) {
        winners.set(key, { time, deleted, item });
      }
    }
  }
  const records: VaultRecord[] = [], tombstones: VaultTombstone[] = [];
  if (winners.size > MAX_RECORDS) return fail();
  let bytes = 0;
  for (const winner of winners.values()) {
    bytes += encoder.encode(JSON.stringify(winner.item)).byteLength;
    if (bytes > MAX_STATE_BYTES) return fail();
    if (winner.deleted) tombstones.push(winner.item as VaultTombstone);
    else records.push(winner.item as VaultRecord);
  }
  return { v: 1, records: records.sort(compareIds), tombstones: tombstones.sort(compareIds) };
}

function legacyTime(value: string | undefined): number {
  const time = value ? Date.parse(value) : NaN;
  return Number.isSafeInteger(time) && time >= 0 && time <= MAX_TIME ? time : 0;
}

interface CollectOptions {
  prune?: boolean;
  scopeBookId?: string;
  indexOnly?: boolean;
  strictImages?: boolean;
}

export async function collectVaultRecords(
  { prune = false, scopeBookId, indexOnly, strictImages }: CollectOptions = {},
): Promise<{ state: VaultState; token: string | null; revisions: Revision[]; baseline: number }> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const token = localStorage.getItem(METADATA_KEY);
    const metadata = initializeMetadata();
    const retained = metadata.records.filter(record => !record.deleted || record.updatedAt >= Date.now() - TOMBSTONE_AGE);
    if (prune && retained.length !== metadata.records.length) {
      writeMetadata(retained, "restore");
      continue;
    }
    const store = indexOnly ? readVaultRegistry()
      : await readVaultStore(scopeBookId === undefined ? metadata.records.map(record => record.bookId).filter(Boolean) : [], scopeBookId, strictImages);
    if (localStorage.getItem(METADATA_KEY) !== token) continue;
    const revisions = new Map(metadata.records.map(record => [recordKey(record), record]));
    const records: VaultRecord[] = [];
    const recoveredBooks = new Set<string>();
    const add = (kind: RecordKind, bookId: string, recordId: string, value: VaultValue, fallback = 0) => {
      const key = { kind, bookId, id: recordId };
      const revision = revisions.get(recordKey(key));
      if (!revision?.deleted) records.push({ ...key, updatedAt: revision?.updatedAt ?? Math.max(metadata.baseline, fallback), value });
    };
    for (const book of store.books) {
      const revision = revisions.get(recordKey({ kind: "book", bookId: "", id: book.id }));
      if (indexOnly && revision?.deleted) {
        // A legacy restore can retain edits newer than a book deletion. Its
        // surviving data needs a discoverable scope, using the newer revision.
        const updatedAt = metadata.records.reduce((latest, item) =>
          item.bookId === book.id && !item.deleted ? Math.max(latest, item.updatedAt) : latest, revision.updatedAt);
        if (updatedAt > revision.updatedAt) {
          recoveredBooks.add(book.id);
          records.push({ kind: "book", bookId: "", id: book.id, updatedAt, value: book });
        }
        continue;
      }
      add("book", "", book.id, book, legacyTime(book.createdAt));
    }
    if (scopeBookId === undefined) add("active", "", "active", store.activeBookId);
    for (const book of store.data) {
      for (const entry of book.entries) add("entry", book.bookId, entry.id, entry, legacyTime(entry.updatedAt));
      for (const account of book.accounts) add("account", book.bookId, account.id, account);
      for (const receipt of book.receipts) add("receipt", book.bookId, receipt.id, receipt, legacyTime(receipt.createdAt));
      for (const event of book.receiptEvents) records.push({ kind: "receiptEvent", bookId: book.bookId, id: event.id, updatedAt: clampStamp(Date.parse(event.at), MAX_TIME), value: event });
      for (const draft of book.drafts) {
        if ("imageDataUrl" in draft) {
          const { imageDataUrl, ...rest } = draft;
          const { bytes, mime } = dataUrlToBytes(imageData(imageDataUrl));
          add("draft", book.bookId, draft.id, { ...rest, imagePart: await cachePart(bytes), imageMime: mime, imageSize: bytes.length }, legacyTime(draft.updatedAt));
        } else add("draft", book.bookId, draft.id, draft, legacyTime(draft.updatedAt));
      }
      if (book.issuer !== null) add("issuer", book.bookId, "issuer", book.issuer);
    }
    const tombstones = metadata.records.filter(record => record.deleted && (!indexOnly || record.bookId === "")
      && (scopeBookId === undefined || record.bookId === scopeBookId) && (record.kind !== "book" || !recoveredBooks.has(record.id)))
      .map(({ kind, bookId, id, updatedAt }) => ({ kind, bookId, id, deletedAt: updatedAt }));
    if (localStorage.getItem(METADATA_KEY) !== token) continue;
    return { state: parseState({ v: 1, records, tombstones }, MAX_TIME), token, revisions: metadata.records, baseline: metadata.baseline };
  }
  throw new Error("Books changed while preparing the vault state");
}

export function materializeVaultRecords(state: VaultState, local: VaultState): { data: VaultStoreData; revisions: Revision[] } {
  const books: Book[] = [];
  let activeBookId = "";
  const byId = new Map<string, VaultStoreBook>();
  const bookData = (bookId: string) => {
    let data = byId.get(bookId);
    if (!data) {
      data = { bookId, entries: [], accounts: [], receipts: [], receiptEvents: [], issuer: null, drafts: [] };
      byId.set(bookId, data);
    }
    return data;
  };
  const revisions: Revision[] = state.records.filter(record => record.kind !== "receiptEvent").map(({ kind, bookId, id, updatedAt }) => ({ kind, bookId, id, updatedAt, deleted: false }));
  revisions.push(...state.tombstones.map(({ kind, bookId, id, deletedAt }) => ({ kind, bookId, id, updatedAt: deletedAt, deleted: true })));
  const previousBooks = new Map(local.records.filter(record => record.kind === "book").map(record => [record.id, record.value as VaultBook]));
  for (const record of state.records) {
    switch (record.kind) {
      case "book": {
        const value = record.value as VaultBook;
        const previous = previousBooks.get(value.id);
        const replacesPlaceholder = value.id === DEFAULT_BOOK_ID && previous && !previous.shared && value.createdAt !== previous.createdAt
          && !local.records.some(item => item.bookId === value.id || (item.kind === "book" && item.id === value.id && item.updatedAt > 0));
        const moved = previous?.roomId && state.records.some(r => r.kind === "book" && r.id !== value.id && (r.value as Book).roomId === previous.roomId);
        const roomId = value.roomId ?? (replacesPlaceholder || moved ? undefined : previous?.roomId) ?? newBookRoom();
        books.push({ ...value, roomId, shared: value.shared ?? (previous?.roomId === roomId && previous.shared === true) });
        break;
      }
      case "active": activeBookId = record.value as string; break;
      case "entry": bookData(record.bookId).entries.push(record.value as JournalEntry); break;
      case "account": bookData(record.bookId).accounts.push(record.value as Account); break;
      case "receipt": bookData(record.bookId).receipts.push(record.value as IssuedReceipt); break;
      case "receiptEvent": bookData(record.bookId).receiptEvents.push(record.value as ReceiptEvent); break;
      case "draft": bookData(record.bookId).drafts.push(record.value as ReceiptDraft | VaultDraft); break;
      case "issuer": bookData(record.bookId).issuer = record.value as string; break;
    }
  }
  // Materialize registry entries for surviving contents without discarding
  // the deleted book's tombstone or reviving its older contents.
  for (const bookId of byId.keys()) {
    if (books.some(book => book.id === bookId)) continue;
    const previous = previousBooks.get(bookId);
    const book = previous ?? { id: bookId, name: bookId, kind: "household", createdAt: new Date(0).toISOString() } satisfies VaultBook;
    books.push({ ...book, roomId: previous?.roomId ?? newBookRoom(), shared: previous?.shared ?? false });
  }
  if (!books.length) {
    let fallback = "vault-recovered", suffix = 0;
    const used = new Set(revisions.filter(record => record.kind === "book").map(record => record.id));
    while (used.has(fallback)) fallback = `vault-recovered-${++suffix}`;
    books.push({ id: fallback, name: "家計", kind: "household", createdAt: new Date(0).toISOString(), roomId: newBookRoom(), shared: false });
    revisions.push({ kind: "book", bookId: "", id: fallback, updatedAt: 0, deleted: false });
  }
  if (!books.some(book => book.id === activeBookId)) {
    activeBookId = books[0].id;
    const index = revisions.findIndex(record => record.kind === "active");
    const updatedAt = index >= 0 ? revisions[index].updatedAt : 0;
    if (index >= 0) revisions.splice(index, 1);
    revisions.push({ kind: "active", bookId: "", id: "active", updatedAt, deleted: false });
  }
  return { data: { books, activeBookId, data: [...byId.values()] }, revisions };
}

// The full-data adapter is retained for importing v1 checkpoints.
export function createVaultAdapter(merge = mergeVaultRecords): VaultAdapter<VaultState> {
  try { initializeMetadata(); } catch { /* Snapshot retries initialization before any merge. */ }
  return {
    app: VAULT_APP,
    schema: LEGACY_VAULT_SCHEMA,
    async snapshot() { return (await collectVaultRecords({ prune: true })).state; },
    parse: value => parseVaultState(value),
    merge,
    async apply(next) {
      const remote = parseVaultState(next);
      for (let attempt = 0; attempt < 10; attempt++) {
        const current = await collectVaultRecords();
        const merged = merge(current.state, remote);
        const prepared = materializeVaultRecords(merged, current.state);
        const commit = await prepareVaultStore(prepared.data, prepared.revisions, current.revisions);
        if (localStorage.getItem(METADATA_KEY) !== current.token) continue;
        commit();
        return;
      }
      throw new Error("Books changed while restoring the vault state");
    },
    subscribe: subscribeVaultChanges,
    parts: createVaultImageParts(),
  };
}
