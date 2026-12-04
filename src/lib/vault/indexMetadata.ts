import { validVaultRoom, type ScopeConfig } from "@tik-choco/mistvault";
import type { IndexRecord } from "./indexRecords";

export type ScopeSetting = Pick<ScopeConfig, "mode" | "room">;
export interface ScopeHint extends ScopeSetting { at?: number; verified?: true }

// A sequence number belongs to one provider of one ledger. Keep its restore
// instructions together, even while the live vault is opening another provider.
export interface LedgerCheckpoint { cfg?: ScopeConfig; hint?: ScopeHint; checkpointSeq: number; checkpointAt?: number }

export function checkpointOf(record: IndexRecord): LedgerCheckpoint | undefined {
  const setting = record.cfg ?? record.hint;
  if (record.checkpointSeq && setting && setting.mode !== "off")
    return { ...(record.cfg ? { cfg: record.cfg } : { hint: record.hint }), checkpointSeq: record.checkpointSeq,
      ...(record.checkpointAt !== undefined && { checkpointAt: record.checkpointAt }) };
}

export function sameSetting(a: ScopeSetting | undefined, b: ScopeSetting | undefined) {
  return !!a && a.mode === b?.mode && a.room === b.room;
}

export function preferredCheckpoint(a?: LedgerCheckpoint, b?: LedgerCheckpoint) {
  if (!a || !b) return a ?? b;
  if (a.checkpointAt === undefined || b.checkpointAt === undefined) {
    if (!sameSetting(a.cfg ?? a.hint, b.cfg ?? b.hint)) throw new Error("Waiting for ledger checkpoint activity");
    // Older indexes have a sequence but no snapshot activity. Within one
    // provider the sequence still identifies the later head.
    if (a.checkpointSeq !== b.checkpointSeq) return a.checkpointSeq > b.checkpointSeq ? a : b;
  }
  const activity = (a.checkpointAt ?? -1) - (b.checkpointAt ?? -1);
  if (activity) return activity > 0 ? a : b;
  if (a.checkpointSeq !== b.checkpointSeq) return a.checkpointSeq > b.checkpointSeq ? a : b;
  const left = (a.cfg ?? a.hint)!, right = (b.cfg ?? b.hint)!;
  if (left.mode !== right.mode) return left.mode > right.mode ? a : b;
  if (left.room !== right.room) return left.room > right.room ? a : b;
  // Only the description of an identical provider and checkpoint is still tied.
  if (a.cfg || b.cfg) return a.cfg && newerConfig(a.cfg, b.cfg) ? a : b;
  return newerHint(a.hint!, b.hint) ? a : b;
}

export function scopeSetting(value: unknown, roomId: string): ScopeSetting | undefined {
  if (!value || typeof value !== "object") return;
  const { mode, room } = value as ScopeSetting;
  if (mode === "custom" ? validVaultRoom(room) && room !== roomId : (mode === "off" || mode === "auto") && room === "")
    return { mode, room };
}

export interface Rotation { oldRoomId: string; newRoomId: string; at: number }
// The previous registry record stays local until the replacement has a checkpoint.
export interface LocalRotation extends Rotation { previous?: IndexRecord }

export function scopeHint(value: unknown, roomId: string, ceiling: number): ScopeHint | undefined {
  const setting = scopeSetting(value, roomId);
  if (!setting) return;
  const { at, verified } = value as ScopeHint;
  return { ...setting, ...(Number.isFinite(at) && { at: Math.max(0, Math.min(ceiling, Math.trunc(at!))) }),
    ...(verified === true && setting.mode !== "off" && { verified: true }) };
}

export function newerHint(a: ScopeHint, b?: ScopeHint) {
  if (!b) return true;
  if (a.verified !== b.verified) return a.verified === true;
  if ((a.at ?? 0) !== (b.at ?? 0)) return (a.at ?? 0) > (b.at ?? 0);
  return a.mode > b.mode || a.mode === b.mode && a.room > b.room;
}

export interface ScopeInfo {
  roomId: string;
  config?: ScopeConfig;
  // Cleared when the personal backup refers to this ledger's checkpoint.
  pendingPersonalRotationFrom?: string;
  // Locally materialized defaults can follow a subsequently linked v1 personal vault.
  fromDefault?: boolean;
  joined?: boolean;
  setting?: ScopeHint;
  pendingMigration?: boolean;
  handoffGeneration?: string;
  contentAt?: number;
  checkpointSeq?: number;
  checkpoint?: LedgerCheckpoint;
  // An index restore can discover the provider before its ledger has downloaded.
  needsRestore?: boolean;
  deletion?: { id: string; deletedAt: number };
}

export function beginMigration(info: ScopeInfo) {
  info.pendingMigration = true;
  advanceHandoff(info);
}

export function advanceHandoff(info: ScopeInfo) {
  info.handoffGeneration = crypto.randomUUID();
}

export interface IndexMetadata { initialized?: boolean; scopes: ScopeInfo[]; rotations: Rotation[]; pendingRotations?: LocalRotation[] }
export const INDEX_META_KEY = "tc-books:index-metadata-v2";

export function revokedBookRooms(meta = readIndexMetadata()): Set<string> {
  return new Set([...meta.rotations, ...(meta.pendingRotations ?? [])].map(edge => edge.oldRoomId));
}

export function readIndexMetadata(): IndexMetadata {
  const raw = localStorage.getItem(INDEX_META_KEY);
  const meta: IndexMetadata = raw ? JSON.parse(raw) : { scopes: [], rotations: [] };
  // Older invite links were stored as if their recipient had authored revision zero.
  for (const info of meta.scopes) {
    if (info.config?.rev === 0) {
      const { mode, room } = info.config;
      info.setting ??= { mode, room };
      delete info.config;
    }
    if (info.setting) info.setting = scopeHint(info.setting, info.roomId, Number.MAX_SAFE_INTEGER);
  }
  return meta;
}

export function scopeInfo(meta: IndexMetadata, roomId: string): ScopeInfo {
  let info = meta.scopes.find(scope => scope.roomId === roomId);
  if (!info) { info = { roomId }; meta.scopes.push(info); }
  return info;
}

export function writeIndexMetadata(meta: IndexMetadata) {
  localStorage.setItem(INDEX_META_KEY, JSON.stringify(meta));
}

export function updateScopeInfo(roomId: string, update: (info: ScopeInfo) => void) {
  const meta = readIndexMetadata();
  update(scopeInfo(meta, roomId));
  writeIndexMetadata(meta);
  window.dispatchEvent(new Event(INDEX_META_KEY));
}

export function newerConfig(a: ScopeConfig, b?: ScopeConfig) {
  return !b || a.rev > b.rev || (a.rev === b.rev && a.by > b.by);
}
