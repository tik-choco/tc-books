// The key that signs receipts: the DID identity that the family's apps share
// in this browser (protocol: data-contracts/docs/did-identity.md).

import { signFile, type DidSigner } from "@tik-choco/mistsign";
import { DEFAULT_LEGACY_KEYS, didSignerFromIdentity, ensureSharedDidIdentity, getStoredDidIdentity, SHARED_IDENTITY_CID_KEY } from "@tik-choco/mistseed/identity";
import { storageAdd, storageGet } from "./mistClient";
import type { Seal } from "./receiptLog";
import { SEALED_NAME } from "./receiptSeal";

export type { DidSigner };

const APP = "tc-books";
const IDENTITY_TIMEOUT_MS = 5000;

let signer: Promise<DidSigner | null> | undefined;

/** Null when this browser cannot sign now. Receipts are still issued, without a signature and QR code. */
export function receiptSigner(): Promise<DidSigner | null> {
  signer ??= findSigner().catch(error => {
    console.warn("tc-books: receipts cannot be signed now", error);
    return null;
  }).then(found => {
    if (!found) signer = undefined;
    return found;
  });
  return signer;
}

async function findSigner(): Promise<DidSigner | null> {
  const cid = localStorage.getItem(SHARED_IDENTITY_CID_KEY)?.trim();
  const shared = cid ? await Promise.race([
    storageGet(cid).catch(() => undefined),
    new Promise<undefined>(resolve => setTimeout(resolve, IDENTITY_TIMEOUT_MS)),
  ]) : undefined;
  if (cid && !shared) {
    // The shared identity exists but cannot be read. Creating another one here would split the user's identity in every app.
    const apps = [APP, ...DEFAULT_LEGACY_KEYS.map(key => key.replace(/-did-identity-v1$/, ""))];
    const known = apps.map(app => getStoredDidIdentity({ app })).find(Boolean);
    return known ? didSignerFromIdentity(known) : null;
  }
  return didSignerFromIdentity(await ensureSharedDidIdentity({ app: APP, backend: { store: storageAdd, retrieve: async () => shared } }));
}

export async function makeSeal(payload: Uint8Array, by: DidSigner): Promise<Seal> {
  const { fromId, signedAt, signature } = JSON.parse(new TextDecoder().decode(await signFile(payload, by, { name: SEALED_NAME })));
  return { did: fromId, at: signedAt, sig: signature };
}
