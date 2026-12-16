// 領収書発行 (receipt issuance) の構築・検証・仕訳変換ロジック。
// 自分が受け取った金銭に対して渡す正式な領収書を発行する機能で、既存の
// ReceiptImport (受け取った領収書のOCR取り込み) とは別物。

import type { IssuedReceipt, JournalEntry, ReceiptIssueInput } from "../types";
import { buildQuickEntry } from "./journal";
import type { Locale } from "./locale";
import { messages } from "./messages";

// Every participant chooses the same original when timestamps tie.
export function receiptNumberConflicts(receipts: IssuedReceipt[]): Map<string, "original" | "later"> {
  const first = new Map<number, IssuedReceipt>();
  const conflicts = new Map<string, "original" | "later">();
  for (const receipt of receipts) {
    const previous = first.get(receipt.issueNo);
    if (!previous) { first.set(receipt.issueNo, receipt); continue; }
    const delta = Date.parse(receipt.createdAt) - Date.parse(previous.createdAt);
    const earlier = delta < 0 || delta === 0 && receipt.id < previous.id;
    const original = earlier ? receipt : previous;
    first.set(receipt.issueNo, original);
    conflicts.set(original.id, "original");
    conflicts.set(earlier ? previous.id : receipt.id, "later");
  }
  return conflicts;
}

export function newReceiptId(): string {
  return crypto.randomUUID();
}

/** "No. 0001" (4桁ゼロ埋め、5桁以上はそのまま) */
export function formatReceiptNo(issueNo: number): string {
  const s = String(issueNo);
  return `No. ${s.length >= 4 ? s : s.padStart(4, "0")}`;
}

/** "¥12,345" */
export function formatYen(amount: number): string {
  return `¥${amount.toLocaleString("ja-JP")}`;
}

/** 末尾が"様"ならそのまま (例 "上様")、それ以外は `${payerName} 様` */
export function formatPayerName(payerName: string): string {
  return payerName.endsWith("様") ? payerName : `${payerName} 様`;
}

/**
 * 検証: 宛名・但し書き・発行者名はtrim後非空 / 金額は正の整数 / 発行日はYYYY-MM-DD。
 * locale に応じたエラーメッセージの配列、空配列=OK
 */
export function validateReceiptInput(input: ReceiptIssueInput, locale: Locale = "ja"): string[] {
  const t = messages[locale];
  const errors: string[] = [];

  if (input.payerName.trim() === "") {
    errors.push(t.receiptPayerRequired);
  }

  if (!Number.isInteger(input.amount) || input.amount <= 0) {
    errors.push(t.receiptAmountInvalid);
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.issueDate)) {
    errors.push(t.receiptDateInvalid);
  }

  if (input.note.trim() === "") {
    errors.push(t.receiptNoteRequired);
  }

  if (input.issuerName.trim() === "") {
    errors.push(t.receiptIssuerRequired);
  }

  return errors;
}

export function buildIssuedReceipt(input: ReceiptIssueInput, issueNo: number): IssuedReceipt {
  return {
    payerName: input.payerName,
    amount: Math.trunc(input.amount),
    issueDate: input.issueDate,
    note: input.note,
    issuerName: input.issuerName,
    id: newReceiptId(),
    issueNo,
    createdAt: new Date().toISOString(),
  };
}

/**
 * 売上仕訳への変換: buildQuickEntry({ kind: "income", source: "receipt" }) に委譲。
 * 借方=受取手段(methodAccountId) / 貸方=収益科目(revenueAccountId)、date=receipt.issueDate、
 * description=`領収書発行 ${formatReceiptNo(receipt.issueNo)} ${formatPayerName(receipt.payerName)}`
 */
export function buildReceiptJournalEntry(
  receipt: IssuedReceipt,
  methodAccountId: string,
  revenueAccountId: string,
): JournalEntry {
  return buildQuickEntry({
    kind: "income",
    date: receipt.issueDate,
    amount: receipt.amount,
    categoryAccountId: revenueAccountId,
    methodAccountId,
    description: `領収書発行 ${formatReceiptNo(receipt.issueNo)} ${formatPayerName(receipt.payerName)}`,
    source: "receipt",
  });
}
