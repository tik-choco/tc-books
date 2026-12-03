import { localNodeId } from "./mistClient";
import { ledgerRoomTransport } from "./network";
import { LedgerRoomSync, type VaultCfgHandler } from "./ledgerSync";
import { getActiveBookId, loadBooks, subscribeBooks } from "./store";
import { createLedgerSyncStore } from "./vault/ledger";
import { readMetadata } from "./vault/metadata";
import { revokedBookRooms } from "./vault/indexMetadata";

const MAX_LEDGER_ROOMS = 32;
const CHANGE_DELAY_MS = 300;
const JOIN_RETRY_MS = 5000;

type LedgerPhase = "joining" | "ready" | "unavailable" | "paused";
interface LedgerConnection {
  bookId: string;
  phase: LedgerPhase;
  sync: LedgerRoomSync;
  close(): void;
}

const connections = new Map<string, LedgerConnection>();
const handlers = new Map<string, VaultCfgHandler>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(listener => listener());

export function subscribeLedgerSync(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function ledgerSyncStatus(roomId: string): { phase: LedgerPhase; peers: string[] } {
  return { phase: connections.get(roomId)?.phase ?? "paused", peers: livePeers(roomId) };
}

export function livePeers(roomId: string): string[] {
  return connections.get(roomId)?.sync.livePeers() ?? [];
}

export function isWriter(roomId: string): boolean {
  return connections.get(roomId)?.sync.isWriter() ?? true;
}

export function setVaultCfgHandler(roomId: string, handler: VaultCfgHandler | null): void {
  if (handler) handlers.set(roomId, handler);
  else handlers.delete(roomId);
  connections.get(roomId)?.sync.setVaultCfgHandler(handler ?? undefined);
}

export function broadcastVaultCfg(roomId: string, cfg: unknown): void {
  connections.get(roomId)?.sync.broadcastVaultCfg(cfg);
}

function report(error: unknown): void {
  console.warn("tc-books: ledger sync failed", error);
}

function connect(bookId: string, roomId: string): LedgerConnection {
  const nodeId = localNodeId();
  let transport: ReturnType<typeof ledgerRoomTransport> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const sync = new LedgerRoomSync({
    nodeId,
    ...createLedgerSyncStore(bookId, roomId),
    send: (to, bytes) => transport?.send(to, bytes),
    peersChanged: notify,
  });
  const connection: LedgerConnection = {
    bookId, phase: "joining", sync,
    close() {
      closed = true;
      clearTimeout(retry);
      sync.close();
      transport?.close();
    },
  };
  sync.setVaultCfgHandler(handlers.get(roomId));
  async function join() {
    transport = ledgerRoomTransport(roomId, nodeId, {
      connected: peer => { void sync.connected(peer).catch(report); },
      disconnected: peer => sync.disconnected(peer),
      receive: (peer, payload) => { void sync.receive(peer, payload).catch(report); },
    });
    connection.phase = "joining";
    notify();
    try {
      await transport.join();
      if (closed) return;
      connection.phase = "ready";
    } catch (error) {
      if (closed) return;
      transport.close();
      for (const peer of sync.livePeers()) sync.disconnected(peer);
      connection.phase = "unavailable";
      retry = setTimeout(() => { void join(); }, JOIN_RETRY_MS);
      report(error);
    }
    notify();
  }
  void join();
  return connection;
}

export function startLedgerSync(): () => void {
  let changeTimer: ReturnType<typeof setTimeout> | undefined;
  function reconcile() {
    const revoked = revokedBookRooms();
    const books = loadBooks().filter(book => !revoked.has(book.roomId));
    const active = getActiveBookId();
    const updated = new Map<string, number>();
    const childEdits = new Set<string>();
    for (const record of readMetadata().records) {
      if (record.bookId) childEdits.add(record.bookId);
      const id = record.kind === "book" ? record.id : record.bookId;
      if (id) updated.set(id, Math.max(updated.get(id) ?? 0, record.updatedAt));
    }
    const recent = (id: string, createdAt: string) => Math.max(updated.get(id) ?? 0, Date.parse(createdAt) || 0);
    const order = new Map(books.map((book, i) => [book.id, i]));
    books.sort((a, b) => Number(b.id === active) - Number(a.id === active) ||
      recent(b.id, b.createdAt) - recent(a.id, a.createdAt) ||
      Number(childEdits.has(b.id)) - Number(childEdits.has(a.id)) || order.get(b.id)! - order.get(a.id)!);
    const desired = new Map<string, string>();
    for (const book of books) {
      if (!desired.has(book.roomId)) desired.set(book.roomId, book.id);
      if (desired.size === MAX_LEDGER_ROOMS) break;
    }
    for (const [roomId, connection] of connections) {
      if (desired.get(roomId) === connection.bookId) continue;
      connections.delete(roomId);
      connection.close();
    }
    for (const [roomId, bookId] of desired) {
      if (!connections.has(roomId)) connections.set(roomId, connect(bookId, roomId));
    }
    notify();
  }
  function changed() {
    reconcile();
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => {
      for (const { sync } of connections.values()) void sync.flush().catch(report);
    }, CHANGE_DELAY_MS);
  }
  const unsubscribe = subscribeBooks(changed);
  reconcile();
  return () => {
    unsubscribe();
    clearTimeout(changeTimer);
    for (const connection of connections.values()) connection.close();
    connections.clear();
  };
}
