import { createDidIdentity, didSignerFromIdentity } from "@tik-choco/mistseed/identity";

export async function createReceiptTestSigner() {
  return didSignerFromIdentity(await createDidIdentity());
}
