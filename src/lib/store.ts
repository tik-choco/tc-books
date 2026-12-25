// localStorage persistence + change notification for journal entries and
// custom accounts. Defensive parsing throughout: malformed/foreign data in
// localStorage must never throw, it just falls back to an empty collection
// (same style as tc-news's src/lib/articleStore.ts).
//
// Multi-book: every domain key (journal/accounts/receipt-drafts) is
// namespaced per book id (`<legacy-key>:<bookId>`). A small registry key
// (BOOKS_KEY) tracks the list of books plus which one is active; all public
// read/write functions below resolve to the *active* book's namespaced keys
// so existing callers (views) keep working unmodified. See ensureRegistry()
// for the legacy (pre-multi-book) migration.
//
// Receipt draft images: the on-disk (localStorage) representation of a
// ReceiptDraft never inlines the image data URL — it holds an `imageCid`
// (+`imageMime`) pointing at bytes uploaded via mistClient's storage_add
// (OPFS-backed, same-origin). Inline `imageDataUrl` is only read as a legacy
// dual-read fallback for drafts written before this change; readDraftsRaw()
// migrates any it finds to imageCid on first read (see uploadDraftImage/
// hydrateDraft below). The *in-memory* ReceiptDraft type (types.ts) that
// loadReceiptDrafts()/upsertReceiptDraft() expose to callers always carries a
// resolved imageDataUrl — callers (ReceiptImport.tsx) are unaware of the CID
// indirection.

import type { Account, AccountType, Book, BookKind, BooksBundle, IssuedReceipt, JournalEntry, JournalLine, MultiBookBundle, ReceiptDraft, ReceiptDraftForm } from "../types";
import { bytesToDataUrl, dataUrlToBytes } from "./image";
import { storageAdd, storageGet } from "./mistClient";
import { importEvent, isForked, linkedEntries, logHeads, logPrefix, mergeEvents, newLogId, parseReceiptEvent, sameTransaction } from "./receiptLog";
import type { ReceiptEvent, ReceiptHeads } from "./receiptLog";
import { newBookRoom, validBookRoom } from "./bookRoom";
import { nowIso } from "./journal";
import { mergeBook, parseBundle } from "./bundle";
import { FUTURE_WINDOW, METADATA_KEY, readMetadata, recordChanges, recordKey, writeMetadata } from "./vault/metadata";
import type { RecordKind, Revision } from "./vault/metadata";
import { cachePart, MAX_PART_BYTES, partId, readPart, VAULT_PART_PREFIX } from "./vault/parts";
import { advanceHandoff, beginMigration, INDEX_META_KEY, newerHint, readIndexMetadata, revokedBookRooms, sameSetting, scopeInfo, scopeSetting, writeIndexMetadata, type IndexMetadata, type ScopeInfo, type ScopeSetting } from "./vault/indexMetadata";
import type { IndexRecord } from "./vault/indexRecords";
import type { ImagePart } from "./vault/parts";
import type { ScopeConfig } from "@tik-choco/mistvault";

// Legacy (pre-multi-book) unsuffixed keys. Still used as the *prefix* for the
// namespaced per-book keys (`${LEGACY_ENTRIES_KEY}:${bookId}`) so
// subscribeBooks' storage-event prefix filter keeps working for both.
const LEGACY_ENTRIES_KEY = "tc-books:journal-v1";
const LEGACY_ACCOUNTS_KEY = "tc-books:accounts-v1";
const LEGACY_DRAFTS_KEY = "tc-books:receipt-drafts-v1";
const MCP_JOURNAL_HISTORY_PREFIX = "tc-books:mcp-journal-history-v1:";
/** Versions of entries that a change from another device replaced or deleted (see ReplacedEntry). */
const REPLACED_ENTRIES_PREFIX = "tc-books:journal-replaced-v1:";
const BOOKS_KEY = "tc-books:books-v1";
const CHANGE_EVENT = "tc-books-data-changed";

// 領収書発行 (receipt issuance). No legacy unsuffixed data ever existed for
// these, so they are not part of migrateLegacyDataIfPresent.
const ISSUED_RECEIPTS_KEY = "tc-books:issued-receipts-v1";
const RECEIPT_ISSUER_KEY = "tc-books:receipt-issuer-v1";
// The receipt log (receiptLog.ts) replaced ISSUED_RECEIPTS_KEY, which is now only read, to import its receipts.
const RECEIPT_EVENTS_KEY = "tc-books:receipt-events-v1";
/** The log this device writes to, and the latest event of every log it has seen. */
const RECEIPT_DEVICE_KEY = "tc-books:receipt-device-v1";

export const DEFAULT_BOOK_ID = "default";
const BOOK_KINDS: BookKind[] = ["household", "circle", "business"];

function entriesKey(bookId: string): string {
  return `${LEGACY_ENTRIES_KEY}:${bookId}`;
}
function mcpHistoryKey(book: Book): string {
  return MCP_JOURNAL_HISTORY_PREFIX + JSON.stringify([book.id, book.createdAt]);
}
function replacedEntriesKey(bookId: string): string {
  return REPLACED_ENTRIES_PREFIX + bookId;
}
function accountsKey(bookId: string): string {
  return `${LEGACY_ACCOUNTS_KEY}:${bookId}`;
}
function draftsKey(bookId: string): string {
  return `${LEGACY_DRAFTS_KEY}:${bookId}`;
}
function issuedReceiptsKey(bookId: string): string {
  return `${ISSUED_RECEIPTS_KEY}:${bookId}`;
}
function receiptIssuerKey(bookId: string): string {
  return `${RECEIPT_ISSUER_KEY}:${bookId}`;
}

function receiptEventsKey(bookId: string): string {
  return `${RECEIPT_EVENTS_KEY}:${bookId}`;
}
function receiptDeviceKey(bookId: string): string {
  return `${RECEIPT_DEVICE_KEY}:${bookId}`;
}

const MAX_DRAFTS = 10;
const RECEIPT_DRAFT_STAGES = ["preview", "result"];
const RECEIPT_DRAFT_FORM_FIELDS = ["date", "vendor", "amount", "categoryId", "methodId", "memo"] as const;

