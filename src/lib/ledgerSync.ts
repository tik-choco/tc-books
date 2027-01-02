import { canonical, type VaultRecord, type VaultTombstone } from "./vault/adapter";
import { imagePartOf, parseLedgerRecords, validDraftCid, type LedgerSnapshot } from "./vault/ledger";
import { receiveImage, shareImage } from "./ledgerImages";
import { readPart, imageReferences } from "./vault/parts";
import { FUTURE_WINDOW, recordKey } from "./vault/metadata";

export const MAX_LEDGER_MESSAGE_BYTES = 48 * 1024 - 1;
const MAX_DIGEST_ITEMS = 256;
const MAX_FRAGMENT_SIZE = 7000; // Even a six-byte JSON escape per character fits the frame.
const MAX_FRAGMENTS = 432;
const FRAGMENT_TTL_MS = 30_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

interface VaultCfgHandler {
  receive(cfg: unknown, from: string): boolean;
  current(): unknown | null;
}
export type { VaultCfgHandler };

interface VaultConfig {
  mode: "auto" | "custom" | "off";
  room: string;
  rev: number;
  by: string;
}

type DigestEntry = [key: string, time: number, deleted: boolean, hash: string];
type WireItem = [VaultRecord | VaultTombstone, string?];

export interface LedgerRoomOptions {
  nodeId: string;
  roomId?: string;
  send(to: string | null, payload: Uint8Array): void;
  snapshot(): Promise<LedgerSnapshot>;
  apply(snapshot: LedgerSnapshot): Promise<void>;
  peersChanged(): void;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validNodeId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/.test(value);
}

function parseConfig(value: unknown): VaultConfig | null {
  if (!isObject(value)) return null;
  const { mode, room, rev, by } = value;
  if ((mode !== "auto" && mode !== "custom" && mode !== "off") || typeof room !== "string" ||
    !(mode === "custom" ? /^[A-Za-z0-9_./:-]{1,96}$/.test(room) : room === "") ||
    typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 1 || !validNodeId(by)) return null;
  return { mode, room, rev, by };
}

function parseDigest(value: unknown): Map<string, DigestEntry> | null {
  if (!Array.isArray(value) || value.length > MAX_DIGEST_ITEMS) return null;
  const digest = new Map<string, DigestEntry>();
  const ceiling = Date.now() + FUTURE_WINDOW;
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 4) return null;
    const [key, time, deleted, hash] = entry;
    if (typeof key !== "string" || !key || key.length > 2048 || !Number.isSafeInteger(time) || time < 0 || time > ceiling ||
      typeof deleted !== "boolean" || typeof hash !== "string" || !/^[0-9a-f]{32}$/.test(hash) || digest.has(key)) return null;
    digest.set(key, [key, time, deleted, hash]);
  }
  return digest;
}

async function hashItem(json: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(json)), 0, 16);
  return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
}

function serializeSnapshot({ state }: LedgerSnapshot) {
  return [...state.records, ...state.tombstones].map(record => {
    const deleted = "deletedAt" in record;
    const item: WireItem = [record];
    return { key: recordKey(record), time: deleted ? record.deletedAt : record.updatedAt, deleted, json: canonical(item) };
  });
}
type SerializedItem = ReturnType<typeof serializeSnapshot>[number];

async function ledgerDigest(items: SerializedItem[]): Promise<DigestEntry[]> {
  const candidates = await Promise.all(items.slice(0, MAX_DIGEST_ITEMS).map(async item =>
    [item.key, item.time, item.deleted, await hashItem(item.json)] satisfies DigestEntry,
  ));
  let bytes = 80; // Envelope and array delimiters.
  return candidates.filter(entry => {
    const size = encoder.encode(JSON.stringify(entry)).byteLength + 1;
    if (bytes + size > MAX_LEDGER_MESSAGE_BYTES) return false;
    bytes += size;
    return true;
  });
}

function parseItems(items: unknown[]): LedgerSnapshot {
  const records: unknown[] = [], tombstones: unknown[] = [];
  const cids = new Map<string, string>();
  for (const item of items) {
    if (!Array.isArray(item) || item.length < 1 || item.length > 2 || !isObject(item[0])) throw new Error("Invalid ledger item");
    const [record, cid] = item;
    if ("deletedAt" in record) tombstones.push(record);
    else records.push(record);
    if (cid !== undefined) {
      const part = imagePartOf(record as unknown as VaultRecord);
      if (!part || !validDraftCid(cid)) throw new Error("Invalid ledger image reference");
      cids.set(part, cid);
    }
  }
  return { state: parseLedgerRecords(records, tombstones), cids };
}

export class LedgerRoomSync {
  private readonly options: LedgerRoomOptions;
  private readonly peers = new Set<string>();
  private readonly wanted = new Set<string>();
  private lastBroadcast = new Map<string, string>();
  private pending = Promise.resolve();
  private closed = false;
  private cfgHandler: VaultCfgHandler | undefined;
  private pendingCfg: { cfg: VaultConfig; from: string } | undefined;
  private readonly fragments = new Map<string, { count: number; chunks: string[]; received: number }>();

