import { bookIndexRecord, draftCidsForBook, initializeIndexMigration, JOINED_BOOK_EPOCH, loadBooks, prepareVaultStore, subscribeBooks } from "../store";
import {
  canonical, collectVaultRecords, compareIds, LEGACY_VAULT_SCHEMA, materializeVaultRecords, VAULT_APP, type VaultState,
} from "./adapter";
import { METADATA_KEY, readMetadata } from "./metadata";
import { createVaultImageParts } from "./parts";
import type { VaultAdapter } from "./types";
import { bareRecords, keepRoomDeletion, mergeIndex, mergeRotations, parseIndex, rotationTargets, type Checkpoint, type IndexRecord, type IndexTombstone } from "./indexRecords";
import { advanceHandoff, beginMigration, checkpointOf, INDEX_META_KEY, newerConfig, preferredCheckpoint, readIndexMetadata, sameSetting, scopeInfo, writeIndexMetadata, type IndexMetadata, type LedgerCheckpoint } from "./indexMetadata";
import type { Book } from "../../types";

export const INDEX_VAULT_SCHEMA = "tc-books/vault/2";

async function collectIndex(forBackup = false) {
  const current = await collectVaultRecords({ prune: forBackup, indexOnly: true });
  const metaToken = localStorage.getItem(INDEX_META_KEY);
  const meta = readIndexMetadata();
  const byRoom = new Map(meta.scopes.map(s => [s.roomId, s]));
  const edits = new Map<string, number>();
  for (const r of current.revisions) if (r.bookId && !r.deleted) edits.set(r.bookId, Math.max(edits.get(r.bookId) ?? 0, r.updatedAt));
  const confirmed = rotationTargets(meta.rotations);
  const pending = forBackup ? meta.pendingRotations ?? [] : [];
  const sources = rotationTargets(pending.map(r => ({ oldRoomId: r.newRoomId, newRoomId: r.oldRoomId, at: r.at })));
  const previous = new Map(pending.map(r => [r.oldRoomId, r.previous]));
  const cutoffs = new Map<string, IndexTombstone>();
  const deletedIds = new Set<string>();
  for (const s of meta.scopes) {
    if (!s.deletion) continue;
    const room = confirmed.get(s.roomId) ?? s.roomId;
    keepRoomDeletion(cutoffs, sources.get(room) ?? room, s.deletion.id, s.deletion.deletedAt);
    deletedIds.add(s.deletion.id);
  }
  const records = current.state.records.map<IndexRecord>(r => {
    if (r.kind !== "book") return r;
    const book = r.value as Book;
    const oldRoom = sources.get(book.roomId);
    if (oldRoom) {
      // Earlier local rotations retained only the IDs. The old checkpoint can supply the ledger details.
      return previous.get(oldRoom) ?? bookIndexRecord({ id: book.id, name: oldRoom, kind: "household", roomId: oldRoom,
        createdAt: JOINED_BOOK_EPOCH, shared: true }, 0, byRoom.get(oldRoom), 0, current.baseline);
    }
    return bookIndexRecord(book, r.updatedAt, byRoom.get(book.roomId), edits.get(r.id), current.baseline, forBackup);
  }).filter(r => !forBackup || r.kind !== "book" || r.checkpointSeq || byRoom.get((r.value as Book).roomId)?.pendingMigration);
  const state: Checkpoint = { v: 2, rotations: meta.rotations, records,
    tombstones: [...current.state.tombstones.filter(t => t.kind !== "book" || !deletedIds.has(t.id)), ...cutoffs.values()] };
  return { ...current, state, meta, metaToken, sources };
}

function children(state: VaultState) {
  return { records: state.records.filter(r => r.bookId), tombstones: state.tombstones.filter(r => r.bookId) };
}

type ReadCheckpoint = (roomId: string, pointer: LedgerCheckpoint) => Promise<LedgerCheckpoint>;