const ACCOUNT_TYPES: AccountType[] = ["asset", "liability", "equity", "revenue", "expense"];
const ENTRY_SOURCES = ["manual", "quick", "ocr", "receipt"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function sanitizeJournalLine(value: unknown): JournalLine | null {
  if (!isRecord(value)) return null;
  const accountId = typeof value.accountId === "string" ? value.accountId : "";
  if (!accountId) return null;
  const debit = typeof value.debit === "number" && Number.isFinite(value.debit) ? Math.trunc(value.debit) : 0;
  const credit = typeof value.credit === "number" && Number.isFinite(value.credit) ? Math.trunc(value.credit) : 0;
  return { accountId, debit: Math.max(0, debit), credit: Math.max(0, credit) };
}

function sanitizeEntry(value: unknown): JournalEntry | null {
  if (!isRecord(value)) return null;
  const id = typeof value.id === "string" ? value.id : "";
  if (!id) return null;
  const date = typeof value.date === "string" ? value.date : "";
  const lines = Array.isArray(value.lines)
    ? value.lines.map(sanitizeJournalLine).filter((l): l is JournalLine => l !== null)
    : [];
  const source = typeof value.source === "string" && ENTRY_SOURCES.includes(value.source) ? (value.source as JournalEntry["source"]) : "manual";
  const now = new Date().toISOString();

  const entry: JournalEntry = {
    id,
    date,
    description: typeof value.description === "string" ? value.description : "",
    lines,
    source,
    createdAt: typeof value.createdAt === "string" ? value.createdAt : now,
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : now,
  };
  if (typeof value.memo === "string") entry.memo = value.memo;
  return entry;
}

function sanitizeAccount(value: unknown): Account | null {
  if (!isRecord(value)) return null;
  const id = typeof value.id === "string" ? value.id : "";
  if (!id) return null;
  const type = typeof value.type === "string" && (ACCOUNT_TYPES as string[]).includes(value.type) ? (value.type as AccountType) : null;
  if (!type) return null;

  const account: Account = {
    id,
    code: typeof value.code === "string" ? value.code : "",
    name: typeof value.name === "string" ? value.name : "",
    type,
  };
  if (typeof value.quickCategory === "boolean") account.quickCategory = value.quickCategory;
  if (typeof value.paymentMethod === "boolean") account.paymentMethod = value.paymentMethod;
  if (typeof value.isCustom === "boolean") account.isCustom = value.isCustom;
  if (typeof value.archived === "boolean") account.archived = value.archived;
  return account;
}

function sanitizeIssuedReceipt(value: unknown): IssuedReceipt | null {
  if (!isRecord(value)) return null;
  const id = typeof value.id === "string" ? value.id : "";
  if (!id) return null;
  const issueNo = typeof value.issueNo === "number" && Number.isFinite(value.issueNo) ? Math.trunc(value.issueNo) : 0;
  if (issueNo < 1) return null;
  const amount = typeof value.amount === "number" && Number.isFinite(value.amount) ? Math.trunc(value.amount) : 0;

  const receipt: IssuedReceipt = {
    id,
    issueNo,
    amount,
    payerName: typeof value.payerName === "string" ? value.payerName : "",
    issueDate: typeof value.issueDate === "string" ? value.issueDate : "",
    note: typeof value.note === "string" ? value.note : "",
    issuerName: typeof value.issuerName === "string" ? value.issuerName : "",
    createdAt: typeof value.createdAt === "string" ? value.createdAt : new Date().toISOString(),
  };
  if (typeof value.journalEntryId === "string" && value.journalEntryId) receipt.journalEntryId = value.journalEntryId;
  return receipt;
}

function sanitizeBook(value: unknown, fallbackRoomId?: string): Book | null {
  if (!isRecord(value)) return null;
  const id = typeof value.id === "string" ? value.id : "";
  if (!id) return null;
  const kind = typeof value.kind === "string" && (BOOK_KINDS as string[]).includes(value.kind) ? (value.kind as BookKind) : "household";
  return {
    id,
    name: typeof value.name === "string" ? value.name : "",
    kind,
    createdAt: typeof value.createdAt === "string" ? value.createdAt : new Date().toISOString(),
    roomId: validBookRoom(value.roomId) ? value.roomId : fallbackRoomId ?? newBookRoom(),
    shared: value.shared === true,
  };
}

function defaultBook(): Book {
  return { id: DEFAULT_BOOK_ID, name: "家計", kind: "household", createdAt: new Date().toISOString(), roomId: newBookRoom(), shared: false };
}

function sanitizeReceiptDraftForm(value: unknown): ReceiptDraftForm | null {
  if (value === null) return null;
  if (!isRecord(value)) return null;
  const form = {} as ReceiptDraftForm;
  for (const field of RECEIPT_DRAFT_FORM_FIELDS) {
    form[field] = typeof value[field] === "string" ? value[field] : "";
  }
  return form;
}

/**
 * localStorage 上の永続化形式。imageDataUrl は旧形式 (画像インライン) との
 * dual-read 用にのみ残る optional フィールド — 新規保存は必ず imageCid
 * (+imageMime) を使う。呼び出し側 (ReceiptImport.tsx) が扱う ReceiptDraft
 * (types.ts) とは別物: そちらは常に解決済みの imageDataUrl を持つ。
 */
interface StoredReceiptDraft {
  id: string;
  stage: ReceiptDraft["stage"];
  imageName: string;
  imageDataUrl?: string;
  imageCid?: string;
  imageMime?: string;
  imagePart?: string;
  imageSize?: number;
  form: ReceiptDraftForm | null;
  createdAt: string;
  updatedAt: string;
}

function sanitizeReceiptDraft(value: unknown): StoredReceiptDraft | null {
  if (!isRecord(value)) return null;
  const id = typeof value.id === "string" ? value.id : "";
  if (!id) return null;
  const imageDataUrl = typeof value.imageDataUrl === "string" && value.imageDataUrl ? value.imageDataUrl : "";
  const imageCid = typeof value.imageCid === "string" && value.imageCid ? value.imageCid : "";
  const imagePart = typeof value.imagePart === "string" && /^f:[a-f0-9]{64}$/.test(value.imagePart) ? value.imagePart : "";
  if (!imageDataUrl && !imageCid && !imagePart) return null;
  const stage = typeof value.stage === "string" && RECEIPT_DRAFT_STAGES.includes(value.stage) ? (value.stage as ReceiptDraft["stage"]) : "preview";
  const form = sanitizeReceiptDraftForm(value.form);
  const now = new Date().toISOString();

  const draft: StoredReceiptDraft = {
    id,
    stage: stage === "result" && form === null ? "preview" : stage,
    imageName: typeof value.imageName === "string" ? value.imageName : "",
    form,
    createdAt: typeof value.createdAt === "string" ? value.createdAt : now,
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : now,
  };
  if (imageDataUrl) draft.imageDataUrl = imageDataUrl;
  if (imageCid) draft.imageCid = imageCid;
  if (imagePart) {
    draft.imagePart = imagePart;
    draft.imageSize = typeof value.imageSize === "number" ? value.imageSize : 0;
  }
  if (typeof value.imageMime === "string" && value.imageMime) draft.imageMime = value.imageMime;
  return draft;
}

function readEntriesRaw(bookId: string): JournalEntry[] {
  try {
    const raw = localStorage.getItem(entriesKey(bookId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.entries)) return [];
    return parsed.entries.map(sanitizeEntry).filter((e): e is JournalEntry => e !== null);
  } catch {
    return [];
  }
}

function readAccountsRaw(bookId: string): Account[] {
  try {
    const raw = localStorage.getItem(accountsKey(bookId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.accounts)) return [];
    return parsed.accounts.map(sanitizeAccount).filter((a): a is Account => a !== null);
  } catch {
    return [];
  }
}

function readIssuedReceiptsRaw(bookId: string): IssuedReceipt[] {
  try {
    const raw = localStorage.getItem(issuedReceiptsKey(bookId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.receipts)) return [];
    return parsed.receipts.map(sanitizeIssuedReceipt).filter((r): r is IssuedReceipt => r !== null);
  } catch {
    return [];
  }
}

/** The stored events. `damaged` ones no longer match their id; they are kept as evidence and never written over. */
function readReceiptEventsRaw(bookId: string): { events: ReceiptEvent[]; damaged: unknown[] } {
  const raw = localStorage.getItem(receiptEventsKey(bookId));
  if (raw === null) return { events: [], damaged: [] };
  let list: unknown[];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.events)) throw new Error("Invalid receipt log");
    list = parsed.events;
  } catch {
    return { events: [], damaged: [raw] };
  }
  const events: ReceiptEvent[] = [], damaged: unknown[] = [];
  for (const item of list) {
    const event = parseReceiptEvent(item);
    if (event) events.push(event);
    else damaged.push(item);
  }
  return { events: mergeEvents(events), damaged };
}

interface ReceiptDevice {
  log?: string;
  heads: ReceiptHeads;
}

function readReceiptDevice(bookId: string): ReceiptDevice {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(receiptDeviceKey(bookId)) ?? "null");
    if (!isRecord(parsed)) return { heads: {} };
    const heads = isRecord(parsed.heads) ? Object.entries(parsed.heads).filter((pair): pair is [string, [number, string]] =>
      Array.isArray(pair[1]) && Number.isSafeInteger(pair[1][0]) && typeof pair[1][1] === "string") : [];
    return { heads: Object.fromEntries(heads), ...(typeof parsed.log === "string" && /^[0-9a-f]{32}$/.test(parsed.log) ? { log: parsed.log } : {}) };
  } catch {
    return { heads: {} };
  }
}

/** Adds events to the stored log. Events are never removed, whatever is passed. Call inside withStorageRollback. */
function writeReceiptEvents(bookId: string, added: ReceiptEvent[], log?: string): void {
  const { events, damaged } = readReceiptEventsRaw(bookId);
  const next = mergeEvents(events, added);
  // An intact copy replaces the damaged one.
  const intact = new Set(next.map(event => event.id));
  const evidence = damaged.filter(item => !(isRecord(item) && typeof item.id === "string" && intact.has(item.id)));
  if (next.length > events.length || evidence.length < damaged.length) {
    localStorage.setItem(receiptEventsKey(bookId), JSON.stringify({ v: 1, events: [...next, ...evidence] }));
  }
  const device = readReceiptDevice(bookId);
  const heads = { ...device.heads };
  for (const [id, head] of Object.entries(logHeads(next))) if (head[0] > (heads[id]?.[0] ?? 0)) heads[id] = head;
  const own = log ?? device.log;
  const json = JSON.stringify({ v: 1, ...(own ? { log: own } : {}), heads });
  if (next.length && json !== localStorage.getItem(receiptDeviceKey(bookId))) localStorage.setItem(receiptDeviceKey(bookId), json);
}

function readReceiptIssuerNameRaw(bookId: string): string {
  try {
    const raw = localStorage.getItem(receiptIssuerKey(bookId));
    if (!raw) return "";
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || typeof parsed.name !== "string") return "";
    return parsed.name;
  } catch {
    return "";
  }
}

function readDraftsRawSync(bookId: string): StoredReceiptDraft[] {
  try {
    const raw = localStorage.getItem(draftsKey(bookId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.drafts)) return [];
    return parsed.drafts.map(sanitizeReceiptDraft).filter((d): d is StoredReceiptDraft => d !== null);
  } catch {
    return [];
  }
}

// Memoizes in-flight/completed storage_add uploads by data URL content so
// that re-persisting a draft whose image hasn't changed (e.g. every debounced
// form-field save) doesn't re-upload the same bytes each time. Content is
// content-addressed anyway (same bytes -> same CID) so this is purely a perf
// optimization, never a correctness concern; it's an in-memory cache only
// (nothing persisted), so it can't grow across page loads.
const draftImageUploadCache = new Map<string, Promise<{ cid: string; mime: string }>>();

function uploadDraftImage(dataUrl: string): Promise<{ cid: string; mime: string }> {
  let pending = draftImageUploadCache.get(dataUrl);
  if (!pending) {
    pending = (async () => {
      const { bytes, mime } = dataUrlToBytes(dataUrl);
      const cid = await storageAdd(bytes);
      return { cid, mime };
    })();
    draftImageUploadCache.set(dataUrl, pending);
  }
  return pending;
}

/**
 * One-time migration: any stored draft still holding an inline imageDataUrl
 * (pre-CID format) gets its image uploaded via storage_add and rewritten to
 * imageCid/imageMime. Never throws; a draft whose upload fails is left in its
 * original (still fully readable via dual-read) inline form so no data is
 * lost. Returns the migrated array and persists it if anything changed.
 */
async function readDraftsRaw(bookId: string): Promise<StoredReceiptDraft[]> {
  const drafts = readDraftsRawSync(bookId);
  const migrated = new Map<string, { before: StoredReceiptDraft; after: StoredReceiptDraft }>();
  await Promise.all(
    drafts.map(async (draft) => {
      if (!draft.imageDataUrl || draft.imageCid) return;
      try {
        const { cid, mime } = await uploadDraftImage(draft.imageDataUrl);
        const after: StoredReceiptDraft = { ...draft, imageCid: cid, imageMime: mime };
        delete after.imageDataUrl;
        migrated.set(draft.id, { before: draft, after });
      } catch (error) {
        console.warn(`tc-books: failed to migrate receipt draft image ${draft.id}`, error);
      }
    }),
  );
  // Uploads may overlap a restore, edit or deletion. Check and write the
  // latest collection synchronously, replacing only unchanged drafts.
  const current = readDraftsRawSync(bookId);
  let changed = false;
  const next = current.map(draft => {
    const migration = migrated.get(draft.id);
    if (!migration || JSON.stringify(draft) !== JSON.stringify(migration.before)) return draft;
    changed = true;
    return migration.after;
  });
  if (changed) persistDrafts(bookId, next);
  return readDraftsRawSync(bookId);
}

