// @vitest-environment node
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { signFile } from '@tik-choco/mistsign';
import { createTestSignerFromLabel } from '@tik-choco/mistsign/testing';
import { describe, expect, it } from 'vitest';
import { eventPayload, finishEvent, newLogId, nextEventBase, nextReceiptNo, reversalEntry } from '../src/lib/receiptLog.ts';
import type { IssueEvent, ReceiptDocument, ReceiptEvent, Seal } from '../src/lib/receiptLog.ts';
import { SEALED_NAME } from '../src/lib/receiptSeal.ts';
import { appendReceiptEvent, loadReceiptEvents } from '../src/lib/store.ts';
import type { IssuedReceipt, JournalEntry, MultiBookBundle } from '../src/types.ts';
import { run } from './app.ts';
import { openStore } from './store.ts';
import type { Store } from './store.ts';
import { cli, json, makeIo, tempDir } from './testHelpers.ts';

const BOOK = 'default';
const AT = '2026-03-15T01:00:00.000Z';
const LOG_KEY = `tc-books:receipt-events-v1:${BOOK}`;
const DEVICE_KEY = `tc-books:receipt-device-v1:${BOOK}`;

function withStore<T>(dir: string, work: (store: Store) => T): T {
  const store = openStore(dir);
  try {
    return store.transact(() => work(store));
  } finally {
    store.close();
  }
}

function issueBody(events: ReceiptEvent[], id: string, fields: Partial<ReceiptDocument> = {}) {
  const log = events.find((event) => event.type === 'issue')?.log ?? newLogId(events);
  const receipt: ReceiptDocument = {
    id, no: nextReceiptNo(events, log), transactionDate: '2026-03-02', issueDate: '2026-03-15',
    payerName: 'Example Payer', issuerName: 'Example Issuer', amount: 60_000, note: 'Fictional purchase',
    method: 'cash', delivery: 'paper', business: true, ...fields,
  };
  const entry: JournalEntry = {
    id: `entry-${id}`, date: receipt.transactionDate, description: 'Fictional sale', source: 'receipt', createdAt: AT, updatedAt: AT,
    lines: [{ accountId: 'cash', debit: receipt.amount, credit: 0 }, { accountId: 'salary', debit: 0, credit: receipt.amount }],
  };
  return { ...nextEventBase(events, log, AT), type: 'issue' as const, receipt, entry };
}

function issue(dir: string, id: string, fields: Partial<ReceiptDocument> = {}, { book = BOOK, saveEntry = true } = {}) {
  return withStore(dir, () => {
    const event = finishEvent(issueBody(loadReceiptEvents(book), id, fields));
    expect(appendReceiptEvent(book, event, saveEntry ? [event.entry] : [])).toBe(true);
    return event;
  });
}

function voidReceipt(dir: string, issued: IssueEvent): void {
  withStore(dir, () => {
    const at = '2026-03-16T01:00:00.000Z';
    const reversal = reversalEntry(issued.entry!, issued.receipt.no, '2026-03-16', at);
    const event = finishEvent({
      ...nextEventBase(loadReceiptEvents(BOOK), issued.log, at), type: 'void',
      receiptId: issued.receipt.id, reason: 'Fictional refund', reversal,
    });
    expect(appendReceiptEvent(BOOK, event, [reversal])).toBe(true);
  });
}

function legacyReceipt(dir: string, entry?: JournalEntry): IssuedReceipt {
  const receipt: IssuedReceipt = {
    id: 'legacy-example', issueNo: 12, amount: 600, issueDate: '2026-03-15',
    payerName: 'Example Legacy Payer', issuerName: 'Example Issuer', note: 'Fictional legacy sale', createdAt: AT,
    ...(entry ? { journalEntryId: entry.id } : {}),
  };
  withStore(dir, (store) => {
    if (entry) store.putEntry(BOOK, entry);
    store.library.storage.setItem(`tc-books:issued-receipts-v1:${BOOK}`, JSON.stringify({ v: 1, receipts: [receipt] }));
  });
  return receipt;
}