// Early v2 indexes recorded activity for the live ledger, which could include
// unsaved edits. Read the signed heads when two such provider addresses compete.
async function resolveCheckpointActivity(index: Checkpoint, read?: ReadCheckpoint): Promise<Checkpoint> {
  const local = new Map(readIndexMetadata().scopes.map(s => [s.roomId, s.checkpoint]));
  let records: IndexRecord[] | undefined;
  for (const [i, record] of index.records.entries()) {
    if (record.kind !== "book") continue;
    const roomId = (record.value as Book).roomId;
    const previous = local.get(roomId), incoming = checkpointOf(record);
    if (!previous || !incoming || sameSetting(previous.cfg ?? previous.hint, incoming.cfg ?? incoming.hint) ||
      (previous.checkpointAt !== undefined && incoming.checkpointAt !== undefined)) continue;
    if (!read) throw new Error("Waiting for ledger checkpoint activity");
    if (incoming.checkpointAt === undefined) {
      const measured = await read(roomId, incoming);
      (records ??= [...index.records])[i] = { ...record, ...measured };
    }
    if (previous.checkpointAt === undefined) {
      const measured = await read(roomId, previous);
      const meta = readIndexMetadata();
      const info = scopeInfo(meta, roomId);
      if (canonical(info.checkpoint) !== canonical(previous)) continue;
      if (measured.checkpointSeq > previous.checkpointSeq) {
        info.needsRestore = true;
        advanceHandoff(info);
      }
      info.checkpoint = measured;
      writeIndexMetadata(meta);
      window.dispatchEvent(new Event(INDEX_META_KEY));
    }
  }
  return records ? { ...index, records } : index;
}

async function applyIndex(next: Checkpoint, readCheckpoint?: ReadCheckpoint) {
  for (let attempt = 0; attempt < 10; attempt++) {
    next = await resolveCheckpointActivity(next, readCheckpoint);
    const current = await collectIndex();
    const metaToken = current.metaToken;
    const meta: IndexMetadata = current.meta;
    // This device already uses its replacement even while its personal backup still names the old room.
    const localState = { ...current.state, rotations: [...meta.rotations, ...meta.pendingRotations ?? []] };
    const initial = mergeIndex(localState, next);
    const targets = rotationTargets(initial.rotations);
    const target = (room: string) => targets.get(room) ?? room;
    const registry = loadBooks();
    const bookIds = new Map(initial.records.filter(r => r.kind === "book").map(r => [target((r.value as Book).roomId), r.id]));
    const sourceIds = [...next.records, ...next.tombstones].map(r => r.bookId).filter(Boolean);
    const dataIds = new Set(sourceIds);
    const incomingBooks = new Map(next.records.filter(r => r.kind === "book").map(r => [r.id, r.value as Book]));
    const incomingCheckpoints = new Map(next.records.filter(r => r.kind === "book")
      .map(r => [(r.value as Book).roomId, checkpointOf(r)]));
    const carried = new Set(sourceIds.map(id => bookIds.get(target(incomingBooks.get(id)?.roomId ?? "")) ?? id));
    // Pre-revision local content can still defeat a remote registry deletion.
    const deletions = initial.tombstones.filter(t => t.kind === "book");
    const deletedRooms = new Set(deletions.filter(t => t.roomId).map(t => target(t.roomId!)));
    const legacyDeletes = new Set(deletions.filter(t => !t.roomId).map(t => t.id));
    for (const id of carried) dataIds.add(id);
    for (const book of registry) {
      if (deletedRooms.has(target(book.roomId)) || legacyDeletes.has(book.id)) dataIds.add(book.id);
      const winner = bookIds.get(target(book.roomId));
      if (winner && winner !== book.id) { dataIds.add(book.id); dataIds.add(winner); }
    }
    // Only read images for ledgers whose collections actually move or migrate.
    const local = { ...localState, records: [...localState.records], tombstones: [...localState.tombstones] };
    const cids = new Map<string, string>();
    for (const bookId of dataIds) {
      for (const [part, cid] of draftCidsForBook(bookId)) cids.set(part, cid);
      const data = children((await collectVaultRecords({ scopeBookId: bookId, strictImages: true })).state);
      local.records.push(...data.records);
      local.tombstones.push(...data.tombstones);
    }
    const merged = mergeIndex(local, next);
    for (const r of [...merged.records, ...merged.tombstones]) if (r.bookId) dataIds.add(r.bookId);
    const { data, revisions } = materializeVaultRecords(bareRecords(merged), bareRecords(local));
    meta.rotations = mergeRotations([...meta.rotations, ...next.rotations]);
    const confirmed = new Map(meta.rotations.map(r => [r.oldRoomId, r.newRoomId]));
    meta.pendingRotations = meta.pendingRotations?.filter(r => confirmed.get(r.oldRoomId) !== r.newRoomId);
    for (const r of merged.tombstones) {
      if (r.roomId) scopeInfo(meta, target(r.roomId)).deletion = { id: r.id, deletedAt: r.deletedAt };
    }
    const records = new Map(merged.records.filter(r => r.kind === "book").map(r => [r.id, r]));
    for (const book of data.books) {
      const info = scopeInfo(meta, book.roomId);
      const record = records.get(book.id);
      if (record?.cfg && newerConfig(record.cfg, info.config)) {
        info.config = record.cfg;
        delete info.fromDefault;
      }
      if (!info.config && record?.hint) info.setting = record.hint;
      if (record?.contentAt !== undefined) info.contentAt = record.contentAt;
      const checkpoint = preferredCheckpoint(info.checkpoint, incomingCheckpoints.get(book.roomId));
      if (checkpoint) {
        const previous = info.checkpoint;
        if (!previous || !sameSetting(previous.cfg ?? previous.hint, checkpoint.cfg ?? checkpoint.hint) ||
          checkpoint.checkpointSeq !== previous.checkpointSeq || checkpoint.checkpointAt !== previous.checkpointAt) {
          info.needsRestore = true;
          advanceHandoff(info);
        }
        info.checkpoint = checkpoint;
      }
      const legacyDeletion = merged.tombstones.find(t => t.kind === "book" && !t.roomId && t.id === book.id);
      if (legacyDeletion) info.deletion = { id: book.id, deletedAt: legacyDeletion.deletedAt };
      if (next.v === 2 && !registry.some(b => b.roomId === book.roomId)) info.joined = true;
      if (carried.has(book.id)) beginMigration(info);
    }
    if (localStorage.getItem(METADATA_KEY) !== current.token || localStorage.getItem(INDEX_META_KEY) !== metaToken) continue;
    if (!dataIds.size && canonical(merged) === canonical(current.state) && JSON.stringify(meta) === metaToken) return;
    const commit = await prepareVaultStore(data, revisions, current.revisions, "index", { metadata: meta, dataIds: [...dataIds], cids });
    if (localStorage.getItem(METADATA_KEY) !== current.token || localStorage.getItem(INDEX_META_KEY) !== metaToken) continue;
    commit();
    return;
  }
  throw new Error("Books changed while restoring the vault index");
}