/** ReceiptDraft (呼び出し側向け・imageDataUrl解決済み) への変換。取得に失敗した場合はnull */
async function hydrateDraft(stored: StoredReceiptDraft): Promise<ReceiptDraft | null> {
  let imageDataUrl = stored.imageDataUrl ?? "";
  if (!imageDataUrl && stored.imagePart) {
    const bytes = await readPart(stored.imagePart);
    if (bytes) imageDataUrl = bytesToDataUrl(bytes, stored.imageMime || "image/jpeg");
  }
  if (!imageDataUrl && stored.imageCid) {
    try {
      const bytes = await storageGet(stored.imageCid);
      if (stored.imagePart) {
        if (bytes.length !== stored.imageSize || bytes.length > MAX_PART_BYTES || await partId(bytes) !== stored.imagePart) return null;
        try { localStorage.setItem(VAULT_PART_PREFIX + stored.imagePart, stored.imageCid); }
        catch { /* The image is still available for this load. */ }
      }
      imageDataUrl = bytesToDataUrl(bytes, stored.imageMime || "image/jpeg");
    } catch (error) {
      console.warn(`tc-books: failed to load receipt draft image ${stored.id}`, error);
      return null;
    }
  }
  if (!imageDataUrl) return null;
  return {
    id: stored.id,
    stage: stored.stage,
    imageName: stored.imageName,
    imageDataUrl,
    form: stored.form,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
  };
}

function notifyChanged(source: "local" | "vault" = "local"): void {
  try {
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: { source } }));
  } catch {
    // window unavailable (non-browser test context without dispatch support)
  }
}

function withStorageRollback(keys: string[], update: () => void): void {
  const previous = new Map([...new Set([...keys, METADATA_KEY])].map(key => [key, localStorage.getItem(key)]));
  try {
    update();
  } catch (error) {
    const retry: Array<[string, string | null]> = [];
    const restore = (key: string, value: string | null) => {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    };
    for (const [key, value] of [...previous].reverse()) {
      try {
        restore(key, value);
      } catch { retry.push([key, value]); }
    }
    for (const [key, value] of retry) {
      try { restore(key, value); } catch { /* Preserve the original error after retrying every key. */ }
    }
    throw error;
  }
}

/**
 * `entry` is the added entry, the new version for an update, or the removed
 * entry for a delete. `previous` is the version before an update.
 */
export interface McpJournalChange {
  tool: "add_journal_entry" | "update_journal_entry" | "delete_journal_entry";
  entry: JournalEntry;
  previous?: JournalEntry;
  at?: string;
  undoneAt?: string;
}

const MCP_JOURNAL_TOOLS: readonly string[] = ["add_journal_entry", "update_journal_entry", "delete_journal_entry"];

function readMcpJournalHistory(key: string): McpJournalChange[] {
  const raw = localStorage.getItem(key);
  if (raw === null) return [];
  const history: unknown = JSON.parse(raw);
  if (!Array.isArray(history)) throw new Error("Invalid journal operation history");
  return history.map((change): McpJournalChange => {
    const entry = sanitizeEntry(change?.entry);
    const previous = change?.previous === undefined ? undefined : sanitizeEntry(change.previous);
    if (!MCP_JOURNAL_TOOLS.includes(change?.tool) || !entry) throw new Error("Invalid journal operation");
    if (change.tool === "update_journal_entry" && !previous) throw new Error("Invalid journal operation");
    return {
      tool: change.tool,
      entry,
      ...(previous ? { previous } : {}),
      at: typeof change.at === "string" ? change.at : undefined,
      undoneAt: typeof change.undoneAt === "string" ? change.undoneAt : undefined,
    };
  });
}

function canUndoMcpChange(change: McpJournalChange, current: JournalEntry | undefined): boolean {
  if (change.undoneAt) return false;
  if (change.tool === "delete_journal_entry") return !current;
  return !!current && JSON.stringify(current) === JSON.stringify(change.entry);
}

export function loadMcpJournalHistory(book: Book) {
  const history = readMcpJournalHistory(mcpHistoryKey(book));
  if (!history.length) return [];
  const entries = new Map(readEntriesRaw(book.id).map(entry => [entry.id, entry]));
  return history.map((change, index) => ({ ...change, index, canUndo: canUndoMcpChange(change, entries.get(change.entry.id)) })).reverse();
}

/**
 * An entry as it was before a synced change replaced or deleted it. Syncing keeps only the newest version of an
 * entry, so when two devices edit the same one, this is where the other edit survives. The history stays on this
 * device: older versions of the app reject a synced state that has a record kind they do not know.
 */
export interface ReplacedEntry {
  entry: JournalEntry;
  /** When this device received the change. */
  at: string;
}

const MAX_REPLACED_ENTRIES = 1000;
const MAX_REPLACED_CHARS = 512 * 1024;

function readReplacedEntries(bookId: string): ReplacedEntry[] {
  try {
    const items: unknown = JSON.parse(localStorage.getItem(replacedEntriesKey(bookId)) ?? "[]");
    if (!Array.isArray(items)) return [];
    return items.flatMap(item => {
      const entry = sanitizeEntry(item?.entry);
      return entry ? [{ entry, at: typeof item.at === "string" ? item.at : "" }] : [];
    });
  } catch {
    return [];
  }
}

/** The entry without its update time. sanitizeEntry fixes the key order, so equal content gives equal text. */
function entryContent(entry: JournalEntry): string {
  return JSON.stringify({ ...sanitizeEntry(entry), updatedAt: "" });
}

/** Oldest first. A version that is already there moves to the end. The oldest ones go when there are too many. */
function addReplacedEntries(items: ReplacedEntry[], added: ReplacedEntry[]): ReplacedEntry[] {
  const byContent = new Map<string, ReplacedEntry>();
  for (const item of [...items, ...added]) {
    const content = entryContent(item.entry);
    byContent.delete(content);
    byContent.set(content, item);
  }
  let chars = 0;
  const newest = [...byContent.values()].slice(-MAX_REPLACED_ENTRIES).reverse();
  const end = newest.findIndex(item => (chars += JSON.stringify(item).length + 1) > MAX_REPLACED_CHARS);
  return (end < 0 ? newest : newest.slice(0, Math.max(1, end))).reverse();
}

function writeReplacedEntries(bookId: string, items: ReplacedEntry[]): void {
  if (items.length) localStorage.setItem(replacedEntriesKey(bookId), JSON.stringify(items));
  else localStorage.removeItem(replacedEntriesKey(bookId));
}

/** Compares the journals before and after a sync wrote them. Call inside withStorageRollback. */
function keepReplacedEntries(books: Book[], before: ReadonlyMap<string, JournalEntry[]>): void {
  const current = ensureRegistry().books;
  const at = nowIso();
  for (const [bookId, entries] of before) {
    // Two local copies of one ledger are combined into one of them.
    const roomId = books.find(book => book.id === bookId)?.roomId;
    const target = current.find(book => book.id === bookId) ?? current.find(book => book.roomId === roomId);
    if (!target) continue; // The whole book was deleted.
    const contents = new Set(readEntriesRaw(target.id).map(entryContent));
    const lost = entries.filter(entry => !contents.has(entryContent(entry))).map(entry => ({ entry, at }));
    const moved = target.id === bookId ? [] : readReplacedEntries(bookId);
    if (lost.length || moved.length) writeReplacedEntries(target.id, addReplacedEntries(moved, [...readReplacedEntries(target.id), ...lost]));
    if (moved.length) writeReplacedEntries(bookId, []);
  }
}

/** Newest first. `deleted` tells whether the entry is no longer in the journal. */
export function loadReplacedEntries(bookId = getActiveBookId()): Array<ReplacedEntry & { deleted: boolean }> {
  const items = readReplacedEntries(bookId);
  if (!items.length) return [];
  const ids = new Set(readEntriesRaw(bookId).map(entry => entry.id));
  return items.map(item => ({ ...item, deleted: !ids.has(item.entry.id) })).reverse();
}

function withoutReplacedEntry(bookId: string, { entry }: ReplacedEntry): ReplacedEntry[] {
  const content = entryContent(entry);
  return readReplacedEntries(bookId).filter(item => entryContent(item.entry) !== content);
}

/** Makes this version the current one, here and on the synced devices. The version it replaces is kept in turn. */
export function restoreReplacedEntry(bookId: string, item: ReplacedEntry): boolean {
  const entries = readEntriesRaw(bookId);
  const current = entries.find(entry => entry.id === item.entry.id);
  const at = nowIso();
  const restored = { ...item.entry, updatedAt: at };
  const rest = withoutReplacedEntry(bookId, item);
  const changes = current && entryContent(current) !== entryContent(restored) ? addReplacedEntries(rest, [{ entry: current, at }]) : rest;
  return persistEntries(bookId, current ? entries.map(entry => entry === current ? restored : entry) : [...entries, restored],
    { key: replacedEntriesKey(bookId), changes });
}

export function dismissReplacedEntry(bookId: string, item: ReplacedEntry): void {
  writeReplacedEntries(bookId, withoutReplacedEntry(bookId, item));
  notifyChanged("vault"); // Nothing to sync: the history is local.
}

/** Receipts and the journal must agree, so an entry of a receipt cannot be deleted or change its date or total. */
function breaksReceipt(bookId: string, before: JournalEntry[], after: JournalEntry[]): boolean {
  const linked = linkedEntries(loadReceiptEvents(bookId));
  if (!linked.size) return false;
  const next = new Map(after.map(entry => [entry.id, entry]));
  return before.some(entry => {
    if (!linked.has(entry.id)) return false;
    const changed = next.get(entry.id);
    return !changed || !sameTransaction(entry, changed);
  });
}

/** The number of the receipt that an entry belongs to, or null. */
export function receiptNoOfEntry(entryId: string, bookId = getActiveBookId()): string | null {
  return linkedEntries(loadReceiptEvents(bookId)).get(entryId) ?? null;
}

function persistEntries(bookId: string, entries: JournalEntry[], history?: { key: string; changes: McpJournalChange[] | ReplacedEntry[] }): boolean {
  try {
    const before = readEntriesRaw(bookId);
    if (breaksReceipt(bookId, before, entries)) return false;
    const keys = [entriesKey(bookId)];
    if (history) keys.push(history.key);
    withStorageRollback(keys, () => {
      if (history) localStorage.setItem(history.key, JSON.stringify(history.changes));
      localStorage.setItem(entriesKey(bookId), JSON.stringify({ v: 1, entries }));
      recordChanges("entry", bookId, before.map(value => ({ id: value.id, value })), entries.map(value => ({ id: value.id, value })));
    });
    notifyChanged();
  } catch (error) {
    console.warn("tc-books: failed to persist journal entries", error);
    return false;
  }
  return true;
}

