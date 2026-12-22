// Reading and merging backup bundles (MultiBookBundle v2, legacy BooksBundle
// v1). Shared by the app's Settings import (store.ts) and the CLI's
// `tc-books import`, so both apply the same rules. This module must stay free
// of store / browser / mistlib imports.
//
// Merge rules: nothing is ever deleted. Entries and custom accounts are
// matched by id. An imported entry replaces a local one only when its
// updatedAt is newer; an imported account replaces a local one when it
// differs (accounts carry no timestamp). Entries that are not well-formed or
// do not balance are skipped.

import type { Account, AccountType, BookBackup, BookKind, JournalEntry, JournalLine, MultiBookBundle } from "../types";
import { findAccount } from "./chart";
import { validateEntry } from "./journalCore";
import { parseReceiptEvent, type ReceiptEvent } from "./receiptLog";

export const BOOK_KINDS: BookKind[] = ["household", "circle", "business"];
const ACCOUNT_TYPES: AccountType[] = ["asset", "liability", "equity", "revenue", "expense"];
const ENTRY_SOURCES: JournalEntry["source"][] = ["manual", "quick", "ocr", "receipt"];

/** The id, name and kind a legacy single-book (v1) bundle is read as. */
export const LEGACY_BOOK = { id: "default", name: "Household", kind: "household" as BookKind };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseLine(value: unknown): JournalLine | null {
  if (!isRecord(value) || typeof value.accountId !== "string" || !value.accountId) return null;
  if (typeof value.debit !== "number" || typeof value.credit !== "number") return null;
  return { accountId: value.accountId, debit: value.debit, credit: value.credit };
}

/** A journal entry as stored, or null when a required field is missing or of the wrong type. */
export function parseEntry(value: unknown): JournalEntry | null {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id) return null;
  if (typeof value.date !== "string" || !Array.isArray(value.lines)) return null;
  const lines = value.lines.map(parseLine);
  if (lines.some(line => line === null)) return null;
  const now = new Date().toISOString();
  const entry: JournalEntry = {
    id: value.id,
    date: value.date,
    description: typeof value.description === "string" ? value.description : "",
    lines: lines as JournalLine[],
    source: ENTRY_SOURCES.includes(value.source as JournalEntry["source"]) ? value.source as JournalEntry["source"] : "manual",
    createdAt: typeof value.createdAt === "string" ? value.createdAt : now,
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : typeof value.createdAt === "string" ? value.createdAt : now,
  };
  if (typeof value.memo === "string") entry.memo = value.memo;
  return entry;
}

export function parseAccount(value: unknown): Account | null {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id) return null;
  if (!ACCOUNT_TYPES.includes(value.type as AccountType)) return null;
  const account: Account = {
    id: value.id,
    code: typeof value.code === "string" ? value.code : "",
    name: typeof value.name === "string" ? value.name : "",
    type: value.type as AccountType,
  };
  for (const key of ["quickCategory", "paymentMethod", "isCustom", "archived"] as const) {
    if (typeof value[key] === "boolean") account[key] = value[key];
  }
  return account;
}

/** Imported data of one book. Entries that could not be read are counted in `unreadable`. */
export interface ParsedBook extends BookBackup {
  unreadable: number;
}

function parseBookData(book: BookBackup["book"], entries: unknown, accounts: unknown, receiptEvents?: unknown): ParsedBook {
  const rawEntries = Array.isArray(entries) ? entries : [];
  const parsed = rawEntries.map(parseEntry).filter((entry): entry is JournalEntry => entry !== null);
  const rawEvents = Array.isArray(receiptEvents) ? receiptEvents : [];
  const events = rawEvents.map(parseReceiptEvent).filter((event): event is ReceiptEvent => event !== null);
  return {
    book,
    entries: parsed,
    customAccounts: (Array.isArray(accounts) ? accounts : []).map(parseAccount).filter((account): account is Account => account !== null),
    unreadable: rawEntries.length - parsed.length + rawEvents.length - events.length,
    ...(events.length ? { receiptEvents: events } : {}),
  };
}

