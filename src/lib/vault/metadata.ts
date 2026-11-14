export type RecordKind = "book" | "active" | "entry" | "account" | "issuer" | "receipt" | "draft";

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
  let latest = Math.max(metadata.clock, metadata.baseline);
  for (const item of [...before, ...after]) {
    if (!item.value || typeof item.value !== "object") continue;
    const value = item.value as { createdAt?: unknown; updatedAt?: unknown };
    for (const field of [value.createdAt, value.updatedAt]) {
      if (typeof field !== "string") continue;
      const time = Date.parse(field);
      if (Number.isSafeInteger(time) && time >= 0 && time < MAX_TIME) latest = Math.max(latest, time);
    }
  }
  const time = Math.min(MAX_TIME, Math.max(Date.now(), latest + 1));
  const records = new Map(metadata.records.map(r => [recordKey(r), r]));
  for (const id of changed) {
    const revision: Revision = { kind, bookId, id, updatedAt: time, deleted: !newValues.has(id) };
    records.set(recordKey(revision), revision);
  }
  localStorage.setItem(METADATA_KEY, JSON.stringify({ v: 1, baseline: metadata.baseline, clock: time, change: "local", records: [...records.values()] } satisfies Metadata));
}