function persistAccounts(bookId: string, accounts: Account[]): void {
  try {
    const before = readAccountsRaw(bookId);
    withStorageRollback([accountsKey(bookId)], () => {
      localStorage.setItem(accountsKey(bookId), JSON.stringify({ v: 1, accounts }));
      recordChanges("account", bookId, before.map(value => ({ id: value.id, value })), accounts.map(value => ({ id: value.id, value })));
    });
    notifyChanged();
  } catch (error) {
    console.warn("tc-books: failed to persist custom accounts", error);
  }
}

function persistDrafts(bookId: string, drafts: StoredReceiptDraft[]): void {
  try {
    const before = readDraftsRawSync(bookId);
    withStorageRollback([draftsKey(bookId)], () => {
      localStorage.setItem(draftsKey(bookId), JSON.stringify({ v: 1, drafts }));
      recordChanges("draft", bookId, before.map(value => ({ id: value.id, value })), drafts.map(value => ({ id: value.id, value })));
    });
    notifyChanged();
  } catch (error) {
    console.warn("tc-books: failed to persist receipt drafts", error);
  }
}

function persistReceiptIssuerName(bookId: string, name: string): void {
  try {
    const before = safeGetItem(receiptIssuerKey(bookId)) === null ? [] : [{ id: "issuer", value: readReceiptIssuerNameRaw(bookId) }];
    withStorageRollback([receiptIssuerKey(bookId)], () => {
      localStorage.setItem(receiptIssuerKey(bookId), JSON.stringify({ v: 1, name }));
      recordChanges("issuer", bookId, before, [{ id: "issuer", value: name }]);
    });
    notifyChanged();
  } catch (error) {
    console.warn("tc-books: failed to persist receipt issuer name", error);
  }
}

// --- Books registry ----------------------------------------------------
// Tracks the list of books plus which one is active. Lazily created on
// first access (ensureRegistry) with a one-time migration of legacy
// (pre-multi-book) unsuffixed keys into a "default" book's namespaced keys.

interface BooksRegistry {
  v: 1;
  books: Book[];
  activeBookId: string;
}

function safeGetItem(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function persistRegistry(registry: BooksRegistry, track = true): boolean {
  try {
    const raw = safeGetItem(BOOKS_KEY);
    let previous: Partial<BooksRegistry> = {};
    if (raw) {
      try { previous = JSON.parse(raw) as Partial<BooksRegistry>; } catch { /* Reset an invalid registry. */ }
    }
    const roomIds = new Map(registry.books.map(book => [book.id, book.roomId]));
    const oldBooks = Array.isArray(previous?.books)
      ? previous.books.map(value => sanitizeBook(value, roomIds.get(value?.id))).filter((book): book is Book => book !== null)
      : [];
    withStorageRollback([BOOKS_KEY], () => {
      localStorage.setItem(BOOKS_KEY, JSON.stringify(registry));
      if (track) {
        // Revealing an invite does not edit the ledger name or kind.
        const versionedBook = ({ id, name, kind, createdAt, roomId }: Book) => ({ id, value: { id, name, kind, createdAt, roomId } });
        recordChanges("book", "", oldBooks.map(versionedBook), registry.books.map(versionedBook));
        const oldActive = typeof previous?.activeBookId === "string" ? [{ id: "active", value: previous.activeBookId }] : [];
        recordChanges("active", "", oldActive, [{ id: "active", value: registry.activeBookId }]);
      }
    });
    return true;
  } catch (error) {
    console.warn("tc-books: failed to persist books registry", error);
    return false;
  }
}

/**
 * One-shot migration: if legacy unsuffixed data keys exist, copy their raw
 * (unparsed) value verbatim to the given book's namespaced key, then remove
 * the legacy key. Idempotent (no-op once the legacy key is gone) and never
 * throws.
 */
function migrateLegacyDataIfPresent(bookId: string): void {
  const migrations: Array<[string, string]> = [
    [LEGACY_ENTRIES_KEY, entriesKey(bookId)],
    [LEGACY_ACCOUNTS_KEY, accountsKey(bookId)],
    [LEGACY_DRAFTS_KEY, draftsKey(bookId)],
  ];
  for (const [legacyKey, namespacedKey] of migrations) {
    try {
      const raw = localStorage.getItem(legacyKey);
      if (raw === null) continue;
      localStorage.setItem(namespacedKey, raw);
      localStorage.removeItem(legacyKey);
    } catch (error) {
      console.warn(`tc-books: failed to migrate legacy key ${legacyKey}`, error);
    }
  }
}

function createDefaultRegistry(): BooksRegistry {
  const registry: BooksRegistry = { v: 1, books: [defaultBook()], activeBookId: DEFAULT_BOOK_ID };
  migrateLegacyDataIfPresent(DEFAULT_BOOK_ID);
  persistRegistry(registry, false);
  try {
    const records = readMetadata().records.filter(record => record.kind !== "active" && !(record.kind === "book" && record.id === DEFAULT_BOOK_ID));
    records.push({ kind: "book", bookId: "", id: DEFAULT_BOOK_ID, updatedAt: 0, deleted: false });
    records.push({ kind: "active", bookId: "", id: "active", updatedAt: 0, deleted: false });
    writeMetadata(records, "restore");
    const meta = readIndexMetadata();
    scopeInfo(meta, registry.books[0].roomId).joined = false;
    writeIndexMetadata(meta);
  } catch (error) {
    console.warn("tc-books: failed to persist record revisions", error);
  }
  return registry;
}

/**
 * Lazily creates the books registry (migrating legacy data into a "default"
 * book) if it doesn't exist yet or is malformed, and sanitizes it otherwise
 * (empty books -> default book; dangling activeBookId -> first book).
 * Idempotent, never throws. Called at the top of every public read/write
 * function below (directly, or transitively via getActiveBookId()).
 */
function ensureRegistry(): BooksRegistry {
  const raw = safeGetItem(BOOKS_KEY);
  if (!raw) return createDefaultRegistry();

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return createDefaultRegistry();
  }
  if (!isRecord(parsed)) return createDefaultRegistry();

  const rawBooksLen = Array.isArray(parsed.books) ? parsed.books.length : -1;
  const sanitizedBooks = Array.isArray(parsed.books)
    ? parsed.books.map(book => sanitizeBook(book)).filter((b): b is Book => b !== null)
    : [];
  const books = sanitizedBooks.length > 0 ? sanitizedBooks : [defaultBook()];
  const activeBookId =
    typeof parsed.activeBookId === "string" && books.some((b) => b.id === parsed.activeBookId)
      ? parsed.activeBookId
      : books[0].id;

  const sanitized: BooksRegistry = { v: 1, books, activeBookId };
  const repaired = sanitizedBooks.length !== rawBooksLen || !sanitizedBooks.length || activeBookId !== parsed.activeBookId;
  const migrated = Array.isArray(parsed.books) && parsed.books.some(book => isRecord(book) && !validBookRoom(book.roomId));
  if (repaired || migrated) persistRegistry(sanitized, repaired);
  return sanitized;
}

function sortEntries(entries: JournalEntry[]): JournalEntry[] {
  return [...entries].sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    return a.createdAt < b.createdAt ? 1 : -1;
  });
}

/** 日付降順・同日はcreatedAt降順 */
export function loadEntries(bookId = getActiveBookId()): JournalEntry[] {
  return sortEntries(readEntriesRaw(bookId));
}

let requestedPersistentStorage = false;

async function requestPersistentStorage(): Promise<void> {
  if (requestedPersistentStorage) return;
  requestedPersistentStorage = true;

  try {
    const storage = globalThis.navigator?.storage;
    if (storage?.persist && !(await storage.persisted?.())) {
      await storage.persist();
    }
  } catch {
    // A browser storage permission failure must not affect the saved entry.
  }
}

export function upsertEntry(entry: JournalEntry, bookId = getActiveBookId()): boolean {
  const existing = readEntriesRaw(bookId);
  const idx = existing.findIndex((e) => e.id === entry.id);
  if (idx >= 0) {
    existing[idx] = entry;
  } else {
    existing.push(entry);
  }
  const saved = persistEntries(bookId, existing);
  if (saved) void requestPersistentStorage();
  return saved;
}

function appendJournalEntry(bookId: string, entry: JournalEntry, history?: { key: string; changes: McpJournalChange[] }): boolean {
  const existing = readEntriesRaw(bookId);
  if (existing.some(item => item.id === entry.id)) return false;
  const saved = persistEntries(bookId, [...existing, entry], history);
  if (saved) void requestPersistentStorage();
  return saved;
}

export function appendEntry(bookId: string, entry: JournalEntry): boolean {
  return appendJournalEntry(bookId, entry);
}

export function appendMcpEntry(book: Book, entry: JournalEntry): boolean {
  const key = mcpHistoryKey(book);
  const changes = readMcpJournalHistory(key);
  changes.push({ tool: "add_journal_entry", entry, at: nowIso() });
  return appendJournalEntry(book.id, entry, { key, changes });
}

export function updateMcpEntry(book: Book, next: JournalEntry): boolean {
  const key = mcpHistoryKey(book);
  const changes = readMcpJournalHistory(key);
  const entries = readEntriesRaw(book.id);
  const index = entries.findIndex(item => item.id === next.id);
  if (index < 0) return false;
  changes.push({ tool: "update_journal_entry", entry: next, previous: entries[index], at: nowIso() });
  const updated = entries.slice();
  updated[index] = next;
  return persistEntries(book.id, updated, { key, changes });
}

export function deleteMcpEntry(book: Book, entryId: string): boolean {
  const key = mcpHistoryKey(book);
  const changes = readMcpJournalHistory(key);
  const entries = readEntriesRaw(book.id);
  const removed = entries.find(item => item.id === entryId);
  if (!removed) return false;
  changes.push({ tool: "delete_journal_entry", entry: removed, at: nowIso() });
  return persistEntries(book.id, entries.filter(item => item.id !== entryId), { key, changes });
}

