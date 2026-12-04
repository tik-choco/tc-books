// @vitest-environment node
import { createProvider } from "@tik-choco/mistlib-mcp";
import { beforeEach, expect, it, vi } from "vitest";
import { createMcpTransport } from "./mcpTransport";
import { rooms } from "./network";

type EventListener = (type: number, from: string, payload: unknown, room: string) => void;
const fake = vi.hoisted(() => {
  const listeners = new Set<EventListener>();
  const node = {
    joinRoomAsync: vi.fn<(room: string) => Promise<void>>(),
    leaveRoom: vi.fn(),
    sendMessage: vi.fn(),
  };
  return {
    node,
    getNode: vi.fn(async () => node),
    listeners,
    resetSharedScope: undefined as (() => void) | undefined,
    emit(...args: Parameters<EventListener>) {
      for (const listener of listeners) listener(...args);
    },
  };
});

vi.mock("./mistClient", () => ({
  NODE_ID_STORAGE_KEY: "test-books-node",
  localNodeId: () => "books-peer",
  EVENT_RAW: 0,
  EVENT_PEER_CONNECTED: 2,
  EVENT_PEER_DISCONNECTED: 3,
  DELIVERY_RELIABLE: 0,
  getNode: fake.getNode,
  subscribeEvent(listener: EventListener) {
    fake.listeners.add(listener);
    return () => { fake.listeners.delete(listener); };
  },
}));

