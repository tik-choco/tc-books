import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseBundle } from '../src/lib/bundle.ts';
import { calendarDate, entryDebitTotal } from '../src/lib/journalCore.ts';
import { compareEvents, filterReceipts, filterReceived, journalProblems, receiptStates, receivedStates, stampDuty, verifyReceiptLog } from '../src/lib/receiptLog.ts';
import type { JournalProblem, LogProblem } from '../src/lib/receiptLog.ts';
import { checkSeal } from '../src/lib/receiptSeal.ts';
import { loadReceiptEvents, receiptLogEvidence, restoreReceiptEntries } from '../src/lib/store.ts';
import { BOOK_OPTION, find, opt, selectBook, string, table, yen } from './command.ts';
import type { Command, Io, Values } from './command.ts';

export const RECEIPT_HELP = `Receipts
  receipts [--from <date>] [--to <date>] [--min <yen>] [--max <yen>] [--payer <text>] [--status <status>]
                                       List receipts and refund documents. Dates filter by transaction date.
                                       Status is active, void, corrected or reissued.
  received [--from <date>] [--to <date>] [--min <yen>] [--max <yen>] [--partner <text>] [--status <status>]
                                       List received documents by transaction date, amount and partner.
                                       Status is active, void or corrected. Accepts --book and --json.
  receipt get <receipt>                Show a receipt by number, id or unique id prefix (4+ characters)
                                       Includes items, the original receipt number for a refund, and the amount refunded.
  receipt verify [--against <backup.json>]
                                       Check the receipt log and linked entries. Exit 1 if problems are found.
                                       Compare with an earlier backup to check for missing history.
  receipt repair                       Restore linked entries from the log and list cases for manual review
                                       Use the app to issue or void receipts and render originals.
                                       Use the app to register received documents.`;

const RECEIVED_STATUSES = ['active', 'void', 'corrected'] as const;
const STATUSES = [...RECEIVED_STATUSES, 'reissued'] as const;

function optionalDate(values: Values, key: string): string | undefined {
  const value = opt(values, key);
  return value === undefined ? undefined : calendarDate(value);
}

function optionalAmount(values: Values, key: string): number | undefined {
  const value = opt(values, key)?.trim();
  if (value === undefined) return undefined;
  const amount = Number(value.replaceAll(',', ''));
  if (!/^(\d+|\d{1,3}(,\d{3})+)$/.test(value) || !Number.isSafeInteger(amount)) {
    throw new Error(`--${key} needs a non-negative whole number of yen`);
  }
  return amount;
}

function listFilter<T extends string>(values: Values, statuses: readonly T[]) {
  const statusText = opt(values, 'status');
  const status = statuses.find((value) => value === statusText);
  if (statusText !== undefined && status === undefined) throw new Error(`--status must be one of ${statuses.join(', ')}`);
  return {
    from: optionalDate(values, 'from'),
    to: optionalDate(values, 'to'),
    min: optionalAmount(values, 'min'),
    max: optionalAmount(values, 'max'),
    status,
  };
}

async function expectedEvents(io: Io, file: string, bookId: string): Promise<string[]> {
  if (!file) throw new Error('--against needs a backup file');
  const raw = file === '-' ? await io.stdin() : readFileSync(resolve(io.cwd, file), 'utf8');
  const books = parseBundle(raw);
  const withReceipts = books.filter((book) => book.receiptEvents?.length);
  const backup = books.find(({ book }) => book.id === bookId) ?? (withReceipts.length === 1 ? withReceipts[0] : undefined);
  if (!backup) throw new Error(`The backup needs book ${bookId} or exactly one book with receipt events`);
  return (backup.receiptEvents ?? []).map((event) => event.id);
}

const LOG_MESSAGES: Record<LogProblem['kind'], string> = {
  damaged: 'Damaged event record',
  gap: 'Missing position in the log',
  broken: 'Event does not link to the previous event',
  fork: 'Multiple events at the same log position',
  missing: 'Missing event',
  badSignature: 'Invalid event signature',
  signerChanged: 'Signer changed or signature missing',
};

function logProblemText({ kind, log, seq, id }: LogProblem): string {
  const location = [log && `log ${log}`, seq !== undefined && `position ${seq}`, id && `event ${id}`].filter(Boolean).join(', ');
  return location ? `${LOG_MESSAGES[kind]} (${location})` : LOG_MESSAGES[kind];
}

