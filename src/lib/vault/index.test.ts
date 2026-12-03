import { expect, it, vi } from "vitest";
import type { MistVaultTransportOptions } from "@tik-choco/mistvault";

const mocks = vi.hoisted(() => ({
  vaultOptions: null as null | { transport: () => unknown },
  transportOptions: null as null | MistVaultTransportOptions,
  nodeScope: vi.fn(() => ({})),
  localNodeId: vi.fn(() => "shared-node"),
  getNode: vi.fn(),
  storageAdd: vi.fn(),
  storageGet: vi.fn(),
}));

vi.mock("@tik-choco/mistvault", () => ({
  createVault: (options: typeof mocks.vaultOptions) => { mocks.vaultOptions = options; return {}; },
  createMistVaultTransport: (options: MistVaultTransportOptions) => { mocks.transportOptions = options; return {}; },
}));
vi.mock("@tik-choco/mistlib-web", () => ({ storage_add: mocks.storageAdd, storage_get: mocks.storageGet }));
vi.mock("../mistClient", () => ({ getNode: mocks.getNode, localNodeId: mocks.localNodeId }));
vi.mock("../network", () => ({ rooms: { nodeScope: mocks.nodeScope } }));
vi.mock("./indexAdapter", () => ({ createIndexVaultAdapter: () => ({ app: "tc-books", schema: "tc-books/vault/2" }) }));

import "./index";

it("creates fresh shared-scope handles lazily and initializes storage before use", async () => {
  expect(mocks.nodeScope).not.toHaveBeenCalled();
  expect(mocks.getNode).not.toHaveBeenCalled();
  mocks.vaultOptions!.transport();
  const transport = mocks.transportOptions!;
  expect(transport.createNode()).not.toBe(transport.createNode());
  expect(mocks.nodeScope).toHaveBeenCalledTimes(2);
  expect(mocks.nodeScope).toHaveBeenCalledWith("shared-node");

  let ready!: () => void;
  mocks.getNode.mockImplementationOnce(() => new Promise<void>(resolve => { ready = resolve; }));
  mocks.storageAdd.mockResolvedValue("cid");
  const bytes = new Uint8Array([1, 2, 3]);
  const upload = transport.storageAdd("vault", bytes);
  expect(mocks.storageAdd).not.toHaveBeenCalled();
  ready();
  expect(await upload).toBe("cid");
  expect(mocks.storageAdd).toHaveBeenCalledWith("vault", bytes);

  mocks.getNode.mockImplementationOnce(() => new Promise<void>(resolve => { ready = resolve; }));
  mocks.storageGet.mockResolvedValue(bytes);
  const download = transport.storageGet("cid");
  expect(mocks.storageGet).not.toHaveBeenCalled();
  ready();
  expect(await download).toEqual(bytes);
  expect(mocks.storageGet).toHaveBeenCalledWith("cid");
});
