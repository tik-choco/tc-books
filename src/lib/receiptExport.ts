// 領収書の一括出力。一覧・履歴・原本・復元用データを 1 つの ZIP にまとめる。

import type { Book } from "../types";
import { makeBundle } from "./bundle";
import { compareEvents, type LogReport, type ReceiptEvent, type ReceiptState } from "./receiptLog";
import { receiptFileName } from "./receiptImage";
import { loadCustomAccounts, loadEntries, loadReceiptEvents } from "./store";
import { readPart } from "./vault/parts";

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
      "10%対象", "10%消費税", "8%対象", "8%消費税", "1%対象", "1%消費税", "対象外・非課税", "仕訳ID", "原本ファイル"],
    ...states.map(({ receipt, status, entryId, event, history }) => {
      const tax = (rate: number) => receipt.taxLines?.find(line => line.rate === rate);
      const closing = history.find(item => item.type === "void" || item.type === "issue" && item.receipt.relation?.id === receipt.id);
      return [
        receipt.no, receipt.transactionDate, receipt.issueDate, receipt.payerName, receipt.amount, receipt.note, receipt.issuerName, receipt.registrationNo,
        receipt.method && (METHOD[receipt.method] ?? receipt.method), receipt.delivery && (receipt.delivery === "paper" ? "書面" : "電子データ"), STATUS[status], receipt.relation?.no,
        closing?.type === "void" ? closing.reason : closing?.type === "issue" ? closing.receipt.relation?.reason : receipt.relation?.reason,
        tax(10)?.amount, tax(10)?.tax, tax(8)?.amount, tax(8)?.tax, tax(1)?.amount, tax(1)?.tax, tax(0)?.amount, entryId,
        originals.get(receipt.id) ?? (event.type === "import" ? "なし(旧版で発行)" : "この端末に未取得"),
      ];
    }),
  ]);
}

export function historyCsv(events: ReceiptEvent[]): string {
  const numbers = new Map(events.map(event => event.type === "issue" ? [event.receipt.id, event.receipt.no] : event.type === "import" ? [event.legacy.id, String(event.legacy.issueNo).padStart(4, "0")] : ["", ""]));
  return csv([
    ["日時", "操作", "番号", "関連する番号", "理由", "履歴", "位置", "記録ID", "直前の記録ID", "署名者"],
    ...[...events].sort(compareEvents).map(event => {
      const relation = event.type === "issue" ? event.receipt.relation : undefined;
      const operation = event.type === "import" ? "旧版から移行" : event.type === "void" ? "取消" : relation ? relation.type === "correct" ? "訂正" : "再交付" : "発行";
      const no = numbers.get(event.type === "issue" ? event.receipt.id : event.type === "import" ? event.legacy.id : event.receiptId);
      return [event.at, operation, no, relation?.no, event.type === "void" ? event.reason : relation?.reason, event.log, event.seq, event.id, event.prev ?? "", event.seal?.did];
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
  /** 原本をこの端末で読めなかった領収書の番号 */
  missing: string[];
}

/** 一覧と原本は `states` の分だけ、履歴と復元用データは帳簿の全件を入れる */
export async function exportReceipts(book: Book, states: ReceiptState[], report: LogReport): Promise<ReceiptArchive> {
  const encoder = new TextEncoder();
  const originals = new Map<string, string>();
  const missing: string[] = [];
  const files: { name: string; bytes: Uint8Array }[] = [];
  for (const { event, receipt } of states) {
    const original = event.type === "issue" ? event.original : undefined;
    if (!original) continue;
    const bytes = await readPart(original.imagePart);
    if (!bytes) { missing.push(receipt.no); continue; }
    const name = receiptFileName(receipt, original.imageMime);
    originals.set(receipt.id, name);
    files.push({ name: `originals/${name}`, bytes });
  }
  const events = loadReceiptEvents(book.id);
  const bundle = makeBundle([{ book, entries: loadEntries(book.id), customAccounts: loadCustomAccounts(book.id), receiptEvents: events }]);
  const text = (name: string, content: string) => ({ name, bytes: encoder.encode(content) });
  return {
    missing,
    bytes: zip([
      text("receipts.csv", receiptsCsv(states, originals)),
      text("history.csv", historyCsv(events)),
      text("verification.json", JSON.stringify({ exportedAt: new Date().toISOString(), ...report }, null, 2)),
      text("tc-books-backup.json", JSON.stringify(bundle)),
      ...files,
    ]),
  };
}
