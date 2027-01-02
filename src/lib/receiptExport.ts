// 領収書の一括出力。一覧・履歴・原本・復元用データを 1 つの ZIP にまとめる。

import type { Book } from "../types";
import { makeBundle } from "./bundle";
import { compareEvents, type LogReport, type ReceiptEvent, type ReceiptState, type ReceivedState } from "./receiptLog";
import { receiptFileName } from "./receiptImage";
import { importMultiBookBundle, loadBooks, loadCustomAccounts, loadEntries, loadReceiptEvents, type ImportResult } from "./store";
import { MAX_PART_BYTES, partId, readPart, writePart } from "./vault/parts";

/** 表計算ソフトが式として実行しないよう、先頭が記号の文字列には ' を付ける */
function csvCell(value: string | number | undefined): string {
  const text = typeof value === "string" && /^[=+\-@\t\r]/.test(value) ? `'${value}` : String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** Excel がそのまま開けるよう、BOM と CRLF を付ける */
function csv(rows: (string | number | undefined)[][]): string {
  return "\ufeff" + rows.map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

const STATUS = { active: "有効", void: "取消", corrected: "訂正済み", reissued: "再交付済み" } as const;
const METHOD: Record<string, string> = { cash: "現金", card: "クレジットカード", transfer: "振込", code: "コード決済", other: "その他" };

export function receiptsCsv(states: ReceiptState[], originals: ReadonlyMap<string, string> = new Map()): string {
  return csv([
    ["番号", "取引年月日", "発行日", "取引先", "取引金額(税込)", "但し書き", "発行者", "登録番号", "支払方法", "交付方法", "状態", "関連する番号", "理由",
      "10%対象", "10%消費税", "8%対象", "8%消費税", "1%対象", "1%消費税", "対象外・非課税", "仕訳ID", "原本ファイル", "種類", "返還の元の番号", "明細"],
    ...states.map(({ receipt, status, entryId, event, history }) => {
      const tax = (rate: number) => receipt.taxLines?.find(line => line.rate === rate);
      const closing = history.find(item => item.type === "void" || item.type === "issue" && item.receipt.relation?.id === receipt.id);
      return [
        receipt.no, receipt.transactionDate, receipt.issueDate, receipt.payerName, receipt.amount, receipt.note, receipt.issuerName, receipt.registrationNo,
        receipt.method && (METHOD[receipt.method] ?? receipt.method), receipt.delivery && (receipt.delivery === "paper" ? "書面" : "電子データ"), STATUS[status], receipt.relation?.no,
        closing?.type === "void" ? closing.reason : closing?.type === "issue" ? closing.receipt.relation?.reason : receipt.relation?.reason,
        tax(10)?.amount, tax(10)?.tax, tax(8)?.amount, tax(8)?.tax, tax(1)?.amount, tax(1)?.tax, tax(0)?.amount, entryId,
        originals.get(receipt.id) ?? (event.type === "import" ? "なし(旧版で発行)" : "この端末に未取得"),
        receipt.returnOf ? receipt.registrationNo ? "適格返還請求書" : "返金明細書" : "領収書", receipt.returnOf?.no,
        receipt.items?.map(item => [item.name, item.quantity, `${item.rate}%`, item.amount].filter(part => part !== undefined).join(" ")).join(" / "),
      ];
    }),
  ]);
}

const KIND: Record<string, string> = { receipt: "領収書", invoice: "請求書", estimate: "見積書", contract: "契約書", other: "その他" };

export function receivedCsv(states: ReceivedState[], files: ReadonlyMap<string, string> = new Map()): string {
  return csv([
    ["取引年月日", "取引先", "取引金額(税込)", "種類", "受領方法", "登録番号", "メモ", "状態", "理由", "仕訳ID", "登録日時", "記録ID", "受け取ったファイル名", "保存ファイル"],
    ...states.map(({ document, original, event, status, history }) => {
      const closing = history.find(item => item !== event);
      return [
        document.transactionDate, document.partner, document.amount, KIND[document.kind] ?? document.kind, document.source === "paper" ? "書面(画像)" : "電子データ",
        document.registrationNo, document.note, STATUS[status], closing?.type === "void" ? closing.reason : closing?.document.relation?.reason ?? document.relation?.reason,
        document.entryId, event.at, event.id, original.name, files.get(document.id) ?? "この端末に未取得",
      ];
    }),
  ]);
}

export function historyCsv(events: ReceiptEvent[]): string {
  const numbers = new Map(events.map(event => event.type === "issue" ? [event.receipt.id, event.receipt.no] : event.type === "import" ? [event.legacy.id, String(event.legacy.issueNo).padStart(4, "0")] : event.type === "receive" ? [event.document.id, `受領 ${event.document.partner}`] : ["", ""]));
  return csv([
    ["日時", "操作", "番号", "関連する番号", "理由", "履歴", "位置", "記録ID", "直前の記録ID", "署名者"],
    ...[...events].sort(compareEvents).map(event => {
      const relation = event.type === "issue" ? event.receipt.relation : undefined;
      const operation = event.type === "import" ? "旧版から移行" : event.type === "void" ? "取消" : event.type === "receive" ? event.document.relation ? "受領記録の訂正" : "受領" : event.receipt.returnOf && !relation ? "返還" : relation ? relation.type === "correct" ? "訂正" : "再交付" : "発行";
      const no = numbers.get(event.type === "issue" ? event.receipt.id : event.type === "import" ? event.legacy.id : event.type === "receive" ? event.document.id : event.receiptId);
      return [event.at, operation, no, relation?.no, event.type === "void" ? event.reason : event.type === "receive" ? event.document.relation?.reason : relation?.reason, event.log, event.seq, event.id, event.prev ?? "", event.seal?.did];
    }),
  ]);
}

let crcTable: Uint32Array | undefined;
function crc32(bytes: Uint8Array): number {
  crcTable ??= Uint32Array.from({ length: 256 }, (_, n) => {
    for (let bit = 0; bit < 8; bit++) n = n & 1 ? 0xedb88320 ^ n >>> 1 : n >>> 1;
    return n;
  });
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ crc >>> 8;
  return (crc ^ 0xffffffff) >>> 0;
}

/** 無圧縮の ZIP。原本は PNG なので、圧縮しても小さくならない */
export function zip(files: { name: string; bytes: Uint8Array }[]): Uint8Array<ArrayBuffer> {
  if (files.length > 65535 || files.reduce((sum, file) => sum + file.bytes.length, 0) > 2 ** 31) throw new Error("ZIP が大きすぎます。期間を絞ってください。");
  const encoder = new TextEncoder();
  const entries = files.map(({ name, bytes }) => ({ name: encoder.encode(name), bytes, crc: crc32(bytes) }));
  const out = new Uint8Array(entries.reduce((sum, { name, bytes }) => sum + 76 + name.length * 2 + bytes.length, 22));
  const view = new DataView(out.buffer);
  let at = 0;
  const header = (signature: number, fields: [size: 2 | 4, value: number][]) => {
    for (const [size, value] of [[4, signature], ...fields] as [2 | 4, number][]) {
      if (size === 2) view.setUint16(at, value, true); else view.setUint32(at, value, true);
      at += size;
    }
  };
  const put = (bytes: Uint8Array) => { out.set(bytes, at); at += bytes.length; };
  // 版 2.0、UTF-8 の名前、無圧縮、日付 1980-01-01
  const common = ({ name, bytes, crc }: typeof entries[number]): [2 | 4, number][] =>
    [[2, 20], [2, 0x800], [2, 0], [2, 0], [2, 0x21], [4, crc], [4, bytes.length], [4, bytes.length], [2, name.length], [2, 0]];
  const offsets = entries.map(entry => {
    const offset = at;
    header(0x04034b50, common(entry));
    put(entry.name);
    put(entry.bytes);
    return offset;
  });
  const start = at;
  entries.forEach((entry, index) => {
    header(0x02014b50, [[2, 20], ...common(entry), [2, 0], [2, 0], [2, 0], [4, 0], [4, offsets[index]]]);
    put(entry.name);
  });
  header(0x06054b50, [[2, 0], [2, 0], [2, entries.length], [2, entries.length], [4, at - start], [4, start], [2, 0]]);
  return out;
}

export interface ReceiptArchive {
  bytes: Uint8Array<ArrayBuffer>;
  /** 原本をこの端末で読めなかった、領収書の番号と受け取ったファイルの名前 */
  missing: string[];
}

function receivedFileName({ document, original }: ReceivedState): string {
  const safe = (text: string) => text.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_");
  const extension = /\.[a-z0-9]{1,8}$/i.exec(original.name)?.[0] ?? "";
  return `${document.transactionDate}_${safe(document.partner).slice(0, 60)}_${document.amount}_${document.id.slice(0, 8)}${extension}`;
}

/** 一覧と原本は `states` と `received` の分だけ、履歴と復元用データは帳簿の全件を入れる */
export async function exportReceipts(book: Book, states: ReceiptState[], received: ReceivedState[], report: LogReport): Promise<ReceiptArchive> {
  const encoder = new TextEncoder();
  const originals = new Map<string, string>();
  const missing: string[] = [];
  const files: { name: string; bytes: Uint8Array }[] = [];
  for (const { event, receipt } of states) {
    const original = event.type === "issue" ? event.original : undefined;
    if (!original) continue;
    const bytes = await readPart(original.imagePart, original.imageSize);
    if (!bytes) { missing.push(receipt.no); continue; }
    const name = receiptFileName(receipt, original.imageMime);
    originals.set(receipt.id, name);
    files.push({ name: `originals/${name}`, bytes });
  }
  const receivedFiles = new Map<string, string>();
  for (const state of received) {
    const bytes = await readPart(state.original.imagePart, state.original.imageSize);
    if (!bytes) { missing.push(state.original.name); continue; }
    const name = receivedFileName(state);
    receivedFiles.set(state.document.id, name);
    files.push({ name: `received/${name}`, bytes });
  }
  const events = loadReceiptEvents(book.id);
  const bundle = makeBundle([{ book, entries: loadEntries(book.id), customAccounts: loadCustomAccounts(book.id), receiptEvents: events }]);
  const text = (name: string, content: string) => ({ name, bytes: encoder.encode(content) });
  return {
    missing,
    bytes: zip([
      text("receipts.csv", receiptsCsv(states, originals)),
      text("received.csv", receivedCsv(received, receivedFiles)),
      text("history.csv", historyCsv(events)),
      text("verification.json", JSON.stringify({ exportedAt: new Date().toISOString(), ...report }, null, 2)),
      text("tc-books-backup.json", JSON.stringify(bundle)),
      ...files,
    ]),
  };
}

// --- 読み込み ---------------------------------------------------------------

const MAX_BUNDLE_BYTES = 120 * 1024 * 1024;

async function inflate(bytes: Uint8Array<ArrayBuffer>, limit: number): Promise<Uint8Array> {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { void reader.cancel(); throw new Error("ZIP の中のファイルが大きすぎます。"); }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
  return out;
}

/** ZIP の中のファイルを 1 つずつ読む。表計算ソフトや OS で圧縮し直した ZIP も読めるよう deflate に対応する */
export function unzip(zipped: Uint8Array): { name: string; size: number; read: () => Promise<Uint8Array> }[] {
  const bytes = new Uint8Array(zipped);
  const view = new DataView(bytes.buffer);
  const invalid = () => new Error("ZIP ファイルを読み取れません。");
  let end = bytes.length - 22;
  while (end >= 0 && end >= bytes.length - 22 - 65535 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0 || view.getUint32(end, true) !== 0x06054b50) throw invalid();
  try {
    let at = view.getUint32(end + 16, true);
    return Array.from({ length: view.getUint16(end + 10, true) }, () => {
      if (view.getUint32(at, true) !== 0x02014b50) throw invalid();
      const [flags, method] = [view.getUint16(at + 8, true), view.getUint16(at + 10, true)];
      const [crc, packed, size] = [view.getUint32(at + 16, true), view.getUint32(at + 20, true), view.getUint32(at + 24, true)];
      const nameLength = view.getUint16(at + 28, true), offset = view.getUint32(at + 42, true);
      const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
      at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
      return {
        name, size,
        async read() {
          if (flags & 1 || method !== 0 && method !== 8) throw invalid();
          const start = offset + 30 + view.getUint16(offset + 26, true) + view.getUint16(offset + 28, true);
          const data = bytes.slice(start, start + packed);
          const content = method === 8 ? await inflate(data, size) : data;
          if (content.length !== size || crc32(content) !== crc) throw new Error(`ZIP の中の ${name} が壊れています。`);
          return content;
        },
      };
    });
  } catch (error) {
    throw error instanceof RangeError ? invalid() : error;
  }
}

/** exportReceipts の ZIP から、帳簿と履歴を取り込み、この端末に無い原本を戻す */
export async function importReceiptArchive(zipped: Uint8Array): Promise<ImportResult & { originalsRestored: number; unreadable: string[] }> {
  const files = unzip(zipped);
  const backup = files.find(file => /(^|\/)tc-books-backup\.json$/.test(file.name));
  if (!backup) throw new Error("tc-books-backup.json が ZIP の中にありません。");
  if (backup.size > MAX_BUNDLE_BYTES) throw new Error("バックアップが大きすぎます。");
  // 途中のファイルが壊れていても帳簿と履歴は戻るよう、先に取り込む。
  const result = importMultiBookBundle(new TextDecoder().decode(await backup.read()));
  const wanted = new Map(loadBooks().flatMap(book => loadReceiptEvents(book.id)).flatMap(event => "original" in event && event.original ? [[event.original.imagePart, event.original.imageSize] as const] : []));
  let originalsRestored = 0;
  const unreadable: string[] = [];
  for (const file of files) {
    if (!/(^|\/)(originals|received)\/[^/]+$/.test(file.name) || file.size > MAX_PART_BYTES) continue;
    const bytes = await file.read().catch(() => null);
    if (!bytes) { unreadable.push(file.name); continue; }
    // 内容のハッシュが履歴と一致するものだけを受け入れる。
    const id = await partId(bytes);
    if (wanted.get(id) !== bytes.length || await readPart(id, bytes.length)) continue;
    await writePart(id, bytes);
    originalsRestored++;
  }
  return { ...result, originalsRestored, unreadable };
}
