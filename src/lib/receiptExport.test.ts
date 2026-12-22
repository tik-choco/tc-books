import { beforeEach, expect, it, vi } from "vitest";
import { putLegacyReceipt } from "../testing/legacyReceipts";
import { issueBody, issueEvent, legacyReceipt, receiptInput, renderDummyReceipt } from "../testing/receiptFixtures";
import { exportReceipts, historyCsv, receiptsCsv, zip } from "./receiptExport";
import { finishEvent, importEvent, nextEventBase, receiptStates, verifyReceiptLog } from "./receiptLog";
import { issueReceipt } from "./receipts";
import { appendReceiptEvent, getActiveBook, loadReceiptEvents } from "./store";

const blobs = await vi.hoisted(async () => (await import("../testing/receiptBlobs")).receiptBlobs());
vi.mock("./mistClient", () => blobs);
vi.mock("./receiptSigning", () => ({ receiptSigner: async () => null }));

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

beforeEach(() => {
  localStorage.clear();
  blobs.clear();
});

function unzipStored(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const short = (offset: number) => view.getUint16(offset, true);
  const word = (offset: number) => view.getUint32(offset, true);
  const end = bytes.length - 22;
  expect(word(end)).toBe(0x06054b50);
  expect(short(end + 4)).toBe(0);
  expect(short(end + 6)).toBe(0);
  expect(short(end + 8)).toBe(short(end + 10));
  expect(short(end + 20)).toBe(0);
  const start = word(end + 16);
  expect(start + word(end + 12)).toBe(end);
  const entries = new Map<string, { crc: number; bytes: Uint8Array }>();
  let offset = start;
  for (let i = 0; i < short(end + 10); i++) {
    expect(word(offset)).toBe(0x02014b50);
    expect(short(offset + 8) & 0x800).toBe(0x800);
    expect(short(offset + 10)).toBe(0);
    const crc = word(offset + 16), size = word(offset + 24), length = short(offset + 28);
    expect(word(offset + 20)).toBe(size);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + length));
    const local = word(offset + 42);
    expect(word(local)).toBe(0x04034b50);
    expect(short(local + 6)).toBe(short(offset + 8));
    expect(short(local + 8)).toBe(0);
    expect(word(local + 14)).toBe(crc);
    expect(word(local + 18)).toBe(size);
    expect(word(local + 22)).toBe(size);
    expect(short(local + 26)).toBe(length);
    expect(decoder.decode(bytes.subarray(local + 30, local + 30 + length))).toBe(name);
    const data = local + 30 + length + short(local + 28);
    expect(data + size).toBeLessThanOrEqual(start);
    expect(entries.has(name)).toBe(false);
    entries.set(name, { crc, bytes: bytes.slice(data, data + size) });
    offset += 46 + length + short(offset + 30) + short(offset + 32);
  }
  expect(offset).toBe(end);
  return entries;
}

it("writes consistent local and central ZIP headers with CRC32 and UTF-8 file names", () => {
  const data = encoder.encode("123456789");
  const entries = unzipStored(zip([
    { name: "原本/テスト.png", bytes: data }, { name: "empty.csv", bytes: new Uint8Array() },
  ]));
  expect([...entries.keys()]).toEqual(["原本/テスト.png", "empty.csv"]);
  expect(entries.get("原本/テスト.png")).toEqual({ bytes: data, crc: 0xcbf43926 });
  expect(entries.get("empty.csv")).toEqual({ bytes: new Uint8Array(), crc: 0 });
});

it.each(["=", "+", "-", "@", "\t", "\r"])("neutralizes a CSV formula prefix %j", prefix => {
  const event = issueEvent([], { payerName: prefix + "DUMMY" });
  const expected = prefix === "\r" ? `"'${prefix}DUMMY"` : `'${prefix}DUMMY`;
  expect(receiptsCsv(receiptStates([event]))).toContain(`,${expected},5000,`);
});

it("quotes commas, quotes and newlines and writes BOM and CRLF", () => {
  const event = issueEvent([], { note: 'Dummy, "quote"\nnext' });
  const text = receiptsCsv(receiptStates([event]));
  expect(text.startsWith("\ufeff番号,")).toBe(true);
  expect(text).toContain(',5000,"Dummy, ""quote""\nnext",Dummy Issuer,');
  expect(text).toMatch(/\r\n[^]*\r\n$/);
});

it("escapes a history reason before writing it as CSV", () => {
  const event = issueEvent();
  const closed = finishEvent({
    ...nextEventBase([event], event.log, event.at), type: "void", receiptId: event.receipt.id, reason: '=DUMMY("test",1)',
  });
  expect(historyCsv([closed, event])).toContain(`,取消,${event.receipt.no},,"'=DUMMY(""test"",1)",`);
});

it("reports missing originals and exports all events in the backup even when the list is filtered", async () => {
  const book = getActiveBook();
  const imported = importEvent(legacyReceipt());
  putLegacyReceipt(imported.legacy);
  const first = await issueReceipt(book.id, { input: receiptInput({ payerName: "Dummy A/B" }) }, renderDummyReceipt);
  const unavailable = finishEvent({
    ...issueBody(loadReceiptEvents(book.id), { payerName: "Dummy missing" }, first.log),
    original: { imagePart: "f:" + "f".repeat(64), imageMime: "image/png", imageSize: 10 },
  });
  expect(appendReceiptEvent(book.id, unavailable)).toBe(true);
  const events = loadReceiptEvents(book.id);
  const shown = receiptStates(events).filter(state => state.event.type !== "import");
  const result = await exportReceipts(book, shown, await verifyReceiptLog(events));
  expect(result.missing).toEqual([unavailable.receipt.no]);

  const files = unzipStored(result.bytes);
  const name = `2026-07-16_Dummy A_B_5000_${first.receipt.no}.png`;
  expect([...files.keys()]).toEqual([
    "receipts.csv", "history.csv", "verification.json", "tc-books-backup.json", `originals/${name}`,
  ]);
  expect(files.get(`originals/${name}`)?.bytes).toEqual(encoder.encode(first.receipt.no));
  const csv = decoder.decode(files.get("receipts.csv")!.bytes);
  expect(csv).toContain(name);
  expect(csv).toContain("この端末に未取得");
  expect(csv).not.toContain("\r\n0007,");
  expect(decoder.decode(files.get("history.csv")!.bytes)).toContain(imported.id);
  expect(JSON.parse(decoder.decode(files.get("verification.json")!.bytes))).toMatchObject({ events: 3, problems: [] });
  expect(JSON.parse(decoder.decode(files.get("tc-books-backup.json")!.bytes)).books[0].receiptEvents).toEqual(events);
});
