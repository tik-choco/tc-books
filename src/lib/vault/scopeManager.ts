import {
  createScopeVaultManager, defaultAppState, defaultScopeConfig, deriveAutoRoom, deriveEscrowKeys, EscrowClient, headHash, loadAppState, loadSettings, sha256, subscribeSettings, utf8,
  type ScopeVault, type ScopeVaultManagerOptions, type ScopeVaultView,
} from "@tik-choco/mistvault";
import type { Book } from "../../types";
import { broadcastVaultCfg, isWriter, setVaultCfgHandler } from "../ledgerNetwork";
import { getActiveBookId, joinBookByRoomId, loadBooks, setBookSharing, subscribeBooks } from "../store";
import { LEGACY_VAULT_SCHEMA, VAULT_APP, type VaultState } from "./adapter";
import { createScopeVaultAdapter } from "./ledger";
import { readCheckpointActivity, trackLedgerCheckpoints } from "./ledgerCheckpoint";

import { INDEX_VAULT_SCHEMA, reconcileDuplicateBooks } from "./indexAdapter";
import { checkpointOf, INDEX_META_KEY, newerConfig, readIndexMetadata, revokedBookRooms, sameSetting, updateScopeInfo, writeIndexMetadata, type LedgerCheckpoint, type ScopeSetting } from "./indexMetadata";
import { parseIndex, rotationTargets } from "./indexRecords";
type Options = Pick<ScopeVaultManagerOptions, "nodeId" | "transportFor" | "storage">;

async function scopeStateKey(roomId: string) {
  const hash = await sha256(utf8(`${VAULT_APP}\n${roomId}`));
  return `tc-vault:scope:${VAULT_APP}:${hash.slice(0, 32)}:v1`;
}

