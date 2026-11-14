import { createMistVaultTransport, createVault } from "@tik-choco/mistvault";
import { storage_add, storage_get } from "@tik-choco/mistlib-web";
import { getNode, localNodeId } from "../mistClient";
import { rooms } from "../network";
import { createVaultAdapter } from "./adapter";

const createNode = () => rooms.nodeScope(localNodeId());
const storageAdd = async (name: string, bytes: Uint8Array): Promise<string> => {
  await getNode();
  return storage_add(name, bytes);
};
const storageGet = async (cid: string): Promise<Uint8Array> => {
  await getNode();
  return storage_get(cid);
};

export const vault = createVault({
  adapter: createVaultAdapter(),
  transport: () => createMistVaultTransport({ createNode, storageAdd, storageGet }),
});
