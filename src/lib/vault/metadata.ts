import { readIndexMetadata } from "./indexMetadata";

export type RecordKind = "book" | "active" | "entry" | "account" | "issuer" | "receipt" | "receiptEvent" | "draft";

export interface RecordId {
  kind: RecordKind;
  bookId: string;
  id: string;
}

export interface Revision extends RecordId {
  updatedAt: number;
  deleted: boolean;
}

export interface Metadata {
  v: 1;
  baseline: number;
  clock: number;
  change: "local" | "restore";
  records: Revision[];
}

export const METADATA_KEY = "tc-books:vault-metadata-v1";
export const TOMBSTONE_AGE = 90 * 24 * 60 * 60 * 1000;
export const MAX_TIME = Number.MAX_SAFE_INTEGER;
export const FUTURE_WINDOW = 366 * 24 * 60 * 60 * 1000;
export function clampStamp(value: unknown, ceiling: number): number {
  return typeof value === "number" && !Number.isNaN(value) ? Math.max(0, Math.min(ceiling, Math.trunc(value))) : 0;
}
// "receiptEvent" is absent on purpose. Its records are immutable and never deleted, so they need no revision, and
// an older version of the app in another tab would discard all revisions if it met an unknown kind here.
const kinds: RecordKind[] = ["book", "active", "entry", "account", "issuer", "receipt", "draft"];

export function recordKey(record: RecordId): string {
  return JSON.stringify([record.kind, record.bookId, record.id]);
}

export function readMetadata(): Metadata {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(METADATA_KEY) ?? "null");
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
    const value = data as Partial<Metadata>;
    if (value.v !== 1 || !Number.isSafeInteger(value.clock) || (value.clock ?? -1) < 0 || (value.clock ?? 0) > MAX_TIME || !Array.isArray(value.records) || value.records.length > 200000) throw new Error();
    const records = value.records.filter((r): r is Revision => !!r && typeof r === "object" && kinds.includes(r.kind) && typeof r.bookId === "string" && r.bookId.length <= 256 && typeof r.id === "string" && r.id.length > 0 && r.id.length <= 256 && Number.isSafeInteger(r.updatedAt) && r.updatedAt >= 0 && r.updatedAt <= MAX_TIME && typeof r.deleted === "boolean");
    if (records.length !== value.records.length || new Set(records.map(recordKey)).size !== records.length) throw new Error();
    const baseline = Number.isSafeInteger(value.baseline) && value.baseline! >= 0 && value.baseline! <= MAX_TIME ? value.baseline! : Date.now();
    return { v: 1, baseline, clock: records.reduce((max, r) => Math.max(max, r.updatedAt), value.clock!), change: value.change === "restore" ? "restore" : "local", records };
  } catch {
    return { v: 1, baseline: Date.now(), clock: 0, change: "local", records: [] };
  }
}

export function initializeMetadata(): Metadata {
  const metadata = readMetadata();
  let baseline: unknown;
  try { baseline = JSON.parse(localStorage.getItem(METADATA_KEY) ?? "null")?.baseline; } catch { /* Initialize invalid metadata. */ }
  if (baseline !== metadata.baseline) localStorage.setItem(METADATA_KEY, JSON.stringify(metadata));
  return metadata;
}

export function writeMetadata(records: Revision[], change: Metadata["change"]): void {
  const old = initializeMetadata();
  const clock = records.reduce((max, record) => Math.max(max, record.updatedAt), old.clock);
  localStorage.setItem(METADATA_KEY, JSON.stringify({ v: 1, baseline: old.baseline, clock, change, records } satisfies Metadata));
}

export function recordChanges(kind: RecordKind, bookId: string, before: Array<{ id: string; value: unknown }>, after: Array<{ id: string; value: unknown }>): void {
  const oldValues = new Map(before.map(item => [item.id, JSON.stringify(item.value)]));
  const newValues = new Map(after.map(item => [item.id, JSON.stringify(item.value)]));
  const ids = new Set([...oldValues.keys(), ...newValues.keys()]);
  const changed = [...ids].filter(id => oldValues.get(id) !== newValues.get(id));
  if (!changed.length) return;
  const metadata = initializeMetadata();
  const now = Date.now();
  const records = new Map(metadata.records.map(r => [recordKey(r), r]));
  function embeddedTime(value: unknown) {
    if (!value || typeof value !== "object") return 0;
    const dates = value as { createdAt?: unknown; updatedAt?: unknown };
    let latest = 0;
    for (const field of [dates.createdAt, dates.updatedAt]) {
      const time = typeof field === "string" ? Date.parse(field) : NaN;
      if (time >= 0 && time <= now + FUTURE_WINDOW) latest = Math.max(latest, time);
    }
    return latest;
  }
  const oldItems = new Map(before.map(item => [item.id, item.value]));
  const newItems = new Map(after.map(item => [item.id, item.value]));
  let clock = metadata.clock;
  for (const id of changed) {
    const key = recordKey({ kind, bookId, id });
    const old = oldItems.get(id);
    const fallback = oldItems.has(id) ? Math.max(metadata.baseline, embeddedTime(old)) : -1;
    let previous = records.get(key)?.updatedAt ?? fallback;
    if (kind === "book" && !newItems.has(id)) {
      for (const r of records.values()) if (r.bookId === id) previous = Math.max(previous, r.updatedAt);
      const room = (old as { roomId?: string })?.roomId;
      const info = readIndexMetadata().scopes.find(s => s.roomId === room);
      previous = Math.max(previous, info?.contentAt ?? 0);
    }
    const updatedAt = Math.min(MAX_TIME, Math.max(now, previous + 1, embeddedTime(newItems.get(id))));
    records.set(key, { kind, bookId, id, updatedAt, deleted: !newValues.has(id) });
    clock = Math.max(clock, updatedAt);
  }
  localStorage.setItem(METADATA_KEY, JSON.stringify({ ...metadata, clock, change: "local", records: [...records.values()] } satisfies Metadata));
}
