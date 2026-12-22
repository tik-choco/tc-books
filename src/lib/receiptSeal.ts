// Checking MistSign signatures, and the verification code printed as a QR code
// on receipts. No store, browser storage or network: the CLI shares it, and a
// receipt can be checked offline by anyone who has the app open.

import { SIGNATURE_TYPE, verify } from "@tik-choco/mistsign";
import { sha256 } from "@noble/hashes/sha2.js";
import { canonicalJson, sha256Bytes, type ReceiptDocument, type Seal } from "./receiptLog";

/** The file name inside every signature. It is fixed so that the .tcsig file can be rebuilt from a Seal. */
export const SEALED_NAME = "tc-books-receipt.json";

const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");

/** The signature as a standard .tcsig document, which tc-sign can also verify. */
export function sealDocument(payload: Uint8Array, seal: Seal): string {
  return JSON.stringify({
    type: SIGNATURE_TYPE, v: 1, fromId: seal.did,
    file: { name: SEALED_NAME, size: payload.byteLength, sha256: hex(sha256(payload)) },
    signedAt: seal.at, signature: seal.sig,
  });
}

/** Whether the signature fits the content. Who the signer is has to be judged separately. */
export async function checkSeal(payload: Uint8Array, seal: Seal): Promise<boolean> {
  const { status } = await verify({
    signature: sealDocument(payload, seal), content: payload, contentName: SEALED_NAME,
    // The signing time is self-declared. A fast clock on the issuing device is not a forgery.
    options: { now: new Date(seal.at) },
  });
  return status === "verified" || status === "signer-unconfirmed";
}

// --- Verification code --------------------------------------------------

/** What the QR code vouches for. The amount of a refund is negative. The rest of the receipt is covered through `doc`, its hash. */
export interface ReceiptClaim {
  no: string;
  amount: number;
  date: string;
  /** SHA-256 of the receipt's content, base64url */
  doc: string;
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function receiptClaim(receipt: ReceiptDocument): ReceiptClaim {
  return { no: receipt.no, amount: receipt.returnOf ? -receipt.amount : receipt.amount, date: receipt.transactionDate, doc: base64url(sha256Bytes(canonicalJson(receipt))) };
}

export function claimPayload(claim: ReceiptClaim): Uint8Array {
  return new TextEncoder().encode(canonicalJson({ type: "tc-books:receipt", v: 1, ...claim }));
}

/** `1.<no>.<amount>.<date>.<doc>.<signed at, ms>.<did:key without its prefix>.<signature>` */
export function receiptCode(claim: ReceiptClaim, seal: Seal): string {
  return ["1", claim.no, claim.amount, claim.date.replaceAll("-", ""), claim.doc, Date.parse(seal.at), seal.did.replace(/^did:key:/, ""), seal.sig].join(".");
}

/** Reads a code, or the link that contains it. */
export function parseReceiptCode(value: string): { claim: ReceiptClaim; seal: Seal } | null {
  const code = value.trim().replace(/^.*#\/verify\//s, "");
  const match = /^1\.([0-9A-Z]{5}-\d{4,10})\.(-?\d{1,15})\.(\d{4})(\d{2})(\d{2})\.([\w-]{43})\.(\d{1,15})\.(z[1-9A-HJ-NP-Za-km-z]{40,60})\.([\w-]{86})$/.exec(code);
  if (!match) return null;
  const [, no, amount, year, month, day, doc, at, did, sig] = match;
  const signedAt = new Date(Number(at));
  if (!Number.isFinite(signedAt.getTime())) return null;
  return { claim: { no, amount: Number(amount), date: `${year}-${month}-${day}`, doc }, seal: { did: `did:key:${did}`, at: signedAt.toISOString(), sig } };
}

/** The code is after "#", which browsers never send to the server. */
export function receiptCodeUrl(code: string, page = location.href): string {
  const url = new URL(page);
  url.search = "";
  url.hash = "";
  return `${url.href.replace(/#$/, "")}#/verify/${code}`;
}