export function createLedgerVaults({ nodeId, transportFor, storage }: Options) {
  const manager = createScopeVaultManager<VaultState>({ app: VAULT_APP, nodeId, transportFor, storage });
  type Entry = ReturnType<typeof trackLedgerCheckpoints> & { bookId: string; initialHint?: ScopeSetting; stateKey?: string; canRemove?: boolean; retired?: boolean; detach?: () => void };
  const entries = new Map<string, Entry>();
  const retiring = new Map<string, { previous: ScopeVaultView; settings: ReturnType<typeof loadSettings> }>();
  const readinessListeners = new Set<() => void>();
  const canRemove = (roomId: string) => {
    const info = readIndexMetadata().scopes.find(s => s.roomId === roomId);
    return entries.get(roomId)?.canRemove === true && !info?.pendingMigration && !info?.needsRestore;
  };
  const personalBackupEnabled = (settings = loadSettings(storage)) =>
    Boolean(settings.code && settings.mode !== "off" && loadAppState(VAULT_APP, storage).enabled);

  function isStoppingSharing(roomId: string) {
    const meta = readIndexMetadata();
    const info = meta.scopes.find(scope => scope.roomId === roomId);
    return Boolean(info?.pendingPersonalRotationFrom && personalBackupEnabled() ||
      (info?.config ?? info?.setting)?.mode !== "off" && meta.pendingRotations?.some(r => r.newRoomId === roomId));
  }

  // mistvault resolves defaultConfig only when opening a scope without a stored config.
  // A later invite can replace that local default without authoring a peer revision.
  async function reopenWithHint(roomId: string, vault: ScopeVault) {
    const key = await scopeStateKey(roomId);
    if (manager.get(roomId) !== vault) return;
    const entry = entries.get(roomId)!;
    const info = readIndexMetadata().scopes.find(s => s.roomId === roomId);
    const live = vault.getView().config;
    const hint = info?.setting;
    if (info?.config || live.rev > 0 || !hint) return;
    const area = storage ?? localStorage;
    const saved = JSON.parse(area.getItem(key) ?? "null");
    if (saved?.cfg?.rev > 0) return;
    if (saved) {
      delete saved.cfg;
      const state = sameSetting(live, hint) ? saved : { ...defaultAppState(), providerSeen: saved.providerSeen };
      area.setItem(key, JSON.stringify(state));
    }
    entry.retired = true;
    entry.detach?.();
    entries.delete(roomId);
    sync();
  }

  function sync() {
    const meta = readIndexMetadata();
    const revoked = revokedBookRooms(meta);
    const books = loadBooks().filter(book => !revoked.has(book.roomId));
    const infoByRoom = new Map(meta.scopes.map(info => [info.roomId, info]));
    const activeId = getActiveBookId();
    const scopes = new Map(books.map(book => [book.roomId, book]));
    const active = books.find(book => book.id === activeId);
    if (active) scopes.set(active.roomId, active);
    for (const [roomId, entry] of entries) {
      if (scopes.get(roomId)?.id === entry.bookId) continue;
      entry.retired = true;
      entry.detach?.();
      entries.delete(roomId);
    }
    const scopesToOpen = [...scopes.values()].map(({ id, roomId }) => {
      const info = infoByRoom.get(roomId);
      let entry = entries.get(roomId);
      if (!entry) {
        const adapter = createScopeVaultAdapter(id, roomId);
        entry = { bookId: id, initialHint: info?.setting,
          ...trackLedgerCheckpoints(id, roomId, adapter, () => manager.get(roomId)?.getView(), transportFor) };
        entries.set(roomId, entry);
      }
      const setting = info?.config ?? info?.setting;
      return {
        roomId, adapter: entry.adapter,
        isWriter: () => !entry.retired && isWriter(roomId) && !revokedBookRooms().has(roomId) &&
          loadBooks().some(book => book.id === id && book.roomId === roomId),
        defaultConfig: () => setting ?? defaultScopeConfig(storage),
      };
    });
    manager.sync(scopesToOpen);
    for (const [roomId, entry] of entries) {
      const vault = manager.get(roomId)!;
      const info = infoByRoom.get(roomId);
      if (info?.config) vault.receiveConfig(info.config, info.config.by);
      const current = vault.getView().config;
      if (info?.joined && info.setting && !current.rev &&
        (current.by || !sameSetting(entry.initialHint, info.setting) || !sameSetting(current, info.setting))) {
        void reopenWithHint(roomId, vault).catch(error => console.warn("tc-books: could not apply invite provider", error));
      }
      if (entry.detach) continue;
      let receiving = false;
      const remember = (cfg: ReturnType<typeof vault.getView>["config"]) => {
        const saved = readIndexMetadata().scopes.find(s => s.roomId === roomId)?.config;
        if (!newerConfig(cfg, saved)) return;
        updateScopeInfo(roomId, s => { s.config = cfg; delete s.fromDefault; });
      };
      const offConfig = vault.onConfig(cfg => {
        if (!cfg.rev) return;
        remember(cfg);
        if (!receiving) broadcastVaultCfg(roomId, cfg);
      });
      setVaultCfgHandler(roomId, {
        current() {
          const { config } = vault.getView();
          return config.rev > 0 && config.by ? config : null;
        },
        receive(cfg, from) {
          receiving = true;
          try { return vault.receiveConfig(cfg, from); }
          finally { receiving = false; }
        },
      });
      const observe = (view: ScopeVaultView) => {
        // Opening a provider starts a fresh head lookup, even if this device has a saved watermark.
        const ready = view.mode === "off" || view.status === "restored" || view.status === "upToDate" ||
          view.status === "saved" || (view.status !== "searching" && entry.canRemove === true);
        if (ready !== entry.canRemove) {
          entry.canRemove = ready;
          for (const cb of readinessListeners) cb();
        }
        entry.observe(view, entry.stateKey, storage ?? localStorage);
      };
      const offCheckpoint = vault.subscribe(observe);
      observe(vault.getView());
      entry.detach = () => { offConfig(); offCheckpoint(); setVaultCfgHandler(roomId, null); };
      void scopeStateKey(roomId).then(key => {
        if (entries.get(roomId) !== entry) return;
        entry.stateKey = key;
        observe(vault.getView());
      });
      const config = vault.getView().config;
      if (config.rev > 0 && config.by) remember(config);
      else if (info?.setting && info.joined === false) vault.configure(info.setting.mode, info.setting.room);
      else if (!(info?.joined ?? scopes.get(roomId)?.shared)) {
        void vault.materializeDefault().then(authored => {
          const cfg = vault.getView().config;
          if (authored && !info?.setting && cfg.by === nodeId && cfg.rev === 1 && manager.get(roomId) === vault) {
            updateScopeInfo(roomId, s => { s.fromDefault = true; });
          }
        });
      }
      vault.changed();
    }
  }

  async function deleteOldHead(roomId: string, previous: ScopeVaultView) {
    if (!previous.room || !previous.lastSeq || previous.savedAt <= previous.restoredAt) return;
    const raw = (storage ?? localStorage).getItem(await scopeStateKey(roomId));
    const state = JSON.parse(raw ?? "null");
    if (state?.lastSeq !== previous.lastSeq || state.savedAt !== previous.savedAt || state.savedAt <= state.restoredAt || !state.lastHash) return;
    const client = new EscrowClient(transportFor(previous.room), previous.room);
    try {
      if (!await client.waitForProvider(2000)) return;
      const keys = await deriveEscrowKeys(VAULT_APP, roomId);
      const head = await client.getHead(keys.slot);
      if (head && head.seq === previous.lastSeq && await headHash(head) === state.lastHash) await client.deleteSlot(VAULT_APP, roomId, head);
    } finally { client.dispose(); }
  }

  async function readPersonalHead(settings = loadSettings(storage)) {
    if (!settings.code || settings.mode === "off") return null;
    const provider = settings.mode === "custom" ? settings.room : await deriveAutoRoom("tc-vault", settings.code);
    const client = new EscrowClient(transportFor(provider), provider);
    try {
      if (!await client.waitForProvider(2000)) throw new Error("Waiting for the personal backup provider");
      const latest = await client.fetchLatest(VAULT_APP, settings.code);
      if (!latest) return null;
      const index = parseIndex(JSON.parse(new TextDecoder().decode(latest.plaintext)));
      if (latest.head.schema !== (index.v === 1 ? LEGACY_VAULT_SCHEMA : INDEX_VAULT_SCHEMA))
        throw new Error("Unsupported books vault version");
      return { index, hash: await headHash(latest.head) };
    } finally { client.dispose(); }
  }

  function watchPersonalRotations() {
    let checking = "";
    let stopped = false;
    async function check() {
      const settings = loadSettings(storage);
      const { lastHash } = loadAppState(VAULT_APP, storage);
      const key = `${settings.rev}:${lastHash}`;
      if (!lastHash || key === checking || !personalBackupEnabled(settings)) return;
      const meta = readIndexMetadata();
      if (!meta.rotations.some(r => retiring.has(r.oldRoomId) ||
        meta.scopes.some(s => s.pendingPersonalRotationFrom === r.oldRoomId))) return;
      checking = key;
      try {
        const latest = await readPersonalHead(settings);
        if (stopped || latest?.hash !== lastHash || loadSettings(storage).rev !== settings.rev ||
          !personalBackupEnabled(settings) || loadAppState(VAULT_APP, storage).lastHash !== lastHash) return;
        const targets = rotationTargets(latest.index.rotations);
        const records = new Map(latest.index.records.filter(r => r.kind === "book").map(r => [(r.value as Book).roomId, r]));
        const published = (oldRoomId: string) => {
          const target = targets.get(oldRoomId);
          const record = target && records.get(target);
          return record && checkpointOf(record) && !records.has(oldRoomId) ? target : undefined;
        };
        const current = readIndexMetadata();
        const confirmed = current.scopes.filter(s => s.pendingPersonalRotationFrom && published(s.pendingPersonalRotationFrom) === s.roomId);
        if (confirmed.length) {
          for (const scope of confirmed) delete scope.pendingPersonalRotationFrom;
          writeIndexMetadata(current);
          window.dispatchEvent(new Event(INDEX_META_KEY));
        }
        for (const [roomId, { previous, settings: source }] of retiring) {
          if (source.code !== settings.code || !sameSetting(source, settings) || !published(roomId)) continue;
          retiring.delete(roomId);
          void deleteOldHead(roomId, previous).catch(() => {});
        }
      } catch {
        if (checking === key) checking = "";
      }
    }
    const run = () => { void check().catch(() => {}); };
    const off = subscribeSettings(run, storage, window, VAULT_APP);
    run();
    return () => { stopped = true; off(); };
  }

  return {
    manager,
    canRemove,
    isStoppingSharing,
    async readPreviousIndex() { return (await readPersonalHead())?.index ?? null; },
    readCheckpoint(roomId: string, pointer: LedgerCheckpoint) { return readCheckpointActivity(roomId, pointer, transportFor); },
    subscribe(cb: () => void) {
      const off = manager.subscribe(cb);
      const offSettings = subscribeSettings(cb, storage, window, VAULT_APP);
      readinessListeners.add(cb);
      window.addEventListener(INDEX_META_KEY, cb);
      return () => { off(); offSettings(); readinessListeners.delete(cb); window.removeEventListener(INDEX_META_KEY, cb); };
    },
    start() {
      void reconcileDuplicateBooks().catch(error => console.warn("tc-books: could not consolidate duplicate ledgers", error));
      const unsubscribe = subscribeBooks(sync);
      sync();
      const offPersonalRotations = watchPersonalRotations();
      return () => {
        unsubscribe();
        offPersonalRotations();
        for (const [roomId, entry] of entries) {
          // Release discovery immediately on close. A connected writer can still finish its final save.
          const status = manager.get(roomId)?.getView().status;
          entry.retired = status === "searching" || status === "noProvider";
          entry.detach?.();
        }
        entries.clear();
        retiring.clear();
        manager.sync([]);
      };
    },
    join(roomId: string, name: string, setting?: ScopeSetting): Book | null {
      return joinBookByRoomId(roomId, name, setting);
    },
    stopSharing(book: Book): boolean {
      const current = loadBooks().find(b => b.id === book.id);
      if (!current?.shared || current.roomId !== book.roomId || !canRemove(book.roomId)) return false;
      const previous = manager.get(book.roomId)!.getView();
      const owned = isWriter(book.roomId);
      if (!setBookSharing(book.id, false, previous.config)) return false;
      const replacement = loadBooks().find(b => b.id === book.id)!;
      const vault = manager.get(replacement.roomId);
      if (vault) {
        const settings = loadSettings(storage);
        if (owned && previous.lastSeq && settings.code && settings.mode !== "off") {
          retiring.set(book.roomId, { previous, settings });
        }
        void vault.saveNow();
      }
      return true;
    },
    async publishMigratedScopes(bookIds: ReadonlySet<string>) {
      sync();
      await Promise.all(loadBooks().filter(book => bookIds.has(book.id)).map(async book => {
        const vault = manager.get(book.roomId);
        if (!vault || !isWriter(book.roomId)) return;
        const info = readIndexMetadata().scopes.find(s => s.roomId === book.roomId);
        if (info?.fromDefault && !info.joined) {
          const setting = await defaultScopeConfig(storage);
          const cfg = vault.getView().config;
          if (info.config?.rev === cfg.rev && info.config.by === cfg.by) vault.configure(setting.mode, setting.room);
        }
        const view = vault.getView();
        if (view.status === "noProvider" || view.mode === "off") return;
        vault.changed();
        await vault.saveNow();
      }));
    },
  };
}
