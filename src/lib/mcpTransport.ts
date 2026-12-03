import type { MistNodeLike } from "@tik-choco/mistai";
import type { MistTransport } from "@tik-choco/mistlib-mcp";
import {
  DELIVERY_RELIABLE,
  EVENT_PEER_CONNECTED,
  EVENT_PEER_DISCONNECTED,
  EVENT_RAW,
  localNodeId,
  subscribeEvent,
} from "./mistClient";
import { createBooksSharedNode } from "./network";

interface RoomMembership {
  handle: MistNodeLike;
  ready: Promise<void>;
  joined: boolean;
  unsubscribe?: () => void;
}

function toBytes(payload: unknown): Uint8Array | undefined {
  if (payload instanceof Uint8Array) return payload;
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  if (ArrayBuffer.isView(payload)) {
    return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  }
}

export function createMcpTransport(): MistTransport {
  const selfNodeId = localNodeId();
  const memberships = new Map<string, RoomMembership>();
  const messages = new Set<Parameters<MistTransport["onMessage"]>[0]>();
  const peers = new Set<Parameters<MistTransport["onPeer"]>[0]>();

  function leave(room: string): void {
    const membership = memberships.get(room);
    if (!membership) return;
    memberships.delete(room);
    membership.unsubscribe?.();
    membership.handle.leaveRoom(room);
  }

  return {
    selfNodeId,
    join(room) {
      if (!room.trim()) throw new Error("An MCP room is required");
      const existing = memberships.get(room);
      if (existing) return existing.ready;

      // Each handle acquires only this room. The shared scope retains membership
      // for other features that use the same room, and keeps the node alive.
      const handle = createBooksSharedNode(selfNodeId);
      const membership: RoomMembership = {
        handle,
        joined: false,
        ready: handle.init().then(async () => {
          if (memberships.get(room) !== membership) {
            handle.leaveRoom(room);
            throw new Error("MCP room released");
          }
          // The shared handle drops the Room ID from callbacks. Subscribe to the
          // singleton's event bus so node-wide events cannot enter an MCP room.
          membership.unsubscribe = subscribeEvent((event, from, payload, eventRoom) => {
            if (eventRoom !== room || !from || memberships.get(room) !== membership) return;
            if (event === EVENT_RAW) {
              const bytes = toBytes(payload);
              if (bytes) for (const cb of messages) cb(room, from, bytes);
            } else if (event === EVENT_PEER_CONNECTED || event === EVENT_PEER_DISCONNECTED) {
              for (const cb of peers) cb(room, from, event === EVENT_PEER_CONNECTED);
            }
          });
          await handle.joinRoom(room);
          if (memberships.get(room) !== membership) throw new Error("MCP room released");
          membership.joined = true;
        }).catch(error => {
          if (memberships.get(room) === membership) leave(room);
          throw error;
        }),
      };
      memberships.set(room, membership);
      return membership.ready;
    },
    leave,
    send(room, toNodeId, bytes) {
      const membership = memberships.get(room);
      if (!membership?.joined || !toNodeId.trim()) {
        throw new Error("MCP room is not ready or destination is missing");
      }
      membership.handle.sendMessage(toNodeId, bytes, DELIVERY_RELIABLE, room);
    },
    onMessage(cb) {
      messages.add(cb);
      return () => { messages.delete(cb); };
    },
    onPeer(cb) {
      peers.add(cb);
      return () => { peers.delete(cb); };
    },
  };
}