/** Undo the change at `index` of the stored history (see loadMcpJournalHistory). */
export function undoMcpChange(book: Book, index: number): boolean {
  const currentBook = loadBooks().find(item => item.id === book.id);
  if (currentBook?.createdAt !== book.createdAt || currentBook.roomId !== book.roomId) return false;
  const key = mcpHistoryKey(book);
  const changes = readMcpJournalHistory(key);
  const change = changes[index];
  if (!change) return false;
  const entries = readEntriesRaw(book.id);
  const current = entries.find(entry => entry.id === change.entry.id);
  if (!canUndoMcpChange(change, current)) return false;
  let restored: JournalEntry[];
  if (change.tool === "add_journal_entry") restored = entries.filter(entry => entry.id !== change.entry.id);
  else if (change.tool === "update_journal_entry") restored = entries.map(entry => entry.id === change.entry.id ? change.previous! : entry);
  else restored = [...entries, change.entry];
  change.undoneAt = nowIso();
  return persistEntries(book.id, restored, { key, changes });
}

export function undoMcpEntry(book: Book, entryId: string): boolean {
  const index = readMcpJournalHistory(mcpHistoryKey(book)).findIndex(item => item.tool === "add_journal_entry" && item.entry.id === entryId);
  return index >= 0 && undoMcpChange(book, index);
}

export function deleteEntry(id: string, bookId = getActiveBookId()): boolean {
  const existing = readEntriesRaw(bookId);
  return persistEntries(bookId, existing.filter((e) => e.id !== id));
}

export function loadCustomAccounts(bookId = getActiveBookId()): Account[] {
  return readAccountsRaw(bookId);
}

export function upsertCustomAccount(account: Account, bookId = getActiveBookId()): void {
  const existing = readAccountsRaw(bookId);
  const idx = existing.findIndex((a) => a.id === account.id);
  if (idx >= 0) {
    existing[idx] = account;
  } else {
    existing.push(account);
  }
  persistAccounts(bookId, existing);
}

export function deleteCustomAccount(id: string): void {
  const bookId = getActiveBookId();
  const existing = readAccountsRaw(bookId);
  persistAccounts(bookId, existing.filter((a) => a.id !== id));
}

function sortDraftsByUpdatedAtDesc<T extends { updatedAt: string }>(drafts: T[]): T[] {
  return [...drafts].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}

/** updatedAt降順。各下書きの画像は(旧形式ならインラインをそのまま、新形式ならstorage_getで)解決済み */
export async function loadReceiptDrafts(): Promise<ReceiptDraft[]> {
  const stored = sortDraftsByUpdatedAtDesc(await readDraftsRaw(getActiveBookId()));
  const hydrated = await Promise.all(stored.map(hydrateDraft));
  return hydrated.filter((d): d is ReceiptDraft => d !== null);
}

/**
 * 画像は毎回 storage_add でCID化してから imageCid(+imageMime) のみ永続化する
 * (imageDataUrlをlocalStorageにインラインで書くことはしない)。アップロードに
 * 失敗した場合は既存の下書きに触れず何もしない (console.warnのみ、データ喪失なし)。
 */
export async function upsertReceiptDraft(draft: ReceiptDraft): Promise<void> {
  const bookId = getActiveBookId();
  let uploaded: { cid: string; mime: string };
  try {
    uploaded = await uploadDraftImage(draft.imageDataUrl);
  } catch (error) {
    console.warn(`tc-books: failed to upload receipt draft image ${draft.id}`, error);
    return;
  }

  const existing = await readDraftsRaw(bookId);
  const stored: StoredReceiptDraft = {
    id: draft.id,
    stage: draft.stage,
    imageName: draft.imageName,
    imageCid: uploaded.cid,
    imageMime: uploaded.mime,
    form: draft.form,
    createdAt: draft.createdAt,
    updatedAt: draft.updatedAt,
  };
  const idx = existing.findIndex((d) => d.id === draft.id);
  if (idx >= 0) {
    const previous = existing[idx];
    if (previous.imageCid === uploaded.cid && previous.imagePart) {
      stored.imagePart = previous.imagePart;
      stored.imageSize = previous.imageSize;
    }
    existing[idx] = stored;
  } else {
    existing.push(stored);
  }
  const capped = sortDraftsByUpdatedAtDesc(existing).slice(0, MAX_DRAFTS);
  persistDrafts(bookId, capped);
}

export async function deleteReceiptDraft(id: string): Promise<void> {
  const bookId = getActiveBookId();
  const existing = await readDraftsRaw(bookId);
  persistDrafts(bookId, existing.filter((d) => d.id !== id));
}

/** Receipts in the format from before the receipt log. Kept so that nothing is lost; read through loadReceiptEvents. */
export function loadLegacyReceipts(bookId = getActiveBookId()): IssuedReceipt[] {
  return readIssuedReceiptsRaw(bookId);
}

/**
 * The receipt log of a book. Receipts in the old format, also ones that arrive
 * later from a device with an older version, are imported on the way.
 */
export function loadReceiptEvents(bookId = getActiveBookId()): ReceiptEvent[] {
  const { events } = readReceiptEventsRaw(bookId);
  const known = new Set(events.map(event => event.id));
  const imports = readIssuedReceiptsRaw(bookId).map(importEvent).filter(event => !known.has(event.id));
  if (!imports.length) return events;
  try {
    withStorageRollback([receiptEventsKey(bookId), receiptDeviceKey(bookId)], () => writeReceiptEvents(bookId, imports));
  } catch (error) {
    // The originals are still in the old format.
    console.warn("tc-books: failed to import issued receipts", error);
  }
  return mergeEvents(events, imports);
}

/** What verifyReceiptLog needs besides the events: damaged records, and the heads this device remembers. */
export function receiptLogEvidence(bookId = getActiveBookId()): { damaged: number; heads: ReceiptHeads } {
  return { damaged: readReceiptEventsRaw(bookId).damaged.length, heads: readReceiptDevice(bookId).heads };
}

function sharesPrefix(events: ReceiptEvent[], log: string): boolean {
  return events.some(event => event.log !== log && logPrefix(event.log) === logPrefix(log));
}

/**
 * The log this device should append to. It starts a new one when continuing the old one could write a position
 * twice: after a copied browser profile, after the log's end was lost, or when another log uses the same number prefix.
 * A log also keeps one signer, so that a removed or replaced signature stands out. When `did` differs (null: signing is
 * not possible now), a new log is started.
 */
export function ownReceiptLog(bookId: string, events: ReceiptEvent[], did: string | null): string {
  const { log, heads } = readReceiptDevice(bookId);
  if (!log || isForked(events, log) || (heads[log]?.[0] ?? 0) > (logHeads(events)[log]?.[0] ?? 0) ||
    sharesPrefix(events, log) || events.some(event => event.log === log && event.seal && event.seal.did !== did)) return newLogId(events);
  return log;
}

/**
 * Appends an event together with its journal entries, all or nothing. Returns false when the log has moved on since
 * `event` was prepared, or its number prefix was taken by a log that arrived meanwhile; prepare it again then. Throws when it cannot be saved.
 */
export function appendReceiptEvent(bookId: string, event: ReceiptEvent, entries: JournalEntry[] = []): boolean {
  if (!ensureRegistry().books.some(book => book.id === bookId)) throw new Error("The book no longer exists");
  if (!parseReceiptEvent(event)) throw new Error("Invalid receipt event");
  const events = loadReceiptEvents(bookId);
  const head = logHeads(events)[event.log];
  if (event.seq !== (head?.[0] ?? 0) + 1 || event.prev !== (head?.[1] ?? null) || event.type === "issue" && sharesPrefix(events, event.log)) return false;
  withStorageRollback([receiptEventsKey(bookId), receiptDeviceKey(bookId), entriesKey(bookId)], () => {
    putReceiptEntries(bookId, entries);
    writeReceiptEvents(bookId, [event], event.log);
  });
  notifyChanged();
  void requestPersistentStorage();
  return true;
}

function putReceiptEntries(bookId: string, entries: JournalEntry[]): void {
  if (!entries.length) return;
  const before = readEntriesRaw(bookId);
  const next = [...new Map([...before, ...entries].map(entry => [entry.id, entry])).values()];
  localStorage.setItem(entriesKey(bookId), JSON.stringify({ v: 1, entries: next }));
  recordChanges("entry", bookId, before.map(value => ({ id: value.id, value })), next.map(value => ({ id: value.id, value })));
}

/** Puts back the entries that journalProblems (receiptLog.ts) found missing or changed. */
export function restoreReceiptEntries(entries: JournalEntry[], bookId = getActiveBookId()): void {
  const updatedAt = nowIso();
  withStorageRollback([entriesKey(bookId)], () => putReceiptEntries(bookId, entries.map(entry => ({ ...entry, updatedAt }))));
  notifyChanged();
}

/** 保存が無ければ "" */
export function loadReceiptIssuerName(): string {
  return readReceiptIssuerNameRaw(getActiveBookId());
}

export function saveReceiptIssuerName(name: string): void {
  persistReceiptIssuerName(getActiveBookId(), name);
}

/** entries/accounts/drafts/レジストリのいずれかの変化でも発火。unsubscribeを返す */
export function subscribeBooks(cb: () => void): () => void {
  function onStorage(event: StorageEvent) {
    if (
      event.key === null ||
      event.key === BOOKS_KEY || event.key === INDEX_META_KEY ||
      event.key.startsWith(LEGACY_ENTRIES_KEY) ||
      event.key.startsWith(MCP_JOURNAL_HISTORY_PREFIX) ||
      event.key.startsWith(REPLACED_ENTRIES_PREFIX) ||
      event.key.startsWith(LEGACY_ACCOUNTS_KEY) ||
      event.key.startsWith(LEGACY_DRAFTS_KEY) ||
      event.key.startsWith(VAULT_PART_PREFIX) ||
      event.key.startsWith(ISSUED_RECEIPTS_KEY) ||
      event.key.startsWith(RECEIPT_EVENTS_KEY) ||
      event.key.startsWith(RECEIPT_ISSUER_KEY)
    ) {
      cb();
    }
  }
  window.addEventListener(CHANGE_EVENT, cb);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, cb);
    window.removeEventListener("storage", onStorage);
  };
}

export function subscribeVaultChanges(cb: () => void): () => void {
  function onLocal(event: Event) {
    if ((event as CustomEvent<{ source?: string }>).detail?.source !== "vault") cb();
  }
  function onStorage(event: StorageEvent) {
    if (event.key !== METADATA_KEY || !event.newValue) return;
    try {
      if (JSON.parse(event.newValue).change === "local") cb();
    } catch { /* Ignore invalid metadata. */ }
  }
  window.addEventListener(CHANGE_EVENT, onLocal);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onLocal);
    window.removeEventListener("storage", onStorage);
  };
}

