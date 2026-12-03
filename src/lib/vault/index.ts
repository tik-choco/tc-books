import { createMistVaultTransport, createVault } from "@tik-choco/mistvault";
import { MistEvent } from "@tik-choco/mistlib";
import { storage_add, storage_get } from "@tik-choco/mistlib-web";
import { getNode, localNodeId } from "../mistClient";
import { rooms } from "../network";
import { createIndexVaultAdapter } from "./indexAdapter";
import { createLedgerVaults } from "./scopeManager";

const createNode = () => rooms.nodeScope(localNodeId());
const storageAdd = async (name: string, bytes: Uint8Array): Promise<string> => {
  await getNode();
  return storage_add(name, bytes);
};
const storageGet = async (cid: string): Promise<Uint8Array> => {
  await getNode();
  return storage_get(cid);
};

const makeTransport = () => createMistVaultTransport({
  createNode, storageAdd, storageGet,
  events: { raw: MistEvent.Raw, peerConnected: MistEvent.PeerConnected, peerDisconnected: MistEvent.PeerDisconnected },
});

let ledgerVaults: ReturnType<typeof createLedgerVaults> | undefined;
export function getLedgerVaults() {
  return ledgerVaults ??= createLedgerVaults({ nodeId: localNodeId(), transportFor: makeTransport });
}

export const vault = createVault({
  adapter: createIndexVaultAdapter(ids => getLedgerVaults().publishMigratedScopes(ids), () => getLedgerVaults().readPreviousIndex(),
    (roomId, pointer) => getLedgerVaults().readCheckpoint(roomId, pointer)),
  transport: makeTransport,
});