  constructor(options: LedgerRoomOptions) { this.options = options; }

  livePeers(): string[] { return [...this.peers].sort(); }
  isWriter(): boolean { return !this.livePeers().some(peer => peer < this.options.nodeId); }

  private addPeer(peer: string): boolean {
    if (this.closed || !validNodeId(peer) || peer === this.options.nodeId || this.peers.has(peer)) return false;
    this.peers.add(peer);
    this.options.peersChanged();
    return true;
  }

  connected(peer: string): Promise<void> {
    if (!this.addPeer(peer)) return Promise.resolve();
    return this.run(async () => {
      const items = serializeSnapshot(await this.options.snapshot());
      if (this.peers.has(peer)) await this.sendHello(peer, items, false);
    });
  }

  disconnected(peer: string): void {
    this.fragments.delete(peer);
    if (this.peers.delete(peer)) this.options.peersChanged();
    if (!this.peers.size) this.lastBroadcast.clear();
  }

  close(): void {
    this.closed = true;
    this.peers.clear();
    this.fragments.clear();
    this.wanted.clear();
    this.lastBroadcast.clear();
  }

  setVaultCfgHandler(handler?: VaultCfgHandler): void {
    this.cfgHandler = handler;
    if (!handler) return;
    if (this.pendingCfg) {
      const { cfg, from } = this.pendingCfg;
      this.pendingCfg = undefined;
      handler.receive(cfg, from);
    }
    this.broadcastVaultCfg(handler.current());
  }

  broadcastVaultCfg(value: unknown): void {
    const cfg = parseConfig(value);
    if (cfg) this.send(null, { channel: "vault-cfg", cfg });
  }

  private send(to: string | null, data: object): void {
    const bytes = encoder.encode(JSON.stringify({ v: 1, ...data }));
    this.sendBytes(to, bytes);
  }

  private sendBytes(to: string | null, bytes: Uint8Array): void {
    if (!this.closed && (to === null || this.peers.has(to)) && bytes.byteLength <= MAX_LEDGER_MESSAGE_BYTES) this.options.send(to, bytes);
  }

  private async sendHello(peer: string, items: SerializedItem[], reply: boolean): Promise<void> {
    this.send(peer, { channel: "hello", digest: await ledgerDigest(items), reply });
  }

  private async requestImages(peer: string | null, records: VaultRecord[]) {
    if (!this.options.roomId) return;
    const want: string[] = [];
    for (const [id, size] of imageReferences({ records })) {
      if (await readPart(id, size)) {
        this.wanted.delete(id);
        continue;
      }
      this.wanted.add(id);
      want.push(id);
      if (want.length === 64) this.send(peer, { channel: "images", want: want.splice(0) });
    }
    if (want.length) this.send(peer, { channel: "images", want });
  }

  private async exchangeImages(peer: string, message: Record<string, unknown>) {
    const { roomId } = this.options;
    const asking = message.want !== undefined;
    const items = asking ? message.want : message.have;
    if (!roomId || !Array.isArray(items) || !items.length || items.length > 64) return;
    const snapshot = await this.options.snapshot();
    const references = imageReferences(snapshot.state);
    for (const item of items) {
      if (!this.peers.has(peer)) return;
      if (!asking && (!Array.isArray(item) || item.length !== 2 || !validDraftCid(item[1]))) continue;
      const id = asking ? item : item[0];
      const size = references.get(id);
      if (size === undefined) continue;
      references.delete(id);
      try {
        if (asking) {
          const cid = await shareImage(roomId, id, size);
          if (cid) this.send(peer, { channel: "images", have: [[id, cid]] });
        } else if (this.wanted.has(id)) {
          if (await receiveImage(roomId, id, size, item[1])) this.wanted.delete(id);
        }
      } catch { /* Retry missing images on the next sync without blocking other originals. */ }
    }
  }

  private sendRecords(to: string | null, items: SerializedItem[]): void {
    const prefix = '{"v":1,"channel":"records","items":[';
    let batch: string[] = [];
    let size = prefix.length + 2;
    const flush = () => {
      if (batch.length) this.sendBytes(to, encoder.encode(prefix + batch.join(",") + "]}"));
      batch = [];
      size = prefix.length + 2;
    };
    // A device with an older version rejects a whole message that has a receipt event, so those go separately.
    const isEvent = (item: SerializedItem) => item.key.startsWith('["receiptEvent"');
    const sorted = [...items.filter(item => !isEvent(item)), ...items.filter(isEvent)];
    let events = false;
    for (const item of sorted) {
      const { json } = item;
      if (isEvent(item) && !events) {
        flush();
        events = true;
      }
      const bytes = encoder.encode(json).byteLength;
      if (size + bytes + 1 > MAX_LEDGER_MESSAGE_BYTES) flush();
      if (size + bytes > MAX_LEDGER_MESSAGE_BYTES) {
        const count = Math.ceil(json.length / MAX_FRAGMENT_SIZE);
        for (let i = 0; i < count; i++) {
          this.send(to, { channel: "records", fragment: [i, count, json.slice(i * MAX_FRAGMENT_SIZE, (i + 1) * MAX_FRAGMENT_SIZE)] });
        }
      } else {
        batch.push(json);
        size += bytes + 1;
      }
    }
    flush();
  }

