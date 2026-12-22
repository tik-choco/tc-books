import { draftCidsForBook, draftTimesForBook, JOINED_BOOK_EPOCH, loadBooks, loadReceiptEvents, prepareVaultStore, subscribeBooks } from "../store";
import type { Book } from "../../types";
import {
  canonical, collectVaultRecords, materializeVaultRecords, mergeVaultRecords, parseVaultState, VAULT_APP,
  type VaultRecord, type VaultState, type VaultTombstone,
} from "./adapter";
import { METADATA_KEY, readMetadata, recordKey } from "./metadata";
import { INDEX_META_KEY, readIndexMetadata, revokedBookRooms } from "./indexMetadata";
import { recordImage, VAULT_PART_PREFIX, vaultImageParts } from "./parts";
import type { VaultAdapter } from "./types";

// A book's local database ID and sharing flag are specific to the installation.
const LEDGER_ID = "ledger";
const CUTOFF_ID = "deletion-cutoff";

export interface LedgerSnapshot {
  state: VaultState;
  cids: ReadonlyMap<string, string>;
}

export function validDraftCid(cid: unknown): cid is string {
  return typeof cid === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(cid);
}

export function imagePartOf(record: VaultRecord | VaultTombstone): string | undefined {
  return recordImage(record)?.imagePart;
}

export function parseLedgerState(value: unknown): VaultState {
  const state = parseVaultState(value);
  for (const record of state.records) {
    if (record.kind === "book") {
      if (record.id !== LEDGER_ID || "roomId" in (record.value as Book) || "shared" in (record.value as Book)) throw new Error("Invalid ledger metadata");
    } else if (record.kind === "active" || record.bookId !== LEDGER_ID || (record.kind === "draft" && !imagePartOf(record))) {
      throw new Error("Invalid ledger record");
    }
  }
  for (const record of state.tombstones) {
    if (record.kind === "book" && record.id === CUTOFF_ID) continue;
    if (record.kind === "book" || record.kind === "active" || record.bookId !== LEDGER_ID) throw new Error("Invalid ledger tombstone");
  }
  return state;
}

export function parseLedgerRecords(records: unknown[], tombstones: unknown[]): VaultState {
  return parseLedgerState({ v: 1, records, tombstones });
}

function toLedgerState(state: VaultState, deletedThrough?: number): VaultState {
  const records = state.records.flatMap(record => {
    if (record.kind !== "book") return [{ ...record, bookId: LEDGER_ID }];
    const { name, kind, createdAt } = record.value as Book;
    if (createdAt === JOINED_BOOK_EPOCH && record.updatedAt === 0) return [];
    return [{ ...record, id: LEDGER_ID, value: { id: LEDGER_ID, name, kind, createdAt } }];
  });
  const tombstones = state.tombstones.map(record => ({ ...record, bookId: LEDGER_ID }));
  if (deletedThrough !== undefined) tombstones.push({ kind: "book", bookId: "", id: CUTOFF_ID, deletedAt: deletedThrough });
  return { v: 1, records, tombstones };
}

function applyCutoff(state: VaultState): VaultState {
  const cutoff = state.tombstones.find(r => r.kind === "book")?.deletedAt;
  return cutoff === undefined ? state : { ...state, records: state.records.filter(r => !r.bookId || r.kind === "receiptEvent" || r.updatedAt > cutoff) };
}

function mergeLedgerRecords(a: VaultState, b: VaultState): VaultState {
  return applyCutoff(mergeVaultRecords(a, b));
}