vi.mock("@tik-choco/mistai", async importOriginal => {
  const mistai = await importOriginal<typeof import("@tik-choco/mistai")>();
  return {
    ...mistai,
    createSharedNodeScope(createNode: Parameters<typeof mistai.createSharedNodeScope>[0]) {
      let scope = mistai.createSharedNodeScope(createNode);
      // Reset room membership between tests while keeping the real shared-node implementation.
      fake.resetSharedScope = () => {
        scope = mistai.createSharedNodeScope(createNode);
      };
      return (nodeId: string) => scope(nodeId);
    },
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  fake.listeners.clear();
  fake.node.joinRoomAsync.mockReset().mockResolvedValue(undefined);
  fake.resetSharedScope?.();
});

it("round-trips raw bytes to the specified peer through the existing node", async () => {
  const existing = rooms.nodeScope("books-peer");
  await existing.init();
  await existing.joinRoom("existing-room");

  const mcp = createMcpTransport();
  expect(mcp.selfNodeId).toBe("books-peer");
  const request = new Uint8Array([0, 255, 128]);
  const response = new Uint8Array([129, 254, 0]);
  const received = vi.fn((room: string, peer: string) => mcp.send(room, peer, response));
  mcp.onMessage(received);
  await mcp.join("mcp-room");

  fake.emit(0, "mcp-peer", request, "mcp-room");
  expect(received).toHaveBeenCalledExactlyOnceWith("mcp-room", "mcp-peer", request);
  expect(fake.node.sendMessage).toHaveBeenCalledExactlyOnceWith("mcp-peer", response, 0, "mcp-room");
  expect(fake.getNode).toHaveBeenCalledTimes(1);

  await mcp.leave("mcp-room");
  expect(fake.node.leaveRoom).toHaveBeenCalledExactlyOnceWith("mcp-room");
  existing.sendMessage("existing-peer", request, 3, "existing-room");
  expect(fake.node.sendMessage).toHaveBeenLastCalledWith("existing-peer", request, 3, "existing-room");
});

it("routes only raw bytes and peer events from the matching room", async () => {
  const mcp = createMcpTransport();
  const message = vi.fn();
  const peer = vi.fn();
  mcp.onMessage(message);
  mcp.onPeer(peer);
  await mcp.join("mcp-room");
  const data = new Uint8Array([99, 10, 20, 88]);

  for (const room of ["other-room", ""]) {
    fake.emit(0, "peer", data, room);
    fake.emit(2, "peer", null, room);
    fake.emit(3, "peer", null, room);
  }
  fake.emit(0, "peer", { bytes: data }, "mcp-room");
  fake.emit(0, "", data, "mcp-room");
  fake.emit(5, "peer", data, "mcp-room");
  expect(message).not.toHaveBeenCalled();
  expect(peer).not.toHaveBeenCalled();

  fake.emit(2, "peer", null, "mcp-room");
  fake.emit(0, "peer", new DataView(data.buffer, 1, 2), "mcp-room");
  fake.emit(3, "peer", null, "mcp-room");
  expect(message).toHaveBeenCalledExactlyOnceWith("mcp-room", "peer", new Uint8Array([10, 20]));
  expect(peer.mock.calls).toEqual([["mcp-room", "peer", true], ["mcp-room", "peer", false]]);
});

it("rejects sends before a room is ready, after leaving, and with no destination", async () => {
  const mcp = createMcpTransport();
  const bytes = new Uint8Array([1, 2]);
  expect(() => mcp.send("mcp-room", "peer", bytes)).toThrow(/not ready/);

  let finishJoin!: () => void;
  const pending = new Promise<void>(resolve => { finishJoin = resolve; });
  fake.node.joinRoomAsync.mockReturnValueOnce(pending);
  const joined = mcp.join("mcp-room");
  expect(mcp.join("mcp-room")).toBe(joined);
  expect(() => mcp.send("mcp-room", "peer", bytes)).toThrow(/not ready/);
  finishJoin();
  await joined;

  expect(() => mcp.send("mcp-room", "", bytes)).toThrow(/destination/);
  expect(() => mcp.send("other-room", "peer", bytes)).toThrow(/not ready/);
  await mcp.leave("mcp-room");
  expect(() => mcp.send("mcp-room", "peer", bytes)).toThrow(/not ready/);
  expect(fake.node.sendMessage).not.toHaveBeenCalled();
  expect(fake.node.joinRoomAsync).toHaveBeenCalledExactlyOnceWith("mcp-room");
});

it("unsubscribes from the event bus and preserves another handle in the same room", async () => {
  const existing = rooms.nodeScope("books-peer");
  const existingEvents = vi.fn();
  await existing.init();
  existing.onEvent(existingEvents);
  await existing.joinRoom("mcp-room");
  const baselineSubscribers = fake.listeners.size;

  const mcp = createMcpTransport();
  const message = vi.fn();
  const peer = vi.fn();
  const offMessage = mcp.onMessage(message);
  const offPeer = mcp.onPeer(peer);
  await mcp.join("mcp-room");
  expect(fake.node.joinRoomAsync).toHaveBeenCalledExactlyOnceWith("mcp-room");
  expect(fake.listeners.size).toBe(baselineSubscribers + 1);

  offMessage();
  offPeer();
  const bytes = new Uint8Array([1]);
  fake.emit(0, "peer", bytes, "mcp-room");
  fake.emit(2, "peer", null, "mcp-room");
  expect(message).not.toHaveBeenCalled();
  expect(peer).not.toHaveBeenCalled();

  mcp.onMessage(message);
  await mcp.leave("mcp-room");
  expect(fake.listeners.size).toBe(baselineSubscribers);
  expect(fake.node.leaveRoom).not.toHaveBeenCalled();
  existingEvents.mockClear();
  fake.emit(0, "peer", bytes, "mcp-room");
  expect(existingEvents).toHaveBeenCalledTimes(1);
  expect(existingEvents.mock.calls[0].slice(0, 3)).toEqual([0, "peer", bytes]);
  expect(message).not.toHaveBeenCalled();
  existing.leaveRoom("mcp-room");
  expect(fake.node.leaveRoom).toHaveBeenCalledExactlyOnceWith("mcp-room");
});

it("releases subscriptions on a failed or cancelled join and can retry", async () => {
  const mcp = createMcpTransport();
  fake.node.joinRoomAsync.mockRejectedValueOnce(new Error("Join failed"));
  await expect(mcp.join("mcp-room")).rejects.toThrow("Join failed");
  expect(fake.listeners.size).toBe(1); // The shared scope's own listener.

  let finishJoin!: () => void;
  let markJoinStarted!: () => void;
  const pending = new Promise<void>(resolve => { finishJoin = resolve; });
  const started = new Promise<void>(resolve => { markJoinStarted = resolve; });
  fake.node.joinRoomAsync.mockImplementationOnce(() => {
    markJoinStarted();
    return pending;
  });
  const cancelled = mcp.join("mcp-room");
  await started;
  expect(fake.listeners.size).toBe(2);
  expect(() => mcp.send("mcp-room", "peer", new Uint8Array([1]))).toThrow(/not ready/);
  await mcp.leave("mcp-room");
  expect(fake.listeners.size).toBe(1);
  finishJoin();
  await expect(cancelled).rejects.toThrow("MCP room released");

  await mcp.join("mcp-room");
  mcp.send("mcp-room", "peer", new Uint8Array([1]));
  expect(fake.node.sendMessage).toHaveBeenCalledTimes(1);
});

it("releases the provider's room subscription when the user unpairs", async () => {
  const storage = new Map<string, string>();
  const transport = createMcpTransport();
  vi.stubGlobal("location", new URL("https://books.test"));
  const provider = createProvider({
    namespace: "tc-books",
    title: "tc-books",
    transport,
    storage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => { storage.set(key, value); },
      removeItem: key => { storage.delete(key); },
    },
    signer: { did: "unused-before-handshake", sign: vi.fn() },
  });
  try {
    const pairing = provider.pair("0123456789ABCDEFGHJKMNPQRS").then(
      () => "paired",
      () => "aborted",
    );
    await vi.waitFor(() => expect(fake.node.joinRoomAsync).toHaveBeenCalledOnce());
    const [[room]] = fake.node.joinRoomAsync.mock.calls;
    expect(fake.listeners.size).toBe(2);

    await provider.unpair();

    expect(await pairing).toBe("aborted");
    expect(provider.status.state).toBe("unpaired");
    expect(fake.listeners.size).toBe(1);
    expect(fake.node.leaveRoom).toHaveBeenCalledExactlyOnceWith(room);
    expect(() => transport.send(room, "mcp-peer", new Uint8Array([1]))).toThrow(/not ready/);
  } finally {
    await provider.dispose();
    vi.unstubAllGlobals();
  }
});
