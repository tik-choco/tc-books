import { describe, expect, it } from "vitest";
import { FIRST_LOG, SECOND_LOG, RECEIPT_AT, issueBody, issueEvent, receivedInput } from "../testing/receiptFixtures";
import { createReceiptTestSigner } from "../testing/receiptSigner";
import {
  eventPayload, filterReceipts, finishEvent, logHeads, mergeEvents, nextEventBase,
  parseReceiptEvent, receivedStates, receiptStates, verifyReceiptLog,
} from "./receiptLog";
import { checkSeal } from "./receiptSeal";
import { makeSeal } from "./receiptSigning";

describe("receipt log verification", () => {
  const first = issueEvent();
  const second = issueEvent([first]);
  const third = issueEvent([first, second]);

  it("accepts a complete chain and its external references in any input order", async () => {
    const peer = issueEvent([first, second, third], {}, SECOND_LOG);
    const report = await verifyReceiptLog([peer, third, first, second], {
      heads: logHeads([first, second, third, peer]), expected: [first.id, third.id],
    });
    expect(report).toMatchObject({ events: 4, unsigned: 4, problems: [] });
  });

  it("reports the broken link when edited content gets a newly computed ID", async () => {
    const rewritten = issueEvent([], { amount: first.receipt.amount + 1 });
    expect(parseReceiptEvent(rewritten)).toEqual(rewritten);
    expect((await verifyReceiptLog([rewritten, second], { expected: [first.id] })).problems).toEqual([
      { kind: "broken", log: FIRST_LOG, seq: 2 }, { kind: "missing", id: first.id },
    ]);
  });

  it("reports an intermediate missing position as a gap", async () => {
    expect((await verifyReceiptLog([first, third])).problems).toEqual([{ kind: "gap", log: FIRST_LOG, seq: 2 }]);
  });

  it.each(["heads", "seen", "expected"] as const)("detects a removed tail through %s", async evidence => {
    const observer = issueEvent([first, second], {}, SECOND_LOG);
    const events = evidence === "seen" ? [first, observer] : [first];
    const options = evidence === "heads" ? { heads: logHeads([first, second]) } : evidence === "expected" ? { expected: [second.id] } : {};
    expect((await verifyReceiptLog(events, options)).problems).toEqual([
      { kind: "missing", id: second.id, ...(evidence === "expected" ? {} : { log: FIRST_LOG, seq: 2 }) },
    ]);
  });

  it("reports both branches writing the same next position as a fork", async () => {
    const fork = issueEvent([first], { note: "Concurrent issue" });
    expect((await verifyReceiptLog([first, second, fork])).problems).toEqual([{ kind: "fork", log: FIRST_LOG, seq: 2 }]);
  });

  it("detects a valid signature from a different event substituted into the log", async () => {
    const signer = await createReceiptTestSigner();
    const body = issueBody();
    const signed = finishEvent({ ...body, seal: await makeSeal(eventPayload(body), signer) });
    const next = issueBody([signed]);
    const substituted = finishEvent({ ...next, seal: signed.seal });
    expect(parseReceiptEvent(substituted)).toEqual(substituted);
    expect((await verifyReceiptLog([signed, substituted], { checkSeal })).problems).toEqual([
      { kind: "badSignature", log: FIRST_LOG, seq: 2, id: substituted.id },
    ]);
  });

  it("reports a signer change when the next event loses its signature", async () => {
    const signer = await createReceiptTestSigner();
    const body = issueBody();
    const signed = finishEvent({ ...body, seal: await makeSeal(eventPayload(body), signer) });
    const next = issueBody([signed]);
    const sealedNext = finishEvent({ ...next, seal: await makeSeal(eventPayload(next), signer) });
    expect((await verifyReceiptLog([signed, sealedNext], { checkSeal })).problems).toEqual([]);
    const stripped = finishEvent(next);
    expect((await verifyReceiptLog([signed, stripped], { checkSeal })).problems).toEqual([
      { kind: "signerChanged", log: FIRST_LOG, seq: 2, id: stripped.id },
    ]);
  });

  it.each(["heads", "expected"] as const)("detects replacement of the entire history with a newly linked unsigned history through %s", async evidence => {
    const signer = await createReceiptTestSigner();
    const signedFirst = finishEvent({ ...issueBody(), seal: await makeSeal(eventPayload(issueBody()), signer) });
    const next = issueBody([signedFirst]);
    const signedSecond = finishEvent({ ...next, seal: await makeSeal(eventPayload(next), signer) });
    const original = [signedFirst, signedSecond];
    const rewritten = [first, second];
    expect((await verifyReceiptLog(rewritten, { checkSeal })).problems).toEqual([]);
    const options = evidence === "heads" ? { heads: logHeads(original) } : { expected: original.map(event => event.id) };
    const report = await verifyReceiptLog(rewritten, { ...options, checkSeal });
    expect(report.problems.map(problem => [problem.kind, problem.id])).toEqual(
      (evidence === "heads" ? [signedSecond] : original).map(event => ["missing", event.id]),
    );
  });
});