export function createLedgerSyncStore(bookId: string, roomId: string) {
  const currentBook = () => !revokedBookRooms().has(roomId) && loadBooks().find(book => book.id === bookId && book.roomId === roomId);
  const cutoff = () => readIndexMetadata().scopes.find(s => s.roomId === roomId)?.deletion?.deletedAt;
  return {
    async snapshot(forVault = false): Promise<LedgerSnapshot> {
      if (!currentBook()) return { state: { v: 1, records: [], tombstones: [] }, cids: new Map() };
      const { state } = await collectVaultRecords({ scopeBookId: bookId, prune: forVault, strictImages: forVault });
      if (!currentBook()) return { state: { v: 1, records: [], tombstones: [] }, cids: new Map() };
      const cids = draftCidsForBook(bookId);
      for (const record of state.records) {
        const part = imagePartOf(record);
        if (!part || cids.has(part)) continue;
        const cid = localStorage.getItem(VAULT_PART_PREFIX + part);
        if (validDraftCid(cid)) cids.set(part, cid);
      }
      return { state: applyCutoff(toLedgerState(state, cutoff())), cids };
    },
    async apply(remote: LedgerSnapshot): Promise<void> {
      for (let attempt = 0; attempt < 10; attempt++) {
        const book = currentBook();
        if (!book) return;
        const indexToken = localStorage.getItem(INDEX_META_KEY);
        const current = await collectVaultRecords({ scopeBookId: bookId });
        if (localStorage.getItem(METADATA_KEY) !== current.token) continue;
        const local = toLedgerState(current.state, cutoff());
        const known = new Set(local.records.map(recordKey));
        // Preserve the version of an unreadable local legacy image until it
        // becomes available or a newer draft/op arrives.
        const unavailable = new Map(current.revisions.filter(revision => revision.kind === "draft" &&
          revision.bookId === bookId && !revision.deleted && !known.has(recordKey({ ...revision, bookId: LEDGER_ID })))
          .map(revision => [revision.id, revision.updatedAt]));
        const baseline = readMetadata().baseline;
        for (const [id, updatedAt] of draftTimesForBook(bookId)) {
          if (!known.has(recordKey({ kind: "draft", bookId: LEDGER_ID, id })) && !unavailable.has(id)) {
            unavailable.set(id, Math.max(baseline, updatedAt));
          }
        }
        const merged = mergeLedgerRecords(local, {
          ...remote.state,
          records: remote.state.records.filter(record => record.kind !== "draft" || record.updatedAt > (unavailable.get(record.id) ?? -1)),
          tombstones: remote.state.tombstones.filter(record => record.kind !== "draft" || record.deletedAt >= (unavailable.get(record.id) ?? 0)),
        });
        const cids = draftCidsForBook(bookId);
        let learnedCid = false;
        for (const record of merged.records) {
          const part = imagePartOf(record);
          const cid = part && remote.cids.get(part);
          if (part && cid && !cids.has(part)) {
            cids.set(part, cid);
            learnedCid = true;
          }
        }
        if (!learnedCid && canonical(merged) === canonical(local)) return;

        const records = merged.records.map(record => record.kind === "book"
          ? { ...record, id: bookId, value: { ...book, ...(record.value as Book), id: bookId } }
          : { ...record, bookId });
        // A records batch may arrive before the owner's metadata.
        const localBook = current.state.records.find(record => record.kind === "book");
        if (localBook && !records.some(record => record.kind === "book")) records.push(localBook);
        const deletedThrough = merged.tombstones.find(r => r.kind === "book")?.deletedAt;
        const state: VaultState = { v: 1, records, tombstones: merged.tombstones.filter(r => r.kind !== "book").map(record => ({ ...record, bookId })) };
        for (const [id, stamp] of unavailable) {
          if (deletedThrough !== undefined && stamp <= deletedThrough && !records.some(r => r.kind === "draft" && r.id === id)
            && !state.tombstones.some(t => t.kind === "draft" && t.id === id))
            state.tombstones.push({ kind: "draft", bookId, id, deletedAt: deletedThrough });
        }
        const prepared = materializeVaultRecords(state, current.state);
        const revisions = prepared.revisions.filter(record => record.bookId === bookId || (record.kind === "book" && record.id === bookId));
        const commit = await prepareVaultStore(prepared.data, revisions, current.revisions,
          { bookId, roomId, cids, deletedThrough, unreadableDrafts: new Set(unavailable.keys()) });
        if (localStorage.getItem(METADATA_KEY) !== current.token || localStorage.getItem(INDEX_META_KEY) !== indexToken) continue;
        commit();
        // Other peers' originals are found through these addresses. A draft keeps its address itself.
        for (const record of merged.records) {
          const part = record.kind === "receiptEvent" ? imagePartOf(record) : undefined;
          const cid = part && cids.get(part);
          if (cid && localStorage.getItem(VAULT_PART_PREFIX + part) === null) {
            try { localStorage.setItem(VAULT_PART_PREFIX + part, cid); } catch { /* Learned again at the next sync. */ }
          }
        }
        return;
      }
      throw new Error("Ledger changed while applying realtime records");
    },
  };
}

export const LEDGER_VAULT_SCHEMA = "tc-books/ledger-vault/1";

export function createScopeVaultAdapter(bookId: string, roomId: string): VaultAdapter<VaultState> {
  const ledger = createLedgerSyncStore(bookId, roomId);
  function stamp(): string {
    const book = loadBooks().find(book => book.id === bookId && book.roomId === roomId);
    if (!book) return "";
    const revisions = readMetadata().records.filter(record => record.bookId === bookId || (record.kind === "book" && record.id === bookId));
    const info = readIndexMetadata().scopes.find(s => s.roomId === roomId);
    return canonical([book, info?.deletion, info?.handoffGeneration, revisions.map(record => canonical(record)).sort(), loadReceiptEvents(bookId).map(event => event.id), [...draftCidsForBook(bookId)].sort()]);
  }
  return {
    app: VAULT_APP,
    schema: LEDGER_VAULT_SCHEMA,
    async snapshot() { return (await ledger.snapshot(true)).state; },
    parse: parseLedgerState,
    merge: mergeLedgerRecords,
    apply: state => ledger.apply({ state: parseLedgerState(state), cids: new Map() }),
    subscribe(cb) {
      let previous = stamp();
      return subscribeBooks(() => {
        const next = stamp();
        if (next && next !== previous) cb();
        previous = next;
      });
    },
    parts: vaultImageParts,
  };
}