/** バックアップ用スナップショット (アクティブ帳簿のみ) */
export function loadBooksBundle(): BooksBundle {
  return {
    v: 1,
    entries: loadEntries(),
    customAccounts: loadCustomAccounts(),
    exportedAt: new Date().toISOString(),
  };
}

// --- Multi-book public API ----------------------------------------------

/** レジストリ順の全帳簿一覧 */
export function loadBooks(): Book[] {
  return ensureRegistry().books;
}

export function getActiveBookId(): string {
  return ensureRegistry().activeBookId;
}

export function getActiveBook(): Book {
  const registry = ensureRegistry();
  return registry.books.find((b) => b.id === registry.activeBookId) ?? registry.books[0];
}

/** 未知IDはno-op。変更時はレジストリ保存+変更イベント発火 */
export function setActiveBook(id: string): void {
  const registry = ensureRegistry();
  if (!registry.books.some((b) => b.id === id)) return;
  if (registry.activeBookId === id) return;
  if (persistRegistry({ ...registry, activeBookId: id })) notifyChanged();
}

/** 新規帳簿を作成してレジストリに追加する。アクティブ化はしない (呼び出し側の責務) */
export function createBook(name: string, kind: BookKind): Book {
  const registry = ensureRegistry();
  const book: Book = {
    id: crypto.randomUUID(),
    name,
    kind,
    createdAt: new Date().toISOString(),
    roomId: newBookRoom(),
    shared: false,
  };
  try {
    withStorageRollback([BOOKS_KEY, INDEX_META_KEY], () => {
      if (!persistRegistry({ ...registry, books: [...registry.books, book] })) throw new Error("Failed to create ledger");
      const meta = readIndexMetadata();
      scopeInfo(meta, book.roomId).joined = false;
      writeIndexMetadata(meta);
    });
    notifyChanged();
  } catch (error) { console.warn("tc-books: failed to create ledger", error); }
  return book;
}

// An invite creates an empty local book. Its placeholder metadata has no
// authority in the room until a peer supplies the ledger name and kind.
export const JOINED_BOOK_EPOCH = new Date(0).toISOString();

export function joinBookByRoomId(roomId: string, placeholderName: string, setting?: ScopeSetting): Book | null {
  if (!validBookRoom(roomId)) return null;
  setting = scopeSetting(setting, roomId);
  const registry = ensureRegistry();
  const meta = readIndexMetadata();
  if (revokedBookRooms(meta).has(roomId)) return null;
  const existing = registry.books.find(book => book.roomId === roomId);
  function rememberInvite() {
    const info = scopeInfo(meta, roomId);
    info.joined ??= true;
    if (setting && !info.config) {
      const hint = { ...setting, at: Math.max(Date.now(), (info.setting?.at ?? 0) + 1) };
      if (newerHint(hint, info.setting)) info.setting = hint;
    }
    writeIndexMetadata(meta);
  }
  if (existing) {
    const book = { ...existing, shared: true };
    const books = registry.books.map(item => item.id === book.id ? book : item);
    try {
      withStorageRollback([BOOKS_KEY, INDEX_META_KEY], () => {
        if (setting) rememberInvite();
        if (!persistRegistry({ ...registry, books, activeBookId: book.id })) throw new Error("Failed to join ledger");
      });
    } catch { return null; }
    notifyChanged();
    return book;
  }
  const book: Book = { id: crypto.randomUUID(), name: placeholderName, kind: "household", roomId, shared: true, createdAt: JOINED_BOOK_EPOCH };
  try {
    withStorageRollback([BOOKS_KEY, INDEX_META_KEY], () => {
      rememberInvite();
      if (!persistRegistry({ v: 1, books: [...registry.books, book], activeBookId: book.id })) throw new Error("Failed to join ledger");
      const records = readMetadata().records.map(record =>
        record.kind === "book" && record.id === book.id ? { ...record, updatedAt: 0 } : record,
      );
      writeMetadata(records, "local");
    });
    notifyChanged();
    return book;
  } catch { return null; }
}

export function bookIndexRecord(book: Book, updatedAt: number, info: ScopeInfo | undefined, latestEdit: number | undefined, baseline: number, forBackup = false): IndexRecord {
  const contentAt = Math.max(info?.contentAt ?? 0, latestEdit ?? unversionedContentAt(book.id, baseline));
  const known = contentAt > 0 || !info?.joined || info.contentAt !== undefined || info.checkpoint || info.checkpointSeq;
  const checkpoint = info?.checkpoint;
  const current = info?.config ? { cfg: info.config } : info?.setting && { hint: info.setting };
  const currentCheckpoint = sameSetting(info?.config ?? info?.setting, checkpoint?.cfg ?? checkpoint?.hint) ? checkpoint : undefined;
  return { kind: "book", bookId: "", id: book.id, value: book, updatedAt, ...(known && { contentAt }),
    ...(forBackup ? checkpoint : { ...current, ...(currentCheckpoint && { checkpointSeq: currentCheckpoint.checkpointSeq }),
      ...(currentCheckpoint?.checkpointAt !== undefined && { checkpointAt: currentCheckpoint.checkpointAt }) }) };
}

export function setBookSharing(id: string, shared: boolean, inherited?: ScopeSetting | ScopeConfig): boolean {
  const registry = ensureRegistry();
  const book = registry.books.find(book => book.id === id);
  if (!book) return false;
  if (Boolean(book.shared) === shared) return true;
  if (!shared && readIndexMetadata().scopes.find(s => s.roomId === book.roomId)?.pendingMigration) return false;
  const replacement = { ...book, shared, roomId: shared ? book.roomId : newBookRoom() };
  const books = registry.books.map(item => item.id === id ? replacement : item);
  try {
    withStorageRollback([BOOKS_KEY, INDEX_META_KEY], () => {
      if (!shared) {
        const meta = readIndexMetadata();
        const old = scopeInfo(meta, book.roomId);
        if (inherited && "by" in inherited && inherited.rev > 0 && !old.config) old.config = inherited;
        const next = scopeInfo(meta, replacement.roomId);
        advanceHandoff(next);
        next.joined = false;
        next.pendingPersonalRotationFrom = book.roomId;
        const effective = inherited ?? old.config ?? old.setting;
        if (effective) next.setting = { mode: effective.mode, room: effective.room };
        next.deletion = old.deletion;
        next.contentAt = old.contentAt;
        const { records, baseline } = readMetadata();
        const revision = records.find(r => r.kind === "book" && r.id === id);
        const latestEdit = records.reduce<number | undefined>((last, r) =>
          r.bookId === id && !r.deleted ? Math.max(last ?? 0, r.updatedAt) : last, undefined);
        const updatedAt = revision?.deleted ? Math.max(revision.updatedAt, latestEdit ?? 0)
          : revision?.updatedAt ?? Math.max(baseline, Date.parse(book.createdAt));
        const previous = bookIndexRecord(book, updatedAt, old, latestEdit, baseline, true);
        (meta.pendingRotations ??= []).push({ oldRoomId: book.roomId, newRoomId: replacement.roomId, at: Date.now(), previous });
        writeIndexMetadata(meta);
      }
      if (!persistRegistry({ ...registry, books })) throw new Error("Failed to update sharing");
    });
  } catch { return false; }
  notifyChanged();
  return true;
}

export function renameBook(id: string, name: string): void {
  const registry = ensureRegistry();
  const idx = registry.books.findIndex((b) => b.id === id);
  if (idx < 0) return;
  const books = [...registry.books];
  books[idx] = { ...books[idx], name };
  if (persistRegistry({ ...registry, books })) notifyChanged();
}

/** 未知IDまたは未知kindはno-op */
export function updateBookKind(id: string, kind: BookKind): void {
  const registry = ensureRegistry();
  if (!(BOOK_KINDS as string[]).includes(kind)) return;
  const idx = registry.books.findIndex((b) => b.id === id);
  if (idx < 0) return;
  const books = [...registry.books];
  books[idx] = { ...books[idx], kind };
  if (persistRegistry({ ...registry, books })) notifyChanged();
}

/**
 * 帳簿を削除する。最後の1冊と、発行済み領収書のある帳簿は削除拒否 (no-op + console.warn)。
 * アクティブ帳簿を削除した場合は残りの先頭をアクティブにする。
 */
export function hasIssuedReceipts(id: string): boolean {
  return loadReceiptEvents(id).length > 0 || readReceiptEventsRaw(id).damaged.length > 0;
}

export function deleteBook(id: string): void {
  const registry = ensureRegistry();
  if (registry.books.length <= 1) {
    console.warn("tc-books: refusing to delete the last remaining book");
    return;
  }
  const books = registry.books.filter((b) => b.id !== id);
  if (books.length === registry.books.length) return; // unknown id: no-op
  if (hasIssuedReceipts(id)) {
    console.warn("tc-books: refusing to delete a book with issued receipts");
    return;
  }
  const book = registry.books.find(b => b.id === id)!;
  const roomId = book.roomId;
  if (readIndexMetadata().scopes.find(s => s.roomId === roomId)?.pendingMigration) return;

  const activeBookId = registry.activeBookId === id ? books[0].id : registry.activeBookId;
  const oldEntries = readEntriesRaw(id);
  const oldAccounts = readAccountsRaw(id);
  const oldDrafts = readDraftsRawSync(id);
  const oldIssuer = safeGetItem(receiptIssuerKey(id)) === null ? [] : [{ id: "issuer", value: readReceiptIssuerNameRaw(id) }];
  try {
    const historyKey = mcpHistoryKey(book);
    const keys = [BOOKS_KEY, INDEX_META_KEY, entriesKey(id), accountsKey(id), draftsKey(id), receiptIssuerKey(id), historyKey, replacedEntriesKey(id)];
    withStorageRollback(keys, () => {
      if (!persistRegistry({ v: 1, books, activeBookId })) throw new Error("Failed to update books registry");
      const deletion = readMetadata().records.find(r => r.kind === "book" && r.id === id && r.deleted)!;
      const meta = readIndexMetadata();
      scopeInfo(meta, roomId).deletion = { id, deletedAt: deletion.updatedAt };
      writeIndexMetadata(meta);
      localStorage.removeItem(entriesKey(id));
      localStorage.removeItem(historyKey);
      localStorage.removeItem(replacedEntriesKey(id));
      localStorage.removeItem(accountsKey(id));
      localStorage.removeItem(draftsKey(id));
      localStorage.removeItem(receiptIssuerKey(id));
      recordChanges("entry", id, oldEntries.map(value => ({ id: value.id, value })), []);
      recordChanges("account", id, oldAccounts.map(value => ({ id: value.id, value })), []);
      recordChanges("draft", id, oldDrafts.map(value => ({ id: value.id, value })), []);
      recordChanges("issuer", id, oldIssuer, []);
    });
    notifyChanged();
  } catch (error) {
    console.warn("tc-books: failed to remove deleted book's data", error);
  }
}

