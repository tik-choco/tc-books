// The key that signs receipts: the DID identity that the family's apps share
// in this browser (protocol: data-contracts/docs/did-identity.md).

import { signFile, type DidSigner } from "@tik-choco/mistsign";
import { didSignerFromIdentity } from "@tik-choco/mistseed/identity";
import type { Seal } from "./receiptLog";
import { SEALED_NAME } from "./receiptSeal";
import { resolveSharedIdentity } from "./sharedIdentity";

export type { DidSigner };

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
  const identity = await resolveSharedIdentity();
  return identity ? didSignerFromIdentity(identity) : null;
}

export async function makeSeal(payload: Uint8Array, by: DidSigner): Promise<Seal> {
  const { fromId, signedAt, signature } = JSON.parse(new TextDecoder().decode(await signFile(payload, by, { name: SEALED_NAME })));
  return { did: fromId, at: signedAt, sig: signature };
}