/** Reads a MultiBookBundle v2 or a legacy BooksBundle v1. Throws when it is neither. */
export function parseBundle(raw: unknown): ParsedBook[] {
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { throw new Error("The file is not JSON."); }
  }
  if (!isRecord(raw)) throw new Error("The file is not a TC Books backup.");
  if (raw.v === 2 && Array.isArray(raw.books)) {
    const books: ParsedBook[] = [];
    const seen = new Set<string>();
    for (const item of raw.books) {
      if (!isRecord(item) || !isRecord(item.book)) throw new Error("The backup has a book without its details.");
      const { id, name, kind, createdAt } = item.book;
      if (typeof id !== "string" || !id) throw new Error("The backup has a book without an id.");
      if (seen.has(id)) throw new Error(`The backup has the book ${id} more than once.`);
      seen.add(id);
      books.push(parseBookData({
        id,
        name: typeof name === "string" && name.trim() ? name : id,
        kind: BOOK_KINDS.includes(kind as BookKind) ? kind as BookKind : "household",
        createdAt: typeof createdAt === "string" ? createdAt : new Date().toISOString(),
      }, item.entries, item.customAccounts, item.receiptEvents));
    }
    return books;
  }
  if (raw.v === 1 && Array.isArray(raw.entries)) {
    return [parseBookData({ ...LEGACY_BOOK, createdAt: typeof raw.exportedAt === "string" ? raw.exportedAt : new Date().toISOString() }, raw.entries, raw.customAccounts)];
  }
  throw new Error("The file is not a TC Books backup (expected version 2 or 1).");
}

export interface MergeCounts {
  entriesAdded: number;
  entriesUpdated: number;
  entriesSkipped: number;
  accountsChanged: number;
}

export interface MergedBook extends MergeCounts {
  entries: JournalEntry[];
  customAccounts: Account[];
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Merges imported data of one book into the local data of the same book. Never removes anything. */
export function mergeBook(kind: BookKind, local: { entries: JournalEntry[]; customAccounts: Account[] }, incoming: ParsedBook): MergedBook {
  const accounts = new Map(local.customAccounts.map(account => [account.id, account]));
  let accountsChanged = 0;
  for (const account of incoming.customAccounts) {
    const current = accounts.get(account.id);
    if (current && sameJson(current, account)) continue;
    accounts.set(account.id, account);
    accountsChanged++;
  }
  const customAccounts = [...accounts.values()];
  const resolve = (id: string) => findAccount(id, kind, customAccounts);

  const entries = new Map(local.entries.map(entry => [entry.id, entry]));
  let entriesAdded = 0;
  let entriesUpdated = 0;
  let entriesSkipped = incoming.unreadable;
  for (const entry of incoming.entries) {
    if (validateEntry(entry, resolve).length || !Number.isSafeInteger(entry.lines.reduce((sum, line) => sum + line.debit, 0))) {
      entriesSkipped++;
      continue;
    }
    const current = entries.get(entry.id);
    if (!current) {
      entries.set(entry.id, entry);
      entriesAdded++;
    } else if (entry.updatedAt > current.updatedAt && !sameJson(current, entry)) {
      entries.set(entry.id, entry);
      entriesUpdated++;
    }
  }
  return { entries: [...entries.values()], customAccounts, entriesAdded, entriesUpdated, entriesSkipped, accountsChanged };
}

/** Same order as the app: date descending, then createdAt descending. */
export function sortEntries(entries: JournalEntry[]): JournalEntry[] {
  return [...entries].sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    return a.createdAt < b.createdAt ? 1 : -1;
  });
}

export function makeBundle(books: BookBackup[]): MultiBookBundle {
  return {
    v: 2,
    books: books.map(({ book: { id, name, kind, createdAt }, entries, customAccounts, receiptEvents }) => ({
      book: { id, name, kind, createdAt },
      entries: sortEntries(entries),
      customAccounts,
      ...(receiptEvents?.length ? { receiptEvents } : {}),
    })),
    exportedAt: new Date().toISOString(),
  };
}