/** バックアップ用スナップショット (全帳簿分)。各帳簿のentriesはloadEntriesと同じソート順 */
export function loadMultiBookBundle(): MultiBookBundle {
  const { books } = ensureRegistry();
  return {
    v: 2,
    books: books.map(({ id, name, kind, createdAt }) => ({
      book: { id, name, kind, createdAt },
      entries: sortEntries(readEntriesRaw(id)),
      customAccounts: readAccountsRaw(id),
      ...(hasIssuedReceipts(id) ? { receiptEvents: loadReceiptEvents(id) } : {}),
    })),
    exportedAt: new Date().toISOString(),
  };
}

export interface ImportResult {
  booksCreated: number;
  booksMerged: number;
  entriesAdded: number;
  entriesUpdated: number;
  entriesSkipped: number;
  accountsChanged: number;
  receiptEventsAdded: number;
}

const IMPORT_IDS_KEY = "tc-books:import-ids-v1";

function readImportIds(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(IMPORT_IDS_KEY) ?? "{}");
    if (!isRecord(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((pair): pair is [string, string] => typeof pair[1] === "string"));
  } catch {
    return {};
  }
}

function writeImportIds(ids: Record<string, string>): void {
  try { localStorage.setItem(IMPORT_IDS_KEY, JSON.stringify(ids)); } catch { /* Non-fatal: a repeated import may create another book. */ }
}

/**
 * Merges a backup file (MultiBookBundle v2 or legacy v1) into the local books.
 * Nothing is ever deleted. Which local book receives each imported book:
 *  1. a local book with the same id (the app's own exports and the CLI keep ids);
 *  2. the local book this imported id was created as by an earlier import
 *     (createBook assigns a fresh id, so the map in IMPORT_IDS_KEY makes
 *     importing the same file again idempotent);
 *  3. a local book with the same createdAt and name;
 *  4. otherwise a new book via createBook. Foreign ids / roomIds are never
 *     injected into the registry, since the roomId identifies a shared ledger.
 * The merge uses the LOCAL book's kind. Throws parseBundle's error for a bad file.
 */
export function importMultiBookBundle(raw: unknown): ImportResult {
  const parsedBooks = parseBundle(raw);
  const result: ImportResult = { booksCreated: 0, booksMerged: 0, entriesAdded: 0, entriesUpdated: 0, entriesSkipped: 0, accountsChanged: 0, receiptEventsAdded: 0 };
  const importIds = readImportIds();
  let idsChanged = false;
  for (const parsed of parsedBooks) {
    const locals = ensureRegistry().books;
    const mappedId = importIds[parsed.book.id];
    let local = locals.find(book => book.id === parsed.book.id)
      ?? (mappedId ? locals.find(book => book.id === mappedId) : undefined)
      ?? locals.find(book => book.createdAt === parsed.book.createdAt && book.name === parsed.book.name);
    if (local) {
      result.booksMerged++;
    } else {
      local = createBook(parsed.book.name, parsed.book.kind);
      result.booksCreated++;
    }
    if (local.id !== parsed.book.id && importIds[parsed.book.id] !== local.id) {
      importIds[parsed.book.id] = local.id;
      idsChanged = true;
    }
    if (parsed.receiptEvents?.length) {
      const known = new Set(loadReceiptEvents(local.id).map(event => event.id));
      const added = parsed.receiptEvents.filter(event => !known.has(event.id));
      if (added.length || readReceiptEventsRaw(local.id).damaged.length) {
        const bookId = local.id;
        withStorageRollback([receiptEventsKey(bookId), receiptDeviceKey(bookId)], () => writeReceiptEvents(bookId, added));
        notifyChanged();
      }
      result.receiptEventsAdded += added.length;
    }
    const linked = linkedEntries(loadReceiptEvents(local.id));
    const before = readEntriesRaw(local.id);
    // A backup must not rewrite the entry of a receipt either.
    const own = new Map(before.filter(entry => linked.has(entry.id)).map(entry => [entry.id, entry]));
    const entries = parsed.entries.filter(entry => !own.has(entry.id) || sameTransaction(own.get(entry.id)!, entry));
    result.entriesSkipped += parsed.entries.length - entries.length;
    const merged = mergeBook(local.kind, { entries: before, customAccounts: readAccountsRaw(local.id) }, { ...parsed, entries });
    if (merged.accountsChanged > 0) persistAccounts(local.id, merged.customAccounts);
    if (merged.entriesAdded + merged.entriesUpdated > 0 && !persistEntries(local.id, merged.entries)) {
      if (idsChanged) writeImportIds(importIds);
      throw new Error("The imported entries could not be saved.");
    }
    result.entriesAdded += merged.entriesAdded;
    result.entriesUpdated += merged.entriesUpdated;
    result.entriesSkipped += merged.entriesSkipped;
    result.accountsChanged += merged.accountsChanged;
  }
  if (idsChanged) writeImportIds(importIds);
  return result;
}

export interface VaultStoreBook {
  bookId: string;
  entries: JournalEntry[];
  accounts: Account[];
  receipts: IssuedReceipt[];
  receiptEvents: ReceiptEvent[];
  issuer: string | null;
  drafts: VaultStoreDraft[];
}

export type VaultStoreDraft = ReceiptDraft | (Omit<ReceiptDraft, "imageDataUrl"> & ImagePart);

export interface VaultStoreData {
  books: Book[];
  activeBookId: string;
  data: VaultStoreBook[];
}

// On the first v2 startup an existing installation may have local v1 data
// even before it links or downloads a personal checkpoint.
export function initializeIndexMigration(): void {
  const books = loadBooks();
  const meta = readIndexMetadata();
  if (meta.initialized) return;
  const revisions = readMetadata().records;
  const withChildren = new Set(revisions.map(r => r.bookId).filter(Boolean));
  const rotating = new Set(meta.pendingRotations?.map(edge => edge.newRoomId));
  for (const book of books) {
    if (rotating.has(book.roomId)) continue;
    const keys = [entriesKey(book.id), accountsKey(book.id), draftsKey(book.id), issuedReceiptsKey(book.id), receiptEventsKey(book.id), receiptIssuerKey(book.id)];
    if (withChildren.has(book.id) || keys.some(key => localStorage.getItem(key) !== null)) {
      beginMigration(scopeInfo(meta, book.roomId));
    }
  }
  meta.initialized = true;
  writeIndexMetadata(meta);
}

export function readVaultRegistry(): VaultStoreData {
  const { books, activeBookId } = ensureRegistry();
  return { books, activeBookId, data: [] };
}

export async function readVaultStore(extraBookIds: string[], scopeBookId?: string, strictImages = scopeBookId === undefined): Promise<VaultStoreData> {
  const registry = ensureRegistry();
  const books = scopeBookId === undefined ? registry.books : registry.books.filter(book => book.id === scopeBookId);
  const ids = new Set([...books.map(book => book.id), ...extraBookIds]);
  const captured = [...ids].map(bookId => ({
    bookId,
    entries: readEntriesRaw(bookId),
    accounts: readAccountsRaw(bookId),
    receipts: readIssuedReceiptsRaw(bookId),
    receiptEvents: loadReceiptEvents(bookId),
    issuer: safeGetItem(receiptIssuerKey(bookId)) === null ? null : readReceiptIssuerNameRaw(bookId),
    drafts: readDraftsRawSync(bookId),
  }));
  const images = new Map<string, Promise<Omit<ImagePart, "imageMime"> | null>>();
  const data = await Promise.all(captured.map(async book => {
    const drafts = await Promise.all(book.drafts.map(async draft => {
      if (draft.imagePart) {
        const { id, stage, imageName, form, createdAt, updatedAt } = draft;
        return { id, stage, imageName, form, createdAt, updatedAt, imagePart: draft.imagePart, imageMime: draft.imageMime || "image/jpeg", imageSize: draft.imageSize ?? 0 };
      }
      if (!draft.imageCid || draft.imageDataUrl) return hydrateDraft(draft);
      let pending = images.get(draft.imageCid);
      if (!pending) {
        pending = (async () => {
          try {
            const bytes = await storageGet(draft.imageCid!);
            return { imagePart: await cachePart(bytes), imageSize: bytes.length };
          } catch { return null; }
        })();
        images.set(draft.imageCid, pending);
      }
      const cached = await pending;
      if (!cached) return null;
      const image: ImagePart = { ...cached, imageMime: draft.imageMime || "image/jpeg" };
      // Keep a known reference even if the local image is later evicted.
      // This only changes the storage representation, not its revision.
      try {
        const current = readDraftsRawSync(book.bookId);
        const index = current.findIndex(item => item.id === draft.id);
        if (index >= 0 && JSON.stringify(current[index]) === JSON.stringify(draft)) {
          current[index] = { ...current[index], ...image };
          localStorage.setItem(draftsKey(book.bookId), JSON.stringify({ v: 1, drafts: current }));
        }
      } catch { /* The checkpoint can still use the reference when storage is full. */ }
      const { id, stage, imageName, form, createdAt, updatedAt } = draft;
      return { id, stage, imageName, form, createdAt, updatedAt, ...image };
    }));
    if (strictImages && drafts.some(draft => draft === null)) throw new Error("A receipt draft image could not be read");
    return { ...book, drafts: drafts.filter(draft => draft !== null) as VaultStoreDraft[] };
  }));
  return { books, activeBookId: registry.activeBookId, data };
}

export function draftTimesForBook(bookId: string): Map<string, number> {
  return new Map(readDraftsRawSync(bookId).map(draft => [draft.id, Date.parse(draft.updatedAt) || 0]));
}

