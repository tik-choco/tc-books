import type { Account, Book, IssuedReceipt, JournalEntry, JournalLine, ReceiptDraft, ReceiptDraftForm } from "../../types";
import { prepareVaultStore, readVaultStore, subscribeVaultChanges } from "../store";
import type { VaultStoreBook, VaultStoreData } from "../store";
import { FUTURE_WINDOW, MAX_TIME, METADATA_KEY, initializeMetadata, recordKey, TOMBSTONE_AGE, writeMetadata } from "./metadata";
import type { RecordId, RecordKind, Revision } from "./metadata";
import type { VaultAdapter } from "./types";
import { cachePart, MAX_PART_BYTES, readPart, writePart } from "./parts";
import type { ImagePart } from "./parts";
import { dataUrlToBytes } from "../image";

export type VaultDraft = Omit<ReceiptDraft, "imageDataUrl"> & ImagePart;
type VaultValue = Book | JournalEntry | Account | IssuedReceipt | ReceiptDraft | VaultDraft | string;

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

const MAX_RECORDS = 100000;
const MAX_STATE_BYTES = 120 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TEXT = 65536;
const KINDS: RecordKind[] = ["book", "active", "entry", "account", "issuer", "receipt", "draft"];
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

function timestamp(value: unknown, ceiling: number): string {
  const result = string(value, 128);
  integer(Date.parse(result), 0, ceiling);
  return result;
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

function parseValue(kind: RecordKind, value: unknown, recordId: string, ceiling: number): VaultValue {
  if (kind === "active") return id(value);
  if (kind === "issuer") return string(value);
  if (kind === "book") {
    const o = object(value, ["id", "name", "kind", "createdAt"]);
    const result: Book = { id: id(o.id), name: string(o.name), kind: oneOf(o.kind, ["household", "circle", "business"]), createdAt: timestamp(o.createdAt, ceiling) };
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
    const result: JournalEntry = { id: id(o.id), date: string(o.date, 128), description: string(o.description), lines, source: oneOf(o.source, ["manual", "quick", "ocr", "receipt"]), createdAt: timestamp(o.createdAt, ceiling), updatedAt: timestamp(o.updatedAt, ceiling) };
    if (Object.hasOwn(o, "memo")) result.memo = string(o.memo);
    if (result.id !== recordId) return fail();
    return result;
  }
  if (kind === "receipt") {
    const o = object(value, ["id", "issueNo", "amount", "payerName", "issueDate", "note", "issuerName", "createdAt"], ["journalEntryId"]);
    const result: IssuedReceipt = { id: id(o.id), issueNo: integer(o.issueNo, 1), amount: integer(o.amount, -Number.MAX_SAFE_INTEGER), payerName: string(o.payerName), issueDate: string(o.issueDate, 128), note: string(o.note), issuerName: string(o.issuerName), createdAt: timestamp(o.createdAt, ceiling) };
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
  const base = { id: id(o.id), stage: oneOf(o.stage, ["preview", "result"] as const), imageName: string(o.imageName), form, createdAt: timestamp(o.createdAt, ceiling), updatedAt: timestamp(o.updatedAt, ceiling) };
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

function compareIds(a: RecordId, b: RecordId): number {
  const left = recordKey(a), right = recordKey(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

function parseState(value: unknown, ceiling: number): VaultState {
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
  const records = root.records.map(value => {
    const o = object(value, ["kind", "bookId", "id", "updatedAt", "value"]);
    const key = parseId(o);
    const record: VaultRecord = { ...key, updatedAt: integer(o.updatedAt, 0, ceiling), value: parseValue(key.kind, o.value, key.id, ceiling) };
    add(record);
    return record;
  }).sort(compareIds);
  const tombstones = root.tombstones.map(value => {
    const o = object(value, ["kind", "bookId", "id", "deletedAt"]);
    const record: VaultTombstone = { ...parseId(o), deletedAt: integer(o.deletedAt, 0, ceiling) };
    add(record);
    return record;
  }).sort(compareIds);
  return { v: 1, records, tombstones };
}

function parse(value: unknown): VaultState {
  return parseState(value, Date.now() + FUTURE_WINDOW);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map(key => `${JSON.stringify(key)}:${canonical(o[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function merge(local: VaultState, remote: VaultState): VaultState {
  const winners = new Map<string, { time: number; deleted: boolean; item: VaultRecord | VaultTombstone }>();
  for (const state of [parseState(local, MAX_TIME), parseState(remote, MAX_TIME)]) {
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

async function collect(prune = false): Promise<{ state: VaultState; token: string | null; revisions: Revision[] }> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const token = localStorage.getItem(METADATA_KEY);
    const metadata = initializeMetadata();
    const retained = metadata.records.filter(record => !record.deleted || record.updatedAt >= Date.now() - TOMBSTONE_AGE);
    if (prune && retained.length !== metadata.records.length) {
      writeMetadata(retained, "restore");
      continue;
    }
    const store = await readVaultStore(metadata.records.map(record => record.bookId).filter(Boolean));
    if (localStorage.getItem(METADATA_KEY) !== token) continue;
    const revisions = new Map(metadata.records.map(record => [recordKey(record), record]));
    const records: VaultRecord[] = [];
    const add = (kind: RecordKind, bookId: string, recordId: string, value: VaultValue, fallback = 0) => {
      const key = { kind, bookId, id: recordId };
      const revision = revisions.get(recordKey(key));
      if (!revision?.deleted) records.push({ ...key, updatedAt: revision?.updatedAt ?? Math.max(metadata.baseline, fallback), value });
    };
    for (const book of store.books) add("book", "", book.id, book, legacyTime(book.createdAt));
    add("active", "", "active", store.activeBookId);
    for (const book of store.data) {
      for (const entry of book.entries) add("entry", book.bookId, entry.id, entry, legacyTime(entry.updatedAt));
      for (const account of book.accounts) add("account", book.bookId, account.id, account);
      for (const receipt of book.receipts) add("receipt", book.bookId, receipt.id, receipt, legacyTime(receipt.createdAt));
      for (const draft of book.drafts) {
        if ("imageDataUrl" in draft) {
          const { imageDataUrl, ...rest } = draft;
          const { bytes, mime } = dataUrlToBytes(imageData(imageDataUrl));
          add("draft", book.bookId, draft.id, { ...rest, imagePart: await cachePart(bytes), imageMime: mime, imageSize: bytes.length }, legacyTime(draft.updatedAt));
        } else add("draft", book.bookId, draft.id, draft, legacyTime(draft.updatedAt));
      }
      if (book.issuer !== null) add("issuer", book.bookId, "issuer", book.issuer);
    }
    const tombstones = metadata.records.filter(record => record.deleted).map(({ kind, bookId, id, updatedAt }) => ({ kind, bookId, id, deletedAt: updatedAt }));
    if (localStorage.getItem(METADATA_KEY) !== token) continue;
    return { state: parseState({ v: 1, records, tombstones }, MAX_TIME), token, revisions: metadata.records };
  }
  throw new Error("Books changed while preparing the vault state");
}

function storeData(state: VaultState, local: VaultState): { data: VaultStoreData; revisions: Revision[] } {
  const books: Book[] = [];
  let activeBookId = "";
  const byId = new Map<string, VaultStoreBook>();
  const bookData = (bookId: string) => {
    let data = byId.get(bookId);
    if (!data) {
      data = { bookId, entries: [], accounts: [], receipts: [], issuer: null, drafts: [] };
      byId.set(bookId, data);
    }
    return data;
  };
  const revisions: Revision[] = state.records.map(({ kind, bookId, id, updatedAt }) => ({ kind, bookId, id, updatedAt, deleted: false }));
  revisions.push(...state.tombstones.map(({ kind, bookId, id, deletedAt }) => ({ kind, bookId, id, updatedAt: deletedAt, deleted: true })));
  for (const record of state.records) {
    switch (record.kind) {
      case "book": books.push(record.value as Book); break;
      case "active": activeBookId = record.value as string; break;
      case "entry": bookData(record.bookId).entries.push(record.value as JournalEntry); break;
      case "account": bookData(record.bookId).accounts.push(record.value as Account); break;
      case "receipt": bookData(record.bookId).receipts.push(record.value as IssuedReceipt); break;
      case "draft": bookData(record.bookId).drafts.push(record.value as ReceiptDraft | VaultDraft); break;
      case "issuer": bookData(record.bookId).issuer = record.value as string; break;
    }
  }
  // Materialize registry entries for surviving contents without discarding
  // the deleted book's tombstone or reviving its older contents.
  for (const bookId of byId.keys()) {
    if (books.some(book => book.id === bookId)) continue;
    const previous = local.records.find(record => record.kind === "book" && record.id === bookId);
    books.push(previous ? previous.value as Book : { id: bookId, name: bookId, kind: "household", createdAt: new Date(0).toISOString() });
  }
  if (!books.length) {
    let fallback = "vault-recovered", suffix = 0;
    const used = new Set(revisions.filter(record => record.kind === "book").map(record => record.id));
    while (used.has(fallback)) fallback = `vault-recovered-${++suffix}`;
    books.push({ id: fallback, name: "家計", kind: "household", createdAt: new Date(0).toISOString() });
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

export function createVaultAdapter(): VaultAdapter<VaultState> {
  try { initializeMetadata(); } catch { /* Snapshot retries initialization before any merge. */ }
  return {
    app: "tc-books",
    schema: "tc-books/vault/1",
    async snapshot() { return (await collect(true)).state; },
    parse,
    merge,
    async apply(next) {
      const remote = parse(next);
      for (let attempt = 0; attempt < 10; attempt++) {
        const current = await collect();
        const merged = merge(current.state, remote);
        const prepared = storeData(merged, current.state);
        const commit = await prepareVaultStore(prepared.data, prepared.revisions, current.revisions);
        if (localStorage.getItem(METADATA_KEY) !== current.token) continue;
        commit();
        return;
      }
      throw new Error("Books changed while restoring the vault state");
    },
    subscribe: subscribeVaultChanges,
    parts: {
      list(state) {
        const parts = new Map<string, number>();
        for (const record of state.records) {
          if (record.kind === "draft" && typeof record.value === "object" && "imagePart" in record.value) parts.set(record.value.imagePart, record.value.imageSize);
        }
        return [...parts].map(([id, size]) => ({ id, size }));
      },
      read: readPart,
      has: async id => await readPart(id) !== null,
      write: writePart,
      maxBytes: MAX_PART_BYTES,
    },
  };
}
