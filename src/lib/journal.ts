// Journal entry construction, validation, and quick-entry conversion.
// The logic lives in journalCore.ts (pure, shared with the CLI); validateEntry
// here defaults to resolving accounts in the active book.

import type { Account, JournalEntry } from "../types";
import { accountById } from "./accounts";
import { validateEntry as validateEntryWith } from "./journalCore";

export {
  buildQuickEntry,
  calendarDate,
  entryCreditTotal,
  entryDebitTotal,
  entryIssues,
  newEntryId,
  nowIso,
  todayYmd,
} from "./journalCore";
export type { QuickEntryInput } from "./journalCore";

/**
 * 検証: 行が1つ以上 / 各行はdebit・creditの一方のみ正の整数 / 借方合計===貸方合計 /
 * accountIdが存在 / dateがYYYY-MM-DD。エラーメッセージ(日本語)の配列、空配列=OK
 */
export function validateEntry(entry: JournalEntry, resolveAccount: (id: string) => Account | undefined = (id) => accountById(id)): string[] {
  return validateEntryWith(entry, resolveAccount);
}