  flush(): Promise<void> {
    if (!this.peers.size) return Promise.resolve();
    return this.run(async () => {
      const snapshot = await this.options.snapshot();
      const items = serializeSnapshot(snapshot);
      if (!this.peers.size) return;
      const changes = items.filter(item => this.lastBroadcast.get(item.key) !== item.json);
      this.sendRecords(null, changes);
      this.lastBroadcast = new Map(items.map(item => [item.key, item.json]));
      // Avoid re-reading every original on unrelated journal edits.
      const changed = new Set(changes.map(item => item.key));
      const refs = imageReferences(snapshot.state);
      for (const id of this.wanted) if (!refs.has(id)) this.wanted.delete(id);
      const records = snapshot.state.records.filter(record => changed.has(recordKey(record)) || this.wanted.has(imagePartOf(record) ?? ""));
      await this.requestImages(null, records);
    });
  }

  private run(work: () => Promise<void>): Promise<void> {
    const next = this.pending.then(() => this.closed ? undefined : work());
    this.pending = next.catch(() => {});
    return next;
  }

  private acceptFragment(peer: string, value: unknown): unknown[] | null {
    if (!Array.isArray(value) || value.length !== 3) return null;
    const [index, count, text] = value;
    if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index < 0 || index >= count || count < 2 || count > MAX_FRAGMENTS ||
      typeof text !== "string" || !text || text.length > MAX_FRAGMENT_SIZE) return null;
    const now = Date.now();
    if (index === 0) {
      for (const [id, fragment] of this.fragments) if (now - fragment.received > FRAGMENT_TTL_MS) this.fragments.delete(id);
      if (!this.fragments.has(peer) && this.fragments.size >= 4) return null;
      this.fragments.set(peer, { count, chunks: [], received: now });
    }
    const pending = this.fragments.get(peer);
    if (!pending || pending.count !== count || pending.chunks.length !== index || now - pending.received > FRAGMENT_TTL_MS) {
      this.fragments.delete(peer);
      return null;
    }
    pending.chunks.push(text);
    if (pending.chunks.length !== count) return null;
    this.fragments.delete(peer);
    return [JSON.parse(pending.chunks.join(""))];
  }

  receive(peer: string, payload: unknown): Promise<void> {
    if (this.closed || !validNodeId(peer) || peer === this.options.nodeId) return Promise.resolve();
    const bytes = payload instanceof Uint8Array ? payload : payload instanceof ArrayBuffer ? new Uint8Array(payload) : null;
    if (!bytes || bytes.byteLength > MAX_LEDGER_MESSAGE_BYTES) return Promise.resolve();
    let message: unknown;
    try { message = JSON.parse(decoder.decode(bytes)); } catch { return Promise.resolve(); }
    if (!isObject(message) || message.v !== 1) return Promise.resolve();
    if (message.channel === "hello") {
      const digest = parseDigest(message.digest);
      if (!digest || typeof message.reply !== "boolean") return Promise.resolve();
      this.addPeer(peer);
      return this.run(async () => {
        const snapshot = await this.options.snapshot();
        const items = serializeSnapshot(snapshot);
        const changes = await Promise.all(items.map(async item => {
          const known = digest.get(item.key);
          if (!known || item.time > known[1]) return item;
          if (item.time < known[1] || (!item.deleted && known[2])) return null;
          return item.deleted !== known[2] || await hashItem(item.json) !== known[3] ? item : null;
        }));
        this.sendRecords(peer, changes.filter(item => item !== null));
        const cfg = parseConfig(this.cfgHandler?.current());
        if (cfg) this.send(peer, { channel: "vault-cfg", cfg });
        if (!message.reply) await this.sendHello(peer, items, true);
        await this.requestImages(peer, snapshot.state.records);
      });
    }
    if (!this.peers.has(peer)) return Promise.resolve();
    if (message.channel === "images") return this.run(() => this.exchangeImages(peer, message));
    if (message.channel === "records") {
      let next: LedgerSnapshot;
      try {
        const items = Array.isArray(message.items) ? message.items : this.acceptFragment(peer, message.fragment);
        if (!items?.length) return Promise.resolve();
        next = parseItems(items);
      } catch { return Promise.resolve(); }
      return this.run(async () => {
        if (!this.peers.has(peer)) return;
        await this.options.apply(next);
        await this.requestImages(null, next.state.records);
      });
    }
    if (message.channel === "vault-cfg") {
      const cfg = parseConfig(message.cfg);
      if (cfg) {
        if (this.cfgHandler?.receive(cfg, peer)) this.broadcastVaultCfg(this.cfgHandler.current() ?? cfg);
        if (!this.cfgHandler) {
          const current = this.pendingCfg?.cfg;
          if (!current || cfg.rev > current.rev || (cfg.rev === current.rev && cfg.by > current.by)) this.pendingCfg = { cfg, from: peer };
        }
      }
    }
    return Promise.resolve();
  }
}