const JOURNAL_MESSAGES: Record<JournalProblem['kind'], string> = {
  missingEntry: 'Linked entry is missing',
  changedEntry: 'Entry date or total differs from the receipt log',
  missingReversal: 'Reversal entry is missing',
  reversedActive: 'An active receipt has a reversal entry',
};

function journalProblemText({ kind, no, entryId }: JournalProblem): string {
  return `Receipt No. ${no}, entry ${entryId}: ${JOURNAL_MESSAGES[kind]}`;
}

export const RECEIPT_COMMANDS: Record<string, Command> = {
  receipts: {
    args: [0, 0],
    options: { ...BOOK_OPTION, from: string, to: string, min: string, max: string, payer: string, status: string },
    run({ store }, _args, values) {
      const book = selectBook(store, opt(values, 'book'));
      const receipts = filterReceipts(receiptStates(loadReceiptEvents(book.id)), {
        ...listFilter(values, STATUSES),
        payer: opt(values, 'payer'),
      }).map(({ receipt, status, entryId, replacedBy, numberConflict, conflict }) => ({
        ...receipt, status, entryId, replacedBy, numberConflict, conflict,
      }));
      const rows = receipts.map(({ no, transactionDate, amount, payerName, status, id, returnOf, registrationNo }) => [
        no, returnOf ? registrationNo ? 'Qualified refund invoice' : 'Refund statement' : 'Receipt',
        transactionDate, yen(amount), payerName, status, id,
      ]);
      return {
        text: rows.length ? table([['No.', 'Kind', 'Transaction date', 'Amount', 'Payer', 'Status', 'Id'], ...rows], [3]) : 'No matching receipts',
        json: { bookId: book.id, receipts },
      };
    },
  },
  received: {
    args: [0, 0],
    options: { ...BOOK_OPTION, from: string, to: string, min: string, max: string, partner: string, status: string },
    run({ store }, _args, values) {
      const book = selectBook(store, opt(values, 'book'));
      const received = filterReceived(receivedStates(loadReceiptEvents(book.id)), {
        ...listFilter(values, RECEIVED_STATUSES),
        payer: opt(values, 'partner'),
      }).map(({ document, original, status, replacedBy }) => ({ ...document, original, status, replacedBy }));
      const rows = received.map(({ transactionDate, partner, amount, kind, status, original, id }) => [
        transactionDate, partner, yen(amount), kind, status, original.name, id,
      ]);
      return {
        text: rows.length ? table([['Transaction date', 'Partner', 'Amount', 'Kind', 'Status', 'File', 'Id'], ...rows], [2]) : 'No matching received documents',
        json: { bookId: book.id, received },
      };
    },
  },
  'receipt get': {
    args: [1, 1],
    options: BOOK_OPTION,
    run({ store }, [ref], values) {
      const book = selectBook(store, opt(values, 'book'));
      const states = receiptStates(loadReceiptEvents(book.id)).map((state) => ({ ...state, id: state.receipt.id }));
      const state = find(states, ref, 'receipt', ({ receipt }) => [receipt.no]);
      const { receipt, status, entryId, replacedBy, numberConflict, conflict, returns } = state;
      const refundedAmount = (returns ?? []).reduce((sum, item) => sum + item.amount, 0);
      const entry = entryId ? store.entries(book.id).find((item) => item.id === entryId) ?? null : null;
      const duty = state.event.type === 'import' ? null : stampDuty(receipt);
      const history = [...state.history].sort(compareEvents).map((event) => ({
        type: event.type,
        at: event.at,
        reason: event.type === 'void' ? event.reason : event.type === 'issue' ? event.receipt.relation?.reason ?? null : null,
        signed: !!event.seal,
      }));
      const rows = [
        ['No.', receipt.no],
        ['Id', receipt.id],
        ['Status', status],
        ['Transaction date', receipt.transactionDate],
        ['Issue date', receipt.issueDate],
        ['Payer', receipt.payerName],
        ['Amount', yen(receipt.amount)],
        ['Note', receipt.note],
        ['Issuer', receipt.issuerName],
        ...(receipt.method ? [['Payment method', receipt.method]] : []),
        ...(receipt.delivery ? [['Delivery', receipt.delivery]] : []),
        ...(receipt.business === undefined ? [] : [['Business receipt', receipt.business ? 'yes' : 'no']]),
        ...(receipt.registrationNo ? [['Registration no.', receipt.registrationNo]] : []),
        ...(receipt.relation ? [['Previous receipt', receipt.relation.no]] : []),
        ...(receipt.returnOf ? [['Refund of', `${receipt.returnOf.no} (${receipt.returnOf.transactionDate})`]] : []),
        ...(returns ? [['Amount refunded', yen(refundedAmount)]] : []),
        ...(replacedBy ? [['Replacement id', replacedBy]] : []),
        ...(numberConflict ? [['Number conflict', numberConflict]] : []),
        ...(conflict ? [['Conflicting events', 'yes']] : []),
        ['Linked entry', entry ? `${entry.id}  ${entry.date}  ${entry.description}  ${yen(entryDebitTotal(entry))}` : entryId ? `${entryId} (missing)` : 'None'],
        ['Estimated stamp duty', duty === null ? 'Unknown (legacy receipt)' : yen(duty)],
      ];
      const taxRows = receipt.taxLines?.map(({ rate, amount, tax, label }) => [`${rate}%`, yen(amount), yen(tax), label ?? '']) ?? [];
      const itemRows = receipt.items?.map(({ name, quantity, rate, amount }) => [name, quantity ?? '', `${rate}%`, yen(amount)]) ?? [];
      const historyRows = history.map(({ type, at, signed, reason }) => [type, at, signed ? 'yes' : 'no', reason ?? '']);
      return {
        text: [
          table(rows),
          ...(itemRows.length ? [table([['Item', 'Quantity', 'Tax rate', 'Amount'], ...itemRows], [3])] : []),
          ...(taxRows.length ? [table([['Tax rate', 'Amount', 'Tax', 'Label'], ...taxRows], [1, 2])] : []),
          `History\n${table([['Type', 'At', 'Signed', 'Reason'], ...historyRows])}`,
        ].join('\n\n'),
        json: {
          bookId: book.id, receipt, status, history, entryId, entry, stampDuty: duty, replacedBy, numberConflict, conflict,
          ...(returns ? { returns, refundedAmount } : {}),
        },
      };
    },
  },
  'receipt verify': {
    args: [0, 0],
    options: { ...BOOK_OPTION, against: string },
    async run({ store, io }, _args, values) {
      const book = selectBook(store, opt(values, 'book'));
      const file = opt(values, 'against');
      const expected = file === undefined ? undefined : await expectedEvents(io, file, book.id);
      const events = loadReceiptEvents(book.id);
      const report = await verifyReceiptLog(events, { ...receiptLogEvidence(book.id), checkSeal, expected });
      const journal = journalProblems(events, store.entries(book.id));
      return {
        text: [
          `Fingerprint: ${report.fingerprint}`,
          `Events: ${report.events}`,
          `Unsigned log events: ${report.unsigned}`,
          `Signers: ${report.signers.join(', ') || 'None'}`,
          `Log problems: ${report.problems.length}`,
          ...report.problems.map((problem) => `  ${logProblemText(problem)}`),
          `Journal problems: ${journal.length}`,
          ...journal.map((problem) => `  ${journalProblemText(problem)}`),
        ].join('\n'),
        json: { bookId: book.id, ...report, journalProblems: journal },
        exitCode: report.problems.length || journal.length ? 1 : 0,
      };
    },
  },
  'receipt repair': {
    args: [0, 0],
    options: BOOK_OPTION,
    run({ store }, _args, values) {
      const book = selectBook(store, opt(values, 'book'));
      const problems = journalProblems(loadReceiptEvents(book.id), store.entries(book.id));
      const restored = problems.filter((problem) => problem.restore !== undefined);
      const needsDecision = problems.filter((problem) => problem.restore === undefined);
      if (restored.length) restoreReceiptEntries(restored.map(({ restore }) => restore!), book.id);
      return {
        text: [
          `Entries restored: ${restored.length}`,
          ...restored.map((problem) => `  ${journalProblemText(problem)}`),
          `Needs a decision: ${needsDecision.length}`,
          ...needsDecision.map((problem) => `  ${journalProblemText(problem)}`),
        ].join('\n'),
        json: { bookId: book.id, restored, needsDecision },
      };
    },
  },
};