it("unions overlapping receipt histories commutatively and idempotently", () => {
  const first = issueEvent();
  const second = issueEvent([first]);
  const peer = issueEvent([first], {}, SECOND_LOG);
  const a = [first, second], b = [first, peer];
  expect(mergeEvents(a, b).map(event => event.id)).toEqual([first.id, second.id, peer.id]);
  expect(mergeEvents(b, a)).toEqual(mergeEvents(a, b));
  expect(mergeEvents(a, a)).toEqual(a);
});

it("combines inclusive date and amount bounds with normalized payer text and status", () => {
  const receipt = { payerName: "Ｄｕｍｍｙ Store", amount: 5000, transactionDate: "2026-07-18", issueDate: "2026-09-01" };
  const cases = [
    receipt, { ...receipt, transactionDate: "2026-07-17" }, { ...receipt, transactionDate: "2026-07-19" },
    { ...receipt, amount: 4999 }, { ...receipt, amount: 5001 }, { ...receipt, payerName: "Other test shop" },
    receipt,
  ];
  const issued: ReturnType<typeof issueEvent>[] = [];
  for (const item of cases) issued.push(issueEvent(issued, item));
  const target = issued[0].receipt.id;
  const closed = finishEvent({
    ...nextEventBase(issued, FIRST_LOG, RECEIPT_AT), type: "void", receiptId: target, reason: "Dummy refund",
  });
  const states = receiptStates([...issued, closed]);
  const filter = { from: "2026-07-18", to: "2026-07-18", min: 5000, max: 5000, payer: " dummy " };
  expect(filterReceipts(states, { ...filter, status: "void" }).map(state => state.receipt.id)).toEqual([target]);
  expect(filterReceipts(states, { ...filter, status: "active" }).map(state => state.receipt.id)).toEqual([issued[6].receipt.id]);
});

describe("receive event parsing", () => {
  const body = {
    ...nextEventBase([], FIRST_LOG, RECEIPT_AT), type: "receive" as const,
    document: { ...receivedInput(), id: "dummy-received" },
    original: { name: "dummy.pdf", imageMime: "application/pdf", imagePart: "f:" + "a".repeat(64), imageSize: 4 },
  };

  it("accepts a well-formed receive event", () => {
    const event = finishEvent(body);
    expect(parseReceiptEvent(event)).toEqual(event);
  });

  it.each([
    ["negative amount", { document: { ...body.document, amount: -1 } }],
    ["unknown source", { document: { ...body.document, source: "dummy" } }],
    ["missing original name", { original: { ...body.original, name: undefined } }],
    ["invalid part ID", { original: { ...body.original, imagePart: "dummy" } }],
  ])("rejects a receive event with %s", (_name, overrides) => {
    const event = finishEvent({ ...body, ...overrides } as unknown as typeof body);
    expect(parseReceiptEvent(event)).toBeNull();
  });

  it("keeps a receive event whose kind a later version added", () => {
    const event = finishEvent({
      ...body, document: { ...body.document, kind: "dummy" },
    } as unknown as typeof body);
    expect(parseReceiptEvent(event)).toEqual(event);
  });

  it("flags a document that two devices corrected separately until one is voided", () => {
    const first = finishEvent(body);
    const correct = (log: string, id: string) => finishEvent({
      ...body, log, document: { ...body.document, id, relation: { id: first.document.id, reason: "Dummy fix" } },
    });
    const a = correct("a".repeat(32), "dummy-a"), b = correct("b".repeat(32), "dummy-b");
    const flags = (events: Parameters<typeof receivedStates>[0]) => receivedStates(events).filter(state => state.conflict).map(state => state.document.id).sort();
    expect(flags([first, a])).toEqual([]);
    expect(flags([first, a, b])).toEqual(["dummy-a", "dummy-b"]);
    const { document: _document, original: _original, ...base } = body;
    const voided = finishEvent({ ...base, type: "void" as const, log: b.log, seq: 2, prev: b.id, receiptId: "dummy-b", reason: "Dummy duplicate" });
    expect(flags([first, a, b, voided])).toEqual([]);
  });
});
