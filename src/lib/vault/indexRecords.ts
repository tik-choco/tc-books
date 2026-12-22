import type { ScopeConfig } from "@tik-choco/mistvault";
import type { Book } from "../../types";
import { validBookRoom } from "../bookRoom";
import { compareIds, mergeValidatedRecords, parseVaultState, parseVaultTombstone, type VaultRecord, type VaultState, type VaultTombstone } from "./adapter";
import { checkpointOf, newerConfig, newerHint, preferredCheckpoint, scopeHint, scopeSetting, type LedgerCheckpoint, type Rotation, type ScopeHint } from "./indexMetadata";
import { clampStamp, FUTURE_WINDOW } from "./metadata";

export interface IndexRecord extends VaultRecord { cfg?: ScopeConfig; hint?: ScopeHint; contentAt?: number; checkpointSeq?: number; checkpointAt?: number }
export interface IndexTombstone extends VaultTombstone { roomId?: string }
export interface Checkpoint {
  v: 1 | 2;
  records: IndexRecord[];
  tombstones: IndexTombstone[];
  rotations: Rotation[];
}

function invalid(): never { throw new Error("Invalid books vault index"); }

function parseConfig(value: unknown, roomId: string): ScopeConfig {
  const setting = scopeSetting(value, roomId) ?? invalid();
  const { rev, by } = value as ScopeConfig;
  if (!Number.isSafeInteger(rev) || rev < 0 || typeof by !== "string" || !by || by.length > 128) return invalid();
  return { ...setting, rev, by };
}

export function parseIndex(value: unknown, mergedLegacy = false): Checkpoint {
  if (!value || typeof value !== "object" || !("v" in value)) return invalid();
  const legacy = value.v === 1 && mergedLegacy;
  if (value.v === 1 && !legacy) return { ...parseVaultState(value, true), rotations: [] };
  const { v, records, tombstones, rotations = [], pendingRotations: _obsolete, ...rest } = value as Checkpoint & { pendingRotations?: unknown };
  if ((!legacy && v !== 2) || !Array.isArray(records) || !Array.isArray(tombstones) || records.length + tombstones.length > 100000) return invalid();
  const ceiling = Date.now() + FUTURE_WINDOW;
  const fields = new Map<string, Pick<IndexRecord, "cfg" | "hint" | "contentAt" | "checkpointSeq" | "checkpointAt">>();
  const stripped = records.map(({ cfg, hint, contentAt, checkpointSeq, checkpointAt, ...r }) => {
    if (r.kind === "book") {
      const roomId = (r.value as Book)?.roomId;
      if ((!legacy || roomId !== undefined) && !validBookRoom(roomId)) return invalid();
      if (checkpointSeq !== undefined && (!Number.isSafeInteger(checkpointSeq) || checkpointSeq < 0)) return invalid();
      const config = cfg === undefined ? undefined : parseConfig(cfg, roomId);
      const fallback = hint !== undefined ? hint : config?.rev === 0 ? config : undefined;
      fields.set(r.id, { ...(config?.rev && { cfg: config }), ...(fallback !== undefined && { hint: scopeHint(fallback, roomId, ceiling) ?? invalid() }),
        ...(contentAt !== undefined && { contentAt: clampStamp(contentAt, ceiling) }), ...(checkpointSeq && { checkpointSeq }),
        ...(checkpointSeq && checkpointAt !== undefined && { checkpointAt: clampStamp(checkpointAt, ceiling) }) });
    } else if (cfg !== undefined || hint !== undefined || contentAt !== undefined || checkpointSeq !== undefined || checkpointAt !== undefined) return invalid();
    return r;
  });
  // A room deletion can coexist with its revived book, or with a different room under the same local ID.
  const scoped: IndexTombstone[] = [];
  const ordinary = tombstones.filter(t => {
    if (t.roomId === undefined) return true;
    const { roomId, ...item } = t;
    if (!validBookRoom(roomId) || item.kind !== "book") return invalid();
    scoped.push({ ...parseVaultTombstone(item, ceiling, true), roomId });
    return false;
  });
  const state = parseVaultState({ ...rest, v: 1, records: stripped, tombstones: ordinary }, true);
  if (!Array.isArray(rotations) || rotations.length > 100000) return invalid();
  const edges = rotations.map(({ oldRoomId, newRoomId, at }) => {
    if (!validBookRoom(oldRoomId) || !validBookRoom(newRoomId) || oldRoomId === newRoomId) return invalid();
    return { oldRoomId, newRoomId, at: clampStamp(at, ceiling) };
  });
  return { ...state, v: legacy ? 1 : 2, records: state.records.map(r => r.kind === "book" ? { ...r, ...fields.get(r.id) } : r),
    tombstones: [...state.tombstones, ...scoped], rotations: edges };
}

