import { deriveAutoRoom, derivePartKeys, EscrowClient, PART_SCHEMA, type ScopeVaultManagerOptions, type ScopeVaultView } from "@tik-choco/mistvault";
import { loadBooks } from "../store";
import { canonical, VAULT_APP, type VaultState } from "./adapter";
import { advanceHandoff, INDEX_META_KEY, preferredCheckpoint, readIndexMetadata, revokedBookRooms, sameSetting, scopeInfo, updateScopeInfo, writeIndexMetadata, type LedgerCheckpoint, type ScopeHint } from "./indexMetadata";
import { mergeRotations, rotationTargets } from "./indexRecords";
import { LEDGER_VAULT_SCHEMA, parseLedgerState } from "./ledger";
import type { VaultAdapter } from "./types";

function activityOf(state: VaultState) {
  let latest = 0;
  for (const record of state.records) latest = Math.max(latest, record.updatedAt);
  for (const tombstone of state.tombstones) latest = Math.max(latest, tombstone.deletedAt);
  return latest;
}

interface SnapshotStamp { room: string; generation?: string; activity: number }

export function trackLedgerCheckpoints(bookId: string, roomId: string, adapter: VaultAdapter<VaultState>,
  getView: () => ScopeVaultView | undefined, transportFor: ScopeVaultManagerOptions["transportFor"]) {
  let saving: (SnapshotStamp & { seq: number }) | undefined;
  let restoring: SnapshotStamp | undefined;
  const generation = () => readIndexMetadata().scopes.find(s => s.roomId === roomId)?.handoffGeneration;
  return {
    adapter: {
      ...adapter,
      async snapshot() {
        const view = getView();
        if (view) await restoreCheckpointSource(bookId, roomId, view, adapter, transportFor);
        const before = generation();
        const snapshot = await adapter.snapshot();
        // The session reads again after the PUT to detect concurrent edits. Only
        // its first snapshot in this save attempt went to the provider.
        if (!saving && view?.status === "saving" && getView()?.status === "saving") {
          saving = { room: view.room, seq: view.lastSeq + 1, generation: before, activity: activityOf(snapshot) };
        }
        return snapshot;
      },
      parse(value: unknown, schema?: string) {
        const remote = adapter.parse(value, schema);
        const view = getView();
        if (view?.status === "restoring")
          restoring = { room: view.room, generation: generation(), activity: activityOf(remote) };
        return remote;
      },
    },
    observe(view: ScopeVaultView, key: string | undefined, storage: Storage) {
      if (view.status !== "saving" && view.status !== "saved") saving = undefined;
      if (view.status !== "restoring" && view.status !== "restored") restoring = undefined;
      if (!key) return;
      if (view.status === "saved" && saving) {
        const snapshot = saving;
        saving = undefined;
        if (snapshot.seq === view.lastSeq) acknowledgeLedgerCheckpoint(roomId, view, key, storage, snapshot);
      } else if (view.status === "restored" && restoring) {
        const snapshot = restoring;
        restoring = undefined;
        acknowledgeLedgerCheckpoint(roomId, view, key, storage, snapshot);
      }
    },
  };
}

function acknowledgeLedgerCheckpoint(roomId: string, view: ScopeVaultView, key: string, storage: Storage, snapshot: SnapshotStamp) {
  if (!view.lastSeq || !view.room || view.parts.omitted || (view.status !== "saved" && view.status !== "restored")) return;
  const state = JSON.parse(storage.getItem(key) ?? "null");
  if (!state?.lastHash || state.lastSeq !== view.lastSeq || !state.scope?.endsWith("\n" + view.room)) return;
  const meta = readIndexMetadata();
  const info = scopeInfo(meta, roomId);
  if (view.room !== snapshot.room || snapshot.generation !== info.handoffGeneration) return;
  if (info.checkpointSeq && !info.checkpoint) return;
  const hint = info.setting;
  const pending = meta.pendingRotations ?? [];
  const saved = view.status === "saved" && !state.dirty;
  const previous = info.checkpoint;
  const sameProvider = sameSetting(previous?.cfg ?? previous?.hint, view.config);
  if (info.needsRestore && (!sameProvider || view.lastSeq < previous!.checkpointSeq)) return;
  // Restoring establishes where an invited ledger already lives. Moving a
  // backup needs a complete save, including local edits and receipt images.
  if (!saved && (view.status !== "restored" || info.pendingMigration || pending.some(r => r.newRoomId === roomId) ||
    (previous && !sameProvider))) return;
  const { mode, room } = view.config;
  const setting: ScopeHint = sameSetting(hint, view.config) ? { ...hint!, mode, room } : { mode, room };
  if (view.status === "restored" && !view.config.rev) {
    setting.verified = true;
    info.setting = setting;
  }
  const next = { ...(view.config.rev ? { cfg: view.config } : { hint: setting }), checkpointSeq: view.lastSeq, checkpointAt: snapshot.activity };
  if (canonical(preferredCheckpoint(previous, next)) !== canonical(next)) return;
  const targets = rotationTargets(pending);
  const completed = pending.filter(edge => targets.get(edge.oldRoomId) === roomId);
  if (canonical(next) === canonical(previous) && !info.pendingMigration && !info.needsRestore && !completed.length) return;
  info.checkpoint = next;
  delete info.needsRestore;
  delete info.checkpointSeq;
  delete info.pendingMigration;
  if (completed.length) {
    meta.rotations = mergeRotations([...meta.rotations, ...completed.map(({ oldRoomId, newRoomId, at }) => ({ oldRoomId, newRoomId, at }))]);
    meta.pendingRotations = pending.filter(edge => !completed.includes(edge));
  }
  writeIndexMetadata(meta);
  window.dispatchEvent(new Event(INDEX_META_KEY));
}

