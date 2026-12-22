import { beforeAll, expect, it } from "vitest";
import { issueEvent, returnOf } from "../testing/receiptFixtures";
import { createReceiptTestSigner } from "../testing/receiptSigner";
import type { Seal } from "./receiptLog";
import { checkSeal, claimPayload, parseReceiptCode, receiptClaim, receiptCode, receiptCodeUrl } from "./receiptSeal";
import { makeSeal } from "./receiptSigning";

const issued = issueEvent();
const { receipt } = issued;
const claim = receiptClaim(receipt);
let seal: Seal;

beforeAll(async () => {
  seal = await makeSeal(claimPayload(claim), await createReceiptTestSigner());
});

it("round-trips a signed receipt code and its link", async () => {
  const code = receiptCode(claim, seal);
  const link = receiptCodeUrl(code, "https://example.test/books?x=dummy#old");
  expect(link).toBe(`https://example.test/books#/verify/${code}`);
  expect(parseReceiptCode(code)).toEqual({ claim, seal });
  const parsed = parseReceiptCode(link)!;
  expect(parsed).toEqual({ claim, seal });
  expect(await checkSeal(claimPayload(parsed.claim), parsed.seal)).toBe(true);
});

it.each(["no", "amount", "date", "doc", "signature"] as const)("rejects a QR code with a modified %s", async field => {
  const changes = { no: "AAAAA-0002", amount: claim.amount + 1, date: "2026-07-17", doc: receiptClaim({ ...receipt, note: "Different" }).doc };
  const edited = field === "signature"
    ? receiptCode(claim, { ...seal, sig: (seal.sig[0] === "A" ? "B" : "A") + seal.sig.slice(1) })
    : receiptCode({ ...claim, [field]: changes[field] }, seal);
  const parsed = parseReceiptCode(edited)!;
  expect(parsed).not.toBeNull();
  expect(await checkSeal(claimPayload(parsed.claim), parsed.seal)).toBe(false);
});

it("rejects truncated or malformed codes", () => {
  for (const code of ["", "dummy", receiptCode(claim, seal).slice(0, -1), receiptCode(claim, seal).replace(/^1/, "2")]) {
    expect(parseReceiptCode(code)).toBeNull();
  }
});

it("changes the document fingerprint when a field outside the visible QR claim changes", () => {
  const updated = receiptClaim({ ...receipt, note: "Dummy updated note" });
  expect(updated).toEqual({ ...claim, doc: expect.any(String) });
  expect(updated.doc).not.toBe(claim.doc);
});

it("round-trips a refund code with a negative claim amount", async () => {
  const refund = refundClaim();
  const signed = await makeSeal(claimPayload(refund), await createReceiptTestSigner());
  const parsed = parseReceiptCode(receiptCode(refund, signed))!;
  expect(parsed.claim).toEqual({ ...refund, amount: -receipt.amount });
  expect(await checkSeal(claimPayload(parsed.claim), parsed.seal)).toBe(true);
});

it("rejects the issued refund claim after its amount sign is changed", async () => {
  const refund = refundClaim();
  const signed = await makeSeal(claimPayload(refund), await createReceiptTestSigner());
  const parsed = parseReceiptCode(receiptCode({ ...refund, amount: -refund.amount }, signed))!;
  expect(await checkSeal(claimPayload(parsed.claim), parsed.seal)).toBe(false);
});

function refundClaim() {
  return receiptClaim({ ...issueEvent([issued]).receipt, returnOf: returnOf(receipt) });
}