export function rotationTargets(rotations: Rotation[]) {
  const edges = new Map(rotations.map(r => [r.oldRoomId, r.newRoomId]));
  for (const start of edges.keys()) {
    const path = new Set<string>();
    let room = start;
    while (edges.has(room)) {
      if (path.has(room)) return invalid();
      path.add(room);
      room = edges.get(room)!;
    }
    for (const old of path) edges.set(old, room);
  }
  return edges;
}

export function mergeRotations(edges: Rotation[]) {
  const byRoom = new Map<string, Rotation>();
  for (const edge of edges) {
    const old = byRoom.get(edge.oldRoomId);
    if (!old || edge.at > old.at || edge.at === old.at && edge.newRoomId > old.newRoomId) byRoom.set(edge.oldRoomId, edge);
  }
  return [...byRoom.values()].sort((x, y) => compare(x.oldRoomId, y.oldRoomId));
}

function compare(a: string, b: string) { return a < b ? -1 : a > b ? 1 : 0; }

export function keepRoomDeletion(cutoffs: Map<string, IndexTombstone>, roomId: string, id: string, deletedAt: number) {
  const previous = cutoffs.get(roomId);
  if (!previous || deletedAt > previous.deletedAt || deletedAt === previous.deletedAt && id < previous.id)
    cutoffs.set(roomId, { kind: "book", bookId: "", roomId, id, deletedAt });
}

interface Identity {
  room: string;
  book: Book;
  updatedAt: number;
  contentAt: number;
  checkpoint?: LedgerCheckpoint;
  activityKnown: boolean;
  cfg?: ScopeConfig;
  hint?: ScopeHint;
}