export async function reconcileDuplicateBooks() {
  const books = loadBooks();
  if (new Set(books.map(b => b.roomId)).size !== books.length) await applyIndex((await collectIndex()).state);
}

export function createIndexVaultAdapter(publishScopes: (bookIds: ReadonlySet<string>) => Promise<void>,
  readPrevious?: () => Promise<Checkpoint | null>, readCheckpoint?: ReadCheckpoint): VaultAdapter<Checkpoint> {
  try { initializeIndexMigration(); } catch { /* Retry when storage becomes available. */ }
  async function previousIndex() {
    if (!readPrevious) throw new Error("Waiting for the previous personal checkpoint");
    return readPrevious();
  }
  async function snapshot(): Promise<Checkpoint> {
    initializeIndexMigration();
    await reconcileDuplicateBooks();
    // Older installations kept a ledger-wide sequence without its provider.
    // Recover the published address from the signed personal head.
    const unbound = readIndexMetadata().scopes.filter(s => s.checkpointSeq && !s.checkpoint);
    let previous: Checkpoint | null | undefined;
    if (unbound.length) {
      previous = await previousIndex();
      if (previous) await applyIndex(previous, readCheckpoint);
      const upgraded = readIndexMetadata();
      for (const { roomId } of unbound) {
        const info = scopeInfo(upgraded, roomId);
        if (!info.checkpoint) beginMigration(info);
        delete info.checkpointSeq;
      }
      writeIndexMetadata(upgraded);
      window.dispatchEvent(new Event(INDEX_META_KEY));
    }
    const pending = new Set(readIndexMetadata().scopes.filter(s => s.pendingMigration).map(s => s.roomId));
    const bookIds = new Set(loadBooks().filter(b => pending.has(b.roomId)).map(b => b.id));
    if (bookIds.size) {
      try { await publishScopes(bookIds); } catch { /* Keep carrying records and parts until acknowledged. */ }
    }
    for (let attempt = 0; attempt < 10; attempt++) {
      const current = await collectIndex(true);
      const state = current.state;
      const remaining = new Set(current.meta.scopes.filter(s => s.pendingMigration).map(s => s.roomId));
      // A rotation already in progress on an older installation can still
      // have an inline source. Preserve precisely what its last index carried.
      for (const [destination, source] of current.sources) {
        if (!remaining.has(source) || !loadBooks().some(b => b.roomId === destination)) continue;
        if (previous === undefined) previous = await previousIndex();
        const held = previous?.records.find(r => r.kind === "book" && (r.value as Book).roomId === source);
        if (!held) {
          if (previous?.v === 1) throw new Error("Waiting for the migrated ledger backup");
          continue;
        }
        state.records = state.records.filter(r => r.kind !== "book" || (r.value as Book).roomId !== source);
        state.records.push(held, ...previous!.records.filter(r => r.bookId === held.id));
        state.tombstones.push(...previous!.tombstones.filter(t => t.bookId === held.id));
      }
      for (const book of loadBooks().filter(b => remaining.has(b.roomId) && !current.sources.has(b.roomId))) {
        const scope = await collectVaultRecords({ scopeBookId: book.id, strictImages: true });
        const data = children(scope.state);
        state.records.push(...data.records);
        state.tombstones.push(...data.tombstones);
      }
      if (localStorage.getItem(METADATA_KEY) !== current.token || localStorage.getItem(INDEX_META_KEY) !== current.metaToken) continue;
      state.records.sort(compareIds);
      state.tombstones.sort(compareIds);
      return state;
    }
    throw new Error("Books changed while preparing the vault index");
  }

  function stamp() {
    // A child's latest edit can resurrect a ledger in the personal index.
    const meta = readIndexMetadata();
    const revisions = readMetadata().records;
    const edits = new Map<string, number>();
    for (const r of revisions) if (r.bookId && !r.deleted) edits.set(r.bookId, Math.max(edits.get(r.bookId) ?? 0, r.updatedAt));
    const scopes = meta.scopes.map(({ pendingPersonalRotationFrom: _, ...scope }) => scope);
    return canonical([loadBooks(), { ...meta, scopes }, revisions.filter(r => !r.bookId), [...edits].sort(),
      meta.scopes.some(s => s.pendingMigration) ? revisions : []]);
  }

  // The vault takes a local snapshot between parsing the signed index and its
  // synchronous merge. Resolve any ambiguous older pointers during that read.
  let restoring: Checkpoint | undefined;
  return {
    app: VAULT_APP,
    schema: INDEX_VAULT_SCHEMA,
    legacySchemas: [LEGACY_VAULT_SCHEMA],
    parse(value, schema) {
      const checkpoint = parseIndex(value);
      if (schema !== undefined && schema !== (checkpoint.v === 1 ? LEGACY_VAULT_SCHEMA : INDEX_VAULT_SCHEMA)) throw new Error("Invalid books vault version");
      if (schema !== undefined) restoring = checkpoint;
      return checkpoint;
    },
    async snapshot() {
      const local = await snapshot();
      const incoming = restoring;
      if (!incoming) return local;
      const token = localStorage.getItem(INDEX_META_KEY);
      incoming.records = (await resolveCheckpointActivity(incoming, readCheckpoint)).records;
      return localStorage.getItem(INDEX_META_KEY) === token ? local : snapshot();
    },
    merge: mergeIndex,
    parts: createVaultImageParts(),
    apply(next) {
      restoring = undefined;
      return applyIndex(parseIndex(next, true), readCheckpoint);
    },
    subscribe(cb) {
      let previous = stamp();
      const changed = () => {
        const next = stamp();
        if (next === previous) return;
        previous = next;
        cb();
      };
      window.addEventListener(INDEX_META_KEY, changed);
      const off = subscribeBooks(changed);
      return () => { off(); window.removeEventListener(INDEX_META_KEY, changed); };
    },
  };
}
