import { files } from "../testing/opfs";
import { crc32, deflateRawSync } from "node:zlib";
import { beforeEach, expect, it, vi } from "vitest";
import { putLegacyReceipt } from "../testing/legacyReceipts";
import { dummyReceivedFile, issueBody, issueEvent, journalChoice, legacyReceipt, receiptInput, receivedInput, renderDummyReceipt, returnOf, saveStorage } from "../testing/receiptFixtures";
import { exportReceipts, historyCsv, importReceiptArchive, receiptsCsv, receivedCsv, zip } from "./receiptExport";
import { finishEvent, importEvent, nextEventBase, receiptStates, receivedStates, verifyReceiptLog } from "./receiptLog";
import { issueReceipt, receiveDocument } from "./receipts";
import { appendReceiptEvent, createBook, getActiveBook, loadBooks, loadEntries, loadReceiptEvents } from "./store";
import { partId, readPart } from "./vault/parts";

const blobs = await vi.hoisted(async () => (await import("../testing/receiptBlobs")).receiptBlobs());
vi.mock("./mistClient", () => blobs);
vi.mock("./receiptSigning", () => ({ receiptSigner: async () => null }));

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

beforeEach(() => {
  localStorage.clear();
  blobs.clear();
  files().clear();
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
  const entries = new Map<string, { crc: number; bytes: Uint8Array; data: number; central: number; local: number }>();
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
    entries.set(name, { crc, bytes: bytes.slice(data, data + size), data, central: offset, local });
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
  expect(entries.get("原本/テスト.png")).toMatchObject({ bytes: data, crc: 0xcbf43926 });
  expect(entries.get("empty.csv")).toMatchObject({ bytes: new Uint8Array(), crc: 0 });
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
  const result = await exportReceipts(book, shown, [], await verifyReceiptLog(events));
  expect(result.missing).toEqual([unavailable.receipt.no]);

  const files = unzipStored(result.bytes);
  const name = `2026-07-16_Dummy A_B_5000_${first.receipt.no}.png`;
  expect([...files.keys()]).toEqual([
    "receipts.csv", "received.csv", "history.csv", "verification.json", "tc-books-backup.json", `originals/${name}`,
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

it("neutralizes formula prefixes in the partner, memo and file name in received.csv", async () => {
  const received = await receiveDocument(getActiveBook().id,
    receivedInput({ partner: "=DUMMY", note: "+DUMMY" }), { ...dummyReceivedFile, name: "@DUMMY.pdf" });
  const row = receivedCsv(receivedStates([received])).split("\r\n")[1];
  expect(row).toContain(",'=DUMMY,1100,");
  expect(row).toContain(",'+DUMMY,有効,");
  expect(row).toContain(",'@DUMMY.pdf,この端末に未取得");
});

it("labels received and refund events in history.csv", async () => {
  const book = getActiveBook();
  const received = await receiveDocument(book.id, receivedInput(), dummyReceivedFile);
  const issued = await issueReceipt(book.id, { input: receiptInput() }, renderDummyReceipt);
  const refund = await issueReceipt(book.id, {
    input: receiptInput({ returnOf: returnOf(issued.receipt) }),
  }, renderDummyReceipt);
  const csv = historyCsv(loadReceiptEvents(book.id));
  const rows = csv.split("\r\n").map(row => row.split(","));
  expect(rows.find(row => row[7] === received.id)?.slice(1, 3)).toEqual(["受領", "受領 Dummy Vendor"]);
  expect(rows.find(row => row[7] === refund.id)?.slice(1, 3)).toEqual(["返還", refund.receipt.no]);
});

async function makeArchive() {
  const book = createBook("Dummy archive ledger", "circle");
  const issued = await issueReceipt(book.id, { input: receiptInput(), journal: journalChoice }, renderDummyReceipt);
  const received = await receiveDocument(book.id, receivedInput(), dummyReceivedFile);
  const events = loadReceiptEvents(book.id);
  const archive = await exportReceipts(book, receiptStates(events), receivedStates(events), await verifyReceiptLog(events));
  localStorage.clear();
  blobs.clear();
  files().clear();
  return { book, issued, received, events, bytes: archive.bytes };
}

function deflatedZip(files: Map<string, { bytes: Uint8Array }>) {
  const archived = zip([...files].map(([name, file]) => ({ name, bytes: deflateRawSync(file.bytes) })));
  const entries = unzipStored(archived);
  const view = new DataView(archived.buffer);
  for (const [name, { central, local }] of entries) {
    const { bytes } = files.get(name)!;
    view.setUint16(local + 8, 8, true);
    view.setUint32(local + 14, crc32(bytes), true);
    view.setUint32(local + 22, bytes.length, true);
    view.setUint16(central + 10, 8, true);
    view.setUint32(central + 16, crc32(bytes), true);
    view.setUint32(central + 24, bytes.length, true);
  }
  return archived;
}

it("restores the ledger, history, journal and issued and received originals from an exported ZIP", async () => {
  const { book, issued, received, events, bytes } = await makeArchive();
  expect(await readPart(issued.original.imagePart)).toBeNull();
  expect(await readPart(received.original.imagePart)).toBeNull();
  const result = await importReceiptArchive(bytes);
  expect(result).toMatchObject({ booksCreated: 1, entriesAdded: 1, receiptEventsAdded: 2, originalsRestored: 2, unreadable: [] });
  const restored = loadBooks().find(item => item.name === book.name)!;
  expect(restored.kind).toBe(book.kind);
  expect(loadReceiptEvents(restored.id)).toEqual(events);
  expect(loadEntries(restored.id)).toEqual([issued.entry]);
  expect(await readPart(issued.original.imagePart)).toEqual(encoder.encode(issued.receipt.no));
  expect(await readPart(received.original.imagePart)).toEqual(dummyReceivedFile.bytes);
});

it("does not duplicate data when importing an archive twice", async () => {
  const { book, bytes, events, issued } = await makeArchive();
  await importReceiptArchive(bytes);
  const result = await importReceiptArchive(bytes);
  expect(result).toMatchObject({ booksCreated: 0, entriesAdded: 0, receiptEventsAdded: 0, originalsRestored: 0, unreadable: [] });
  const matching = loadBooks().filter(item => item.name === book.name);
  expect(matching).toHaveLength(1);
  expect(loadReceiptEvents(matching[0].id)).toEqual(events);
  expect(loadEntries(matching[0].id)).toEqual([issued.entry]);
});

it("imports an archive repacked with ZIP deflate", async () => {
  const { book, bytes, received, events } = await makeArchive();
  const result = await importReceiptArchive(deflatedZip(unzipStored(bytes)));
  expect(result).toMatchObject({ receiptEventsAdded: 2, originalsRestored: 2, unreadable: [] });
  const restored = loadBooks().find(item => item.name === book.name)!;
  expect(loadReceiptEvents(restored.id)).toEqual(events);
  expect(await readPart(received.original.imagePart)).toEqual(dummyReceivedFile.bytes);
});

it("reports a CRC-mismatched original and restores the ledger and remaining original", async () => {
  const { book, bytes, events, issued, received } = await makeArchive();
  const [name, file] = [...unzipStored(bytes)].find(([name]) => name.startsWith("received/"))!;
  bytes[file.data] ^= 1;
  const result = await importReceiptArchive(bytes);
  expect(result).toMatchObject({ entriesAdded: 1, originalsRestored: 1, unreadable: [name] });
  const restored = loadBooks().find(item => item.name === book.name)!;
  expect(restored.kind).toBe(book.kind);
  expect(loadReceiptEvents(restored.id)).toEqual(events);
  expect(loadEntries(restored.id)).toEqual([issued.entry]);
  expect(await readPart(received.original.imagePart)).toBeNull();
  expect(await readPart(issued.original.imagePart)).toEqual(encoder.encode(issued.receipt.no));
});

it("ignores an archive file whose bytes are not referenced by the history", async () => {
  const { bytes } = await makeArchive();
  const files = [...unzipStored(bytes)].map(([name, file]) => ({ name, bytes: file.bytes }));
  const unreferenced = encoder.encode("Dummy unrelated file");
  const result = await importReceiptArchive(zip([...files, { name: "received/dummy-unreferenced.pdf", bytes: unreferenced }]));
  expect(result).toMatchObject({ originalsRestored: 2, unreadable: [] });
  expect(await readPart(await partId(unreferenced))).toBeNull();
});

it.each(["missing backup", "not ZIP", "truncated ZIP"] as const)("leaves the destination unchanged for %s", async kind => {
  const { bytes } = await makeArchive();
  const badInput = {
    "missing backup": zip([{ name: "history.csv", bytes: encoder.encode("Dummy history") }]),
    "not ZIP": encoder.encode("Dummy file"),
    "truncated ZIP": bytes.slice(0, Math.floor(bytes.length / 2)),
  }[kind];
  createBook("Dummy existing ledger", "circle");
  const previous = saveStorage();
  await expect(importReceiptArchive(badInput)).rejects.toThrow(
    kind === "missing backup" ? "tc-books-backup.json" : "ZIP ファイルを読み取れません",
  );
  expect(saveStorage()).toEqual(previous);
});