type TransportFor = ScopeVaultManagerOptions["transportFor"];

async function withCheckpointSource<T>(roomId: string, checkpoint: LedgerCheckpoint, transportFor: TransportFor,
  use: (source: VaultState, seq: number, client: EscrowClient) => T | Promise<T>) {
  const setting = checkpoint.cfg ?? checkpoint.hint;
  if (!setting || setting.mode === "off") throw new Error("Missing ledger backup provider");
  const provider = setting.mode === "auto" ? await deriveAutoRoom(VAULT_APP, roomId) : setting.room;
  const client = new EscrowClient(transportFor(provider), provider);
  try {
    if (!await client.waitForProvider(2000)) throw new Error("Waiting for the previous ledger provider");
    const latest = await client.fetchLatest(VAULT_APP, roomId);
    if (!latest || latest.head.schema !== LEDGER_VAULT_SCHEMA || latest.head.seq < checkpoint.checkpointSeq)
      throw new Error("Waiting for the referenced ledger checkpoint");
    return await use(parseLedgerState(JSON.parse(new TextDecoder().decode(latest.plaintext))), latest.head.seq, client);
  } finally { client.dispose(); }
}

export function readCheckpointActivity(roomId: string, checkpoint: LedgerCheckpoint, transportFor: TransportFor) {
  return withCheckpointSource(roomId, checkpoint, transportFor, (source, seq) =>
    ({ ...checkpoint, checkpointSeq: seq, checkpointAt: activityOf(source) }));
}

async function restoreCheckpointSource(bookId: string, roomId: string, view: ScopeVaultView,
  adapter: VaultAdapter<VaultState>, transportFor: TransportFor) {
  const info = readIndexMetadata().scopes.find(s => s.roomId === roomId);
  if (!info?.checkpoint) return;
  const checkpoint = info.checkpoint;
  const sameProvider = sameSetting(checkpoint.cfg ?? checkpoint.hint, view.config);
  const unmeasuredSwitch = !sameProvider && checkpoint.checkpointAt === undefined;
  if ((!info.needsRestore && !unmeasuredSwitch) || (sameProvider && view.status !== "saving")) return;
  const stillNeeded = () => {
    const meta = readIndexMetadata();
    const current = meta.scopes.find(s => s.roomId === roomId);
    return !revokedBookRooms(meta).has(roomId) && loadBooks().some(b => b.id === bookId && b.roomId === roomId) &&
      (current?.needsRestore || unmeasuredSwitch) && canonical(current?.checkpoint) === canonical(checkpoint);
  };
  await withCheckpointSource(roomId, checkpoint, transportFor, async (source, seq, client) => {
    if (!stillNeeded()) return;
    const parts = adapter.parts;
    if (parts) for (const part of parts.list(source)) {
      if (await parts.has(part.id)) continue;
      const image = await client.fetchLatestWithKeys(await derivePartKeys(VAULT_APP, roomId, part.id));
      if (!image || image.head.schema !== PART_SCHEMA) throw new Error("Waiting for the previous ledger's receipt image");
      if (!stillNeeded()) return;
      await parts.write(part.id, image.plaintext);
    }
    if (!stillNeeded()) return;
    await adapter.apply(source);
    if (stillNeeded()) updateScopeInfo(roomId, current => {
      current.checkpoint = { ...checkpoint, checkpointAt: activityOf(source), checkpointSeq: seq };
      delete current.needsRestore;
      advanceHandoff(current);
    });
  });
}