// Existing installations can have collections predating per-record revisions.
export function unversionedContentAt(bookId: string, baseline: number): number {
  let latest = 0;
  const ceiling = Date.now() + FUTURE_WINDOW;
  function include(date: string) {
    const stamp = Date.parse(date);
    latest = Math.max(latest, baseline, stamp >= 0 && stamp <= ceiling ? stamp : 0);
  }
  for (const entry of readEntriesRaw(bookId)) include(entry.updatedAt);
  for (const draft of readDraftsRawSync(bookId)) include(draft.updatedAt);
  for (const receipt of readIssuedReceiptsRaw(bookId)) include(receipt.createdAt);
  if (readAccountsRaw(bookId).length || safeGetItem(receiptIssuerKey(bookId)) !== null) latest = Math.max(latest, baseline);
  return latest;
}

export function draftCidsForBook(bookId: string): Map<string, string> {
  const cids = new Map<string, string>();
  for (const draft of readDraftsRawSync(bookId)) {
    if (!draft.imagePart) continue;
    const cid = draft.imageCid ?? safeGetItem(VAULT_PART_PREFIX + draft.imagePart);
    if (cid) cids.set(draft.imagePart, cid);
  }
  for (const event of readReceiptEventsRaw(bookId).events) {
    const part = event.type === "issue" ? event.original?.imagePart : undefined;
    const cid = part && safeGetItem(VAULT_PART_PREFIX + part);
    if (cid) cids.set(part, cid);
  }
  return cids;
}

export function* draftPartCids(part: string): Generator<string> {
  for (const book of loadBooks()) {
    for (const draft of readDraftsRawSync(book.id)) {
      if (draft.imagePart === part && draft.imageCid) yield draft.imageCid;
    }
  }
}

interface VaultStoreScope {
  bookId: string;
  roomId: string;
  cids: ReadonlyMap<string, string>;
  deletedThrough?: number;
  unreadableDrafts: ReadonlySet<string>;
}

export async function prepareVaultStore(
  data: VaultStoreData, revisions: Revision[], expected: Revision[], target?: VaultStoreScope | "index",
  indexChange?: { metadata: IndexMetadata; dataIds: string[]; cids: ReadonlyMap<string, string> },
): Promise<() => void> {
  const indexOnly = target === "index";
  const scope = indexOnly ? undefined : target;
  const prepared = await Promise.all(data.data.map(async book => ({
    ...book,
    drafts: await Promise.all(book.drafts.map(async draft => {
      if ("imagePart" in draft) {
        const imageCid = (scope ?? indexChange)?.cids.get(draft.imagePart);
        return { ...draft, ...(imageCid ? { imageCid } : {}) };
      }
      const decoded = dataUrlToBytes(draft.imageDataUrl);
      const image = { cid: await storageAdd(decoded.bytes), mime: decoded.mime };
      const stored: StoredReceiptDraft = {
        id: draft.id, stage: draft.stage, imageName: draft.imageName,
        imageCid: image.cid, imageMime: image.mime, form: draft.form,
        createdAt: draft.createdAt, updatedAt: draft.updatedAt,
      };
      return stored;
    })),
  })));

  return () => {
    const registry = ensureRegistry();
    if (scope && !registry.books.some(book => book.id === scope.bookId && book.roomId === scope.roomId)) return;
    const ids = indexOnly ? indexChange?.dataIds ?? [] : scope ? [scope.bookId] : [...new Set([
      ...registry.books.map(book => book.id),
      ...readMetadata().records.map(record => record.bookId).filter(Boolean),
      ...prepared.map(book => book.bookId),
    ])];
    const byId = new Map(prepared.map(book => [book.bookId, book]));
    const writes = new Map<string, string | null>();
    writes.set(BOOKS_KEY, JSON.stringify({ v: 1, books: data.books, activeBookId: data.activeBookId }));
    for (const id of ids) {
      const book = byId.get(id);
      writes.set(entriesKey(id), book?.entries.length ? JSON.stringify({ v: 1, entries: book.entries }) : null);
      writes.set(accountsKey(id), book?.accounts.length ? JSON.stringify({ v: 1, accounts: book.accounts }) : null);
      writes.set(issuedReceiptsKey(id), book?.receipts.length ? JSON.stringify({ v: 1, receipts: book.receipts }) : null);
      writes.set(receiptIssuerKey(id), book?.issuer != null ? JSON.stringify({ v: 1, name: book.issuer }) : null);
      writes.set(draftsKey(id), book?.drafts.length ? JSON.stringify({ v: 1, drafts: book.drafts }) : null);
    }
    const expectedById = new Map(expected.map(record => [recordKey(record), record]));
    const incoming = new Map(revisions.map(record => [recordKey(record), record]));
    const changed = (revision: Revision) => JSON.stringify(expectedById.get(recordKey(revision))) !== JSON.stringify(revision);
    const preserve = <T extends { id: string }>(kind: RecordKind, bookId: string, next: T[], current: T[], metadata: Revision[]) => {
      const result = new Map(next.map(value => [value.id, value]));
      for (const revision of metadata) {
        if (revision.kind !== kind || revision.bookId !== bookId || !changed(revision)) continue;
        result.delete(revision.id);
        const value = current.find(item => item.id === revision.id);
        if (!revision.deleted && value) result.set(value.id, value);
      }
      return [...result.values()];
    };
    if (indexChange) writes.set(INDEX_META_KEY, JSON.stringify(indexChange.metadata));
    if (scope?.deletedThrough !== undefined) {
      const meta = readIndexMetadata();
      const info = scopeInfo(meta, scope.roomId);
      if (scope.deletedThrough > (info.deletion?.deletedAt ?? -1)) {
        info.deletion = { id: scope.bookId, deletedAt: scope.deletedThrough };
        writes.set(INDEX_META_KEY, JSON.stringify(meta));
      }
    }
    const order = [...writes].sort(([a, av], [b, bv]) => {
      const delta = (key: string, value: string | null) => (value?.length ?? 0) - (safeGetItem(key)?.length ?? 0);
      return delta(b, bv) - delta(a, av);
    });
    // The receipt log only grows, so it is written apart from the collections that are replaced.
    const logs = ids.filter(id => byId.get(id)?.receiptEvents.length);
    const entriesBefore = new Map(ids.map(id => [id, readEntriesRaw(id)]));
    const replacedKeys = [...new Set([...ids, ...registry.books.map(book => book.id), ...data.books.map(book => book.id)])].map(replacedEntriesKey);
    withStorageRollback([...order.map(([key]) => key), ...replacedKeys, ...logs.flatMap(id => [receiptEventsKey(id), receiptDeviceKey(id)])], () => {
      for (const id of logs) writeReceiptEvents(id, byId.get(id)!.receiptEvents);
      for (const [key, planned] of order) {
        // Each collection's revision check and write share one synchronous block.
        const metadata = readMetadata().records;
        let value = planned;
        if (key === BOOKS_KEY) {
          const registry = ensureRegistry();
          let books = preserve("book", "", data.books, registry.books, metadata);
          if (scope) {
            const book = books.find(book => book.id === scope.bookId);
            books = registry.books.map(current => current.id === scope.bookId && book
              ? { ...book, roomId: current.roomId, shared: current.shared }
              : current);
          } else if (!indexOnly) {
            const disclosed = new Map(registry.books.filter(book => book.shared).map(book => [book.id, book.roomId]));
            books = books.map(book => disclosed.get(book.id) === book.roomId ? { ...book, shared: true } : book);
          }
          const active = metadata.find(record => record.kind === "active");
          const activeBookId = scope || (active && changed(active)) ? registry.activeBookId : data.activeBookId;
          value = JSON.stringify({ v: 1, books, activeBookId: books.some(book => book.id === activeBookId) ? activeBookId : books[0]?.id });
        } else {
          for (const id of ids) {
            const book = byId.get(id);
            const collection = <T extends { id: string }>(kind: RecordKind, field: string, next: T[], current: T[]) => {
              const items = preserve(kind, id, next, current, metadata);
              return items.length ? JSON.stringify({ v: 1, [field]: items }) : null;
            };
            if (key === entriesKey(id)) value = collection("entry", "entries", book?.entries ?? [], readEntriesRaw(id));
            if (key === accountsKey(id)) value = collection("account", "accounts", book?.accounts ?? [], readAccountsRaw(id));
            if (key === issuedReceiptsKey(id)) value = collection("receipt", "receipts", book?.receipts ?? [], readIssuedReceiptsRaw(id));
            if (key === draftsKey(id)) {
              const drafts = readDraftsRawSync(id);
              const cids = new Map(drafts.map(draft => [draft.imagePart, draft.imageCid]));
              let next: StoredReceiptDraft[] = (book?.drafts ?? []).map(draft => {
                const imageCid = "imageCid" in draft ? draft.imageCid : cids.get(draft.imagePart);
                return imageCid ? { ...draft, imageCid } : draft;
              });
              if (scope) {
                const known = new Set(next.map(draft => draft.id));
                // A legacy local image can temporarily be unavailable during collection.
                // Keep its draft unless the scope actually carries a winning deletion.
                next = [...next, ...drafts.filter(draft => scope.unreadableDrafts.has(draft.id) && !known.has(draft.id)
                  && !incoming.get(recordKey({ kind: "draft", bookId: id, id: draft.id }))?.deleted)];
              }
              value = collection("draft", "drafts", next, drafts);
            }
            if (key === receiptIssuerKey(id)) {
              const issuer = metadata.find(record => record.kind === "issuer" && record.bookId === id);
              if (issuer && changed(issuer)) value = safeGetItem(key);
            }
          }
        }
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
      keepReplacedEntries(registry.books, entriesBefore);
      for (const revision of readMetadata().records) {
        // A local tombstone survives even if the incoming snapshot omitted it.
        const key = recordKey(revision);
        if (changed(revision) || (scope && !incoming.has(key)) || (indexOnly && revision.bookId && !ids.includes(revision.bookId)) || (revision.deleted && !incoming.has(key) && !(indexOnly && ids.includes(revision.bookId)))) incoming.set(key, revision);
      }
      writeMetadata([...incoming.values()], scope ? "local" : "restore");
    });
    notifyChanged(scope ? "local" : "vault");
  };
}