describe('receipts', () => {
  it('lists and filters by book, transaction date, amount, payer and status', async () => {
    const dir = tempDir();
    const first = issue(dir, 'fake-one', { transactionDate: '2026-03-01', payerName: 'ＥＸＡＭＰＬＥ One', amount: 2000 });
    issue(dir, 'fake-two', { transactionDate: '2026-03-02', payerName: 'Example Two' });
    voidReceipt(dir, first);
    const { book } = await json(dir, ['book', 'add', 'Example Other Book']);
    issue(dir, 'other-book', {}, { book: book.id });

    const args = ['receipts', '--book', BOOK];
    expect((await json(dir, args)).receipts.map(({ id, status }: { id: string; status: string }) => [id, status]))
      .toEqual([['fake-two', 'active'], ['fake-one', 'void']]);
    const filtered = [...args, '--from', '2026-03-01', '--to', '2026-03-01', '--min', '0', '--max', '2,000', '--payer', ' example ', '--status', 'void'];
    expect((await json(dir, filtered)).receipts).toMatchObject([{ id: 'fake-one', no: first.receipt.no, amount: 2000 }]);
    expect((await cli(dir, filtered)).out).toContain('¥2,000');
    expect((await json(dir, [...args, '--min', '2001', '--payer', 'one'])).receipts).toEqual([]);
    expect((await json(dir, ['receipts', '--book', 'Example Other Book'])).receipts).toMatchObject([{ id: 'other-book' }]);
  });

  it('validates filter arguments and describes the commands in help', async () => {
    const dir = tempDir();
    for (const flag of ['--from=2026-02-30', '--to=2026-3-15', '--min=-1', '--max=1.5', '--min=', '--max=9007199254740992', '--status=paid']) {
      expect((await cli(dir, ['receipts', flag])).code).toBe(1);
    }
    expect((await cli(dir, ['receipt', 'get', '--help'])).out).toContain('unique id prefix');
    expect((await cli(dir, ['--help'])).out).toContain('Use the app to issue or void receipts and render originals');
  });

  it('shows receipt details and history by number, id and unique id prefix', async () => {
    const dir = tempDir();
    const issued = issue(dir, 'example-voided');
    voidReceipt(dir, issued);
    for (const ref of [issued.receipt.no, 'example-voided', 'exam']) {
      const detail = await json(dir, ['receipt', 'get', ref]);
      expect(detail).toMatchObject({
        receipt: issued.receipt, status: 'void', entry: issued.entry, stampDuty: 200,
        history: [
          { type: 'issue', at: AT, signed: false, reason: null },
          { type: 'void', at: '2026-03-16T01:00:00.000Z', signed: false, reason: 'Fictional refund' },
        ],
      });
    }
    const { out } = await cli(dir, ['receipt', 'get', issued.receipt.no]);
    expect(out).toContain('Fictional refund');
    expect(out).toContain(issued.entry.id);
    expect(out).toContain('¥200');
    issue(dir, 'example-active');
    expect((await cli(dir, ['receipt', 'get', 'exam'])).err).toContain('More than one receipt');
  });

  it('verifies event signatures and prints the log fingerprint and signer', async () => {
    const dir = tempDir();
    const body = issueBody([], 'example-signed');
    const signer = await createTestSignerFromLabel('tc-books fictional CLI signer');
    const signature = JSON.parse(new TextDecoder().decode(await signFile(eventPayload(body), signer, {
      name: SEALED_NAME, signedAt: new Date(AT),
    })));
    const seal: Seal = { did: signature.fromId, at: signature.signedAt, sig: signature.signature };
    const signed = finishEvent({ ...body, seal });
    withStore(dir, () => expect(appendReceiptEvent(BOOK, signed, [body.entry])).toBe(true));
    const report = await json(dir, ['receipt', 'verify']);
    expect(report).toMatchObject({ events: 1, unsigned: 0, signers: [seal.did], problems: [], journalProblems: [] });
    expect(report.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect((await cli(dir, ['receipt', 'verify'])).out).toContain(`Fingerprint: ${report.fingerprint}`);
    expect((await json(dir, ['receipt', 'get', body.receipt.no])).history[0].signed).toBe(true);

    const next = issueBody([signed], 'example-bad-signature');
    const invalid = finishEvent({ ...next, seal: { ...seal, sig: 'fake-signature' } });
    withStore(dir, () => expect(appendReceiptEvent(BOOK, invalid, [next.entry])).toBe(true));
    const failed = await cli(dir, ['--json', 'receipt', 'verify']);
    expect(failed).toMatchObject({ code: 1, err: '' });
    expect(JSON.parse(failed.out).problems).toContainEqual(expect.objectContaining({ kind: 'badSignature', id: invalid.id }));
  });

  it('reports an edited event with a failing exit code and a report on stdout', async () => {
    const dir = tempDir();
    const event = issue(dir, 'example-edited');
    withStore(dir, (store) => {
      store.library.storage.setItem(LOG_KEY, JSON.stringify({ v: 1, events: [{ ...event, receipt: { ...event.receipt, note: 'Edited' } }] }));
    });
    const result = await cli(dir, ['--json', 'receipt', 'verify']);
    expect(result).toMatchObject({ code: 1, err: '' });
    expect(JSON.parse(result.out).problems).toContainEqual({ kind: 'damaged' });
    expect((await cli(dir, ['receipt', 'verify'])).out).toContain('Damaged event record');
  });

  it('detects a removed tail from a remembered head or an earlier backup', async () => {
    const dir = tempDir();
    const first = issue(dir, 'example-first');
    const tail = issue(dir, 'example-last');
    expect((await cli(dir, ['export', 'earlier.json'])).code).toBe(0);
    withStore(dir, (store) => {
      store.library.storage.setItem(LOG_KEY, JSON.stringify({ v: 1, events: [first] }));
    });
    const verify = async (...args: string[]) => {
      const result = await cli(dir, ['--json', 'receipt', 'verify', ...args]);
      expect(result).toMatchObject({ code: 1, err: '' });
      expect(JSON.parse(result.out).problems).toContainEqual(expect.objectContaining({ kind: 'missing', id: tail.id }));
    };
    await verify();

    withStore(dir, (store) => store.library.storage.removeItem(DEVICE_KEY));
    expect((await cli(dir, ['receipt', 'verify'])).code).toBe(0);
    await verify('--against', 'earlier.json');

    const backup: MultiBookBundle = JSON.parse(readFileSync(join(dir, 'earlier.json'), 'utf8'));
    backup.books[0].book.id = 'example-foreign-book';
    writeFileSync(join(dir, 'different-id.json'), JSON.stringify(backup));
    await verify('--against', 'different-id.json');
  });

  it('repairs entries from snapshots and leaves decisions for a person', async () => {
    const dir = tempDir();
    const missing = issue(dir, 'example-missing', {}, { saveEntry: false });
    const active = issue(dir, 'example-reversed');
    const reversal = reversalEntry(active.entry, active.receipt.no, '2026-03-15', AT);
    withStore(dir, (store) => store.putEntry(BOOK, reversal));

    const verified = await cli(dir, ['--json', 'receipt', 'verify']);
    expect(verified).toMatchObject({ code: 1, err: '' });
    expect(JSON.parse(verified.out)).toMatchObject({
      problems: [],
      journalProblems: expect.arrayContaining([
        expect.objectContaining({ kind: 'missingEntry', entryId: missing.entry.id }),
        expect.objectContaining({ kind: 'reversedActive', entryId: active.entry.id }),
      ]),
    });
    const repaired = await cli(dir, ['receipt', 'repair']);
    expect(repaired.code).toBe(0);
    expect(repaired.out).toContain('Entries restored: 1');
    expect(repaired.out).toContain('Needs a decision: 1');
    expect(repaired.out).toContain(active.entry.id);
    const { entry } = await json(dir, ['get', missing.entry.id]);
    expect(entry).toEqual({ ...missing.entry, updatedAt: entry.updatedAt });
    expect((await json(dir, ['get', reversal.id])).entry).toEqual(reversal);
    expect(await json(dir, ['receipt', 'repair'])).toMatchObject({
      restored: [], needsDecision: [{ kind: 'reversedActive', entryId: active.entry.id }],
    });
  });

  it('round-trips receipts across books, including receipts migrated from the old format', async () => {
    const dir = tempDir();
    legacyReceipt(dir);
    const { book } = await json(dir, ['book', 'add', 'Example Receipt Book']);
    const issued = issue(dir, 'example-backed-up', {}, { book: book.id });
    await json(dir, ['book', 'add', 'Example Empty Book']);
    expect((await cli(dir, ['export', 'backup.json'])).code).toBe(0);
    const backup = readFileSync(join(dir, 'backup.json'), 'utf8');
    const exported: MultiBookBundle = JSON.parse(backup);
    expect(exported.books.find((item) => item.book.id === BOOK)?.receiptEvents).toMatchObject([{ type: 'import' }]);
    expect(exported.books.find((item) => item.book.id === book.id)?.receiptEvents).toEqual([issued]);
    expect(exported.books.find((item) => item.book.name === 'Example Empty Book')).not.toHaveProperty('receiptEvents');
    const single = await cli(dir, ['export', '-', '--book', book.id]);
    expect(JSON.parse(single.out).books).toEqual([exported.books.find((item) => item.book.id === book.id)]);

    const other = tempDir();
    const imported = await cli(other, ['import', '-'], backup);
    expect(imported).toMatchObject({ code: 0, err: '' });
    expect(imported.out).toContain('Receipt events added: 2');
    expect(await json(other, ['import', '-'], backup)).toMatchObject({ receiptEventsAdded: 0 });
    expect(await json(other, ['receipt', 'get', '0012', '--book', BOOK])).toMatchObject({
      receipt: { id: 'legacy-example', amount: 600 }, stampDuty: null,
      history: [{ type: 'import', signed: false }],
    });
    expect(await json(other, ['receipt', 'get', issued.receipt.no, '--book', 'Example Receipt Book'])).toMatchObject({
      receipt: issued.receipt, entry: issued.entry,
    });
  });
});

describe('receipt locks', () => {
  it('refuses date and total changes and deletion of a linked entry while allowing memo edits', async () => {
    const dir = tempDir();
    const { entry, receipt } = issue(dir, 'example-locked');
    for (const args of [
      ['edit', entry.id, '--date', '2026-03-03'],
      ['edit', entry.id, '--debit', 'cash=5', '--credit', 'salary=5'],
      ['delete', entry.id],
    ]) {
      const result = await cli(dir, args);
      expect(result.code).toBe(1);
      expect(result.err).toContain(`This entry belongs to receipt No. ${receipt.no}`);
    }
    expect((await json(dir, ['get', entry.id])).entry).toEqual(entry);
    expect((await json(dir, ['edit', entry.id, '--memo', 'Example memo'])).entry.memo).toBe('Example memo');
  });

  it('refuses to delete a book with issued receipts even with --force', async () => {
    const dir = tempDir();
    const { book } = await json(dir, ['book', 'add', 'Example Receipt Book']);
    issue(dir, 'example-kept', {}, { book: book.id });
    const result = await cli(dir, ['book', 'delete', book.id, '--force']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('A book with issued receipts cannot be deleted');
    expect((await json(dir, ['books'])).books).toContainEqual(expect.objectContaining({ id: book.id }));
  });

  it.each(['log', 'legacy'])('returns MCP isError for forbidden updates and deletes of a %s receipt entry', async (format) => {
    const dir = tempDir();
    await json(dir, ['mcp', 'access', BOOK, 'destructive']);
    const entry = format === 'log' ? issue(dir, 'example-mcp').entry : issueBody([], 'example-mcp', { amount: 600 }).entry;
    if (format === 'legacy') legacyReceipt(dir, entry);

    const input = new PassThrough();
    const out: string[] = [];
    const err: string[] = [];
    const done = run(['--dir', dir, 'mcp'], { ...makeIo(dir, '', out, err), stdinStream: input });
    const calls = [
      { name: 'update_journal_entry', arguments: { bookId: BOOK, entryId: entry.id, date: '2026-03-08' } },
      { name: 'delete_journal_entry', arguments: { bookId: BOOK, entryId: entry.id } },
    ];
    for (const [index, params] of calls.entries()) {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: index + 1, method: 'tools/call', params })}\n`);
    }
    input.end();
    expect(await done).toBe(0);
    expect(err).toEqual([]);
    const [update, deletion] = out.map((line) => JSON.parse(line).result);
    expect(update).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('could not be saved') }] });
    expect(deletion).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('could not be deleted') }] });
    expect((await json(dir, ['get', entry.id])).entry).toEqual(entry);
    expect((await json(dir, ['mcp', 'history'])).changes).toEqual([]);
  });
});