export function mergeIndex(a: Checkpoint, b: Checkpoint): Checkpoint {
  const rotations = mergeRotations([...a.rotations, ...b.rotations]);
  const redirects = rotationTargets(rotations);
  const roomOf = (room: string) => redirects.get(room) ?? room;
  const identities = new Map<string, Identity>();
  const knownLegacy = new Map<string, string>();
  const roomByLocalId = new Map<string, string | null>();
  const legacyKey = (book: Book) => JSON.stringify([book.id, Date.parse(book.createdAt)]);
  for (const r of [...a.records, ...b.records]) {
    if (r.kind !== "book") continue;
    const book = r.value as Book;
    if (book.roomId) {
      const key = legacyKey(book), room = roomOf(book.roomId);
      if (!knownLegacy.has(key) || room < knownLegacy.get(key)!) knownLegacy.set(key, room);
      if (!roomByLocalId.has(book.id)) roomByLocalId.set(book.id, room);
      else if (roomByLocalId.get(book.id) !== room) roomByLocalId.set(book.id, null);
    }
  }
  const sources = [a, b].map(state => {
    const rooms = new Map<string, string>();
    for (const r of state.records) {
      if (r.kind !== "book") continue;
      const book = r.value as Book;
      // A v1 identity is provisional until apply creates its random room.
      const room = book.roomId ? roomOf(book.roomId) : knownLegacy.get(legacyKey(book)) ?? roomByLocalId.get(book.id) ?? legacyKey(book);
      rooms.set(r.id, room);
      const identity: Identity = identities.get(room) ?? { room, book, updatedAt: 0, contentAt: 0, activityKnown: false };
      const order = Date.parse(book.createdAt) - Date.parse(identity.book.createdAt) || compare(book.id, identity.book.id);
      if (order < 0) identity.book = book;
      identity.updatedAt = Math.max(identity.updatedAt, r.updatedAt);
      identity.contentAt = Math.max(identity.contentAt, r.contentAt ?? 0);
      identity.activityKnown ||= r.contentAt !== undefined || state.v === 1;
      if (book.roomId === room && r.cfg && newerConfig(r.cfg, identity.cfg)) identity.cfg = r.cfg;
      if (book.roomId === room && r.hint && newerHint(r.hint, identity.hint)) identity.hint = r.hint;
      if (book.roomId === room) identity.checkpoint = preferredCheckpoint(identity.checkpoint, checkpointOf(r));
      identities.set(room, identity);
    }
    for (const r of state.records) {
      const identity = identities.get(rooms.get(r.bookId)!);
      if (identity) identity.contentAt = Math.max(identity.contentAt, r.updatedAt);
    }
    return { state, rooms };
  });
  // Assign storage IDs only after grouping by scope. A child's local ID is interpreted within its own input.
  const used = new Set([...identities.values()].map(i => i.book.id));
  const ids = new Map<string, string>();
  const claimed = new Set<string>();
  for (const i of [...identities.values()].sort((x, y) => y.contentAt - x.contentAt || (y.checkpoint?.checkpointSeq ?? 0) - (x.checkpoint?.checkpointSeq ?? 0) ||
    Number(x.activityKnown) - Number(y.activityKnown) || y.updatedAt - x.updatedAt ||
    Date.parse(x.book.createdAt) - Date.parse(y.book.createdAt) || compare(x.room, y.room))) {
    let id = i.book.id;
    if (claimed.has(id)) {
      if (!i.contentAt && !i.checkpoint && i.activityKnown) continue;
      const suffix = validBookRoom(i.room) ? i.room : "legacy-" + Date.parse(i.book.createdAt);
      const base = id.slice(0, 170) + "~" + suffix;
      id = base;
      for (let n = 2; used.has(id); n++) id = base + "~" + n;
      used.add(id);
    }
    claimed.add(id);
    ids.set(i.room, id);
  }
  const records: VaultRecord[] = [];
  const ordinary: VaultTombstone[] = [];
  const cutoffs = new Map<string, IndexTombstone>();
  const legacyContent = new Map<string, number>();
  for (const { state, rooms } of sources) {
    const idOf = (id: string) => ids.get(rooms.get(id)!) ?? id;
    for (const { cfg: _cfg, hint: _hint, contentAt: _at, checkpointSeq: _seq, checkpointAt: _checkpointAt, ...r } of state.records) {
      if (r.kind === "book" && rooms.has(r.id)) {
        const room = rooms.get(r.id)!;
        const id = ids.get(room);
        if (!id) continue;
        const book = r.value as Book;
        records.push({ ...r, id, value: { ...book, id, ...(validBookRoom(room) && { roomId: room }), createdAt: identities.get(room)!.book.createdAt,
          ...(book.roomId && book.roomId !== room && { shared: false }) } });
      } else if (r.kind === "active") records.push({ ...r, value: idOf(r.value as string) });
      else {
        const bookId = idOf(r.bookId);
        records.push({ ...r, bookId });
        if (bookId) legacyContent.set(bookId, Math.max(legacyContent.get(bookId) ?? 0, r.updatedAt));
      }
    }
    for (const t of state.tombstones) {
      if (t.kind !== "book") {
        if (!rooms.has(t.bookId) || ids.has(rooms.get(t.bookId)!)) ordinary.push({ ...t, bookId: idOf(t.bookId) });
        continue;
      }
      // Old checkpoints only knew the local ID. Resolve it when either registry still knows the room.
      const room = t.roomId ? roomOf(t.roomId) : rooms.get(t.id) ?? sources.find(s => s.rooms.has(t.id))?.rooms.get(t.id);
      if (!validBookRoom(room)) { ordinary.push(t); continue; }
      keepRoomDeletion(cutoffs, room, ids.get(room) ?? t.id, t.deletedAt);
    }
  }
  const deaths = new Map<string, number>();
  for (const t of ordinary) if (t.kind === "book") deaths.set(t.id, Math.max(deaths.get(t.id) ?? -1, t.deletedAt));
  for (const [room, t] of cutoffs) if (ids.has(room)) deaths.set(ids.get(room)!, t.deletedAt);
  const byId = new Map([...ids].map(([room, id]) => [id, identities.get(room)!]));
  // A book with issued receipts survives a deletion made by an older version of the app.
  const withReceipts = new Set(records.filter(r => r.kind === "receiptEvent").map(r => r.bookId));
  const merged = mergeValidatedRecords([{ v: 1, records: records.filter(r => {
    if (r.kind === "receiptEvent" || r.kind === "book" && withReceipts.has(r.id)) return true;
    if (r.bookId) return r.updatedAt > (deaths.get(r.bookId) ?? -1);
    if (r.kind !== "book") return true;
    return Math.max(r.updatedAt, byId.get(r.id)?.contentAt ?? 0) > (deaths.get(r.id) ?? -1);
  }), tombstones: ordinary }]);
  const scoped = [...cutoffs.values()].sort((x, y) => compare(x.roomId!, y.roomId!));
  return { ...merged, v: a.v === 1 || b.v === 1 ? 1 : 2, rotations,
    tombstones: [...merged.tombstones, ...scoped].sort(compareIds), records: merged.records.map(r => {
      if (r.kind !== "book") return r;
      const info = byId.get(r.id);
      const known = info?.contentAt || legacyContent.get(r.id) || (info?.activityKnown ? 0 : undefined);
      const death = deaths.get(r.id);
      const contentAt = withReceipts.has(r.id) && death !== undefined ? Math.max(known ?? 0, death + 1) : known;
      return { ...r, ...(info?.checkpoint ?? (info?.cfg ? { cfg: info.cfg } : info?.hint && { hint: info.hint })),
        ...(contentAt !== undefined && { contentAt }) };
    }) };
}

export function bareRecords(state: Checkpoint): VaultState {
  const live = new Set(state.records.filter(r => r.kind === "book").map(r => r.id));
  return mergeValidatedRecords([{ v: 1, records: state.records.map(({ cfg: _cfg, hint: _hint, contentAt: _at, checkpointSeq: _seq, checkpointAt: _checkpointAt, ...r }) => r),
    tombstones: state.tombstones.filter(t => !t.roomId || !live.has(t.id)).map(({ roomId: _room, ...t }) => t) }]);
}
