import { createRoomConsumers, createSharedNodeScope, type MistDelivery, type MistNodeLike } from "@tik-choco/mistai";
import { MistEvent } from "@tik-choco/mistlib";
import { getNode, subscribeEvent, NODE_ID_STORAGE_KEY, DELIVERY_RELIABLE } from "./mistClient";

// Keep the backup/storage singleton. mistai owns room multiplexing and providing.
class BooksMistNode implements MistNodeLike {
  private node: Awaited<ReturnType<typeof getNode>> | undefined;
  private handler: Parameters<MistNodeLike["onEvent"]>[0] | undefined;
  async init(): Promise<void> {
    this.node = await getNode();
    subscribeEvent((...args) => this.handler?.(...args));
  }
  onEvent(handler: Parameters<MistNodeLike["onEvent"]>[0]): void { this.handler = handler; }
  joinRoom(room: string): Promise<void> { return this.joinRoomAsync(room); }
  async joinRoomAsync(room: string): Promise<void> { await this.node!.joinRoomAsync(room); }
  leaveRoom(room?: string): void { if (room) this.node?.leaveRoom(room); }
  sendMessage(to: string | null | undefined, payload: Uint8Array, delivery?: MistDelivery, room?: string): void {
    this.node?.sendMessage(to, payload, delivery, room);
  }
}
export const createBooksSharedNode = createSharedNodeScope(() => new BooksMistNode());

export const rooms = createRoomConsumers(createBooksSharedNode, {
  nodeIdStorageKey: NODE_ID_STORAGE_KEY,
});

export function ledgerRoomTransport(roomId: string, nodeId: string, events: {
  connected(peer: string): void;
  disconnected(peer: string): void;
  receive(peer: string, payload: unknown): void;
}) {
  const handle = rooms.nodeScope(nodeId);
  let closed = false;
  let node: Awaited<ReturnType<typeof getNode>> | undefined;
  function discoverPeers() {
    let neighbors: unknown[];
    try { neighbors = node?.getNeighbors(roomId) ?? []; }
    catch { return; }
    for (const item of neighbors) {
      const id = typeof item === "string" ? item : item && typeof item === "object" && "id" in item ? item.id : null;
      if (typeof id === "string") events.connected(id);
    }
  }
  // The shared handle filters room events but drops their room tag. Subscribe
  // to exact-room events here and still use the shared handle for membership.
  const unsubscribe = subscribeEvent((event, from, payload, room) => {
    if (room !== roomId) return;
    // Read the enum from the loaded WASM package. A local Vite engine
    // override can use different event numbers from the npm wrapper.
    if (event === MistEvent.PeerConnected) events.connected(from);
    if (event === MistEvent.PeerDisconnected) events.disconnected(from);
    if (event === MistEvent.Raw) events.receive(from, payload);
    if (event === MistEvent.Neighbors && node) discoverPeers();
  });
  return {
    async join() {
      await handle.init();
      if (closed) {
        handle.leaveRoom();
        return;
      }
      await handle.joinRoom(roomId);
      if (closed) return;
      node = await getNode();
      if (!closed) discoverPeers();
    },
    send(to: string | null, bytes: Uint8Array) {
      if (!closed) handle.sendMessage(to, bytes, DELIVERY_RELIABLE);
    },
    close() {
      closed = true;
      unsubscribe();
      handle.leaveRoom();
    },
  };
}
