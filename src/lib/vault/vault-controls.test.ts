import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account, IssuedReceipt, JournalEntry, ReceiptDraft } from '../../types';
const blobs = vi.hoisted(() => ({ values: new Map<string, Uint8Array>(), next: 0 }));
vi.mock('../receiptSigning', () => ({ receiptSigner: async () => null }));
vi.mock('../mistClient', () => ({
  storageAdd: async (bytes: Uint8Array) => { const id = 'control-' + ++blobs.next; blobs.values.set(id, bytes.slice()); return id; },
  storageGet: async (id: string) => { const bytes = blobs.values.get(id); if (!bytes) throw new Error('missing'); return bytes.slice(); },
}));
import { putLegacyReceipt } from '../../testing/legacyReceipts';
import { receiptInput, renderDummyReceipt } from '../../testing/receiptFixtures';
import { issueReceipt, voidReceipt } from '../receipts';
import * as store from '../store';
import { createVaultAdapter } from './adapter';
const date = '2026-01-01T00:00:00.000Z';
const entry = (description = 'Original'): JournalEntry => ({ id: 'entry', date: '2026-01-01', description, lines: [{ accountId: 'cash', debit: 1, credit: 0 }, { accountId: 'food', debit: 0, credit: 1 }], source: 'manual', createdAt: date, updatedAt: date });
const account: Account = { id: 'account', code: '100', name: 'Food', type: 'expense', isCustom: true };
const receipt: IssuedReceipt = { id: 'receipt', issueNo: 1, amount: 1, payerName: 'Customer', issueDate: '2026-01-01', note: 'Goods', issuerName: 'Shop', createdAt: date };
const draft: ReceiptDraft = { id: 'draft', stage: 'preview', imageName: 'receipt.png', imageDataUrl: 'data:image/png;base64,YQ==', form: null, createdAt: date, updatedAt: date };
var other = '';
beforeEach(async () => {
  localStorage.clear(); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-14T00:00:00Z'));
  other = store.createBook('Other', 'circle').id;
  store.upsertEntry(entry()); store.upsertCustomAccount(account); putLegacyReceipt(receipt); store.saveReceiptIssuerName('Shop'); await store.upsertReceiptDraft(draft);
  vi.advanceTimersByTime(1000);
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
const paths: [string, () => unknown][] = [
  ['EntryEditor/HomeView/ReceiptImport/ReceiptsView: create journal entry', () => store.upsertEntry({ ...entry(), id: 'new' })],
  ['EntryEditor: edit journal entry', () => store.upsertEntry(entry('Edited'))],
  ['JournalView: delete journal entry', () => store.deleteEntry('entry')],
  ['LedgerView: add custom account', () => store.upsertCustomAccount({ ...account, id: 'new' })],
  ['LedgerView: archive custom account', () => store.upsertCustomAccount({ ...account, archived: true })],
  ['store API: edit custom account', () => store.upsertCustomAccount({ ...account, name: 'New' })],
  ['store API: delete custom account', () => store.deleteCustomAccount('account')],
  ['ReceiptsView: issue receipt', () => issueReceipt('default', { input: receiptInput() }, renderDummyReceipt)],
  ['ReceiptsView: correct receipt', () => issueReceipt('default', { input: receiptInput(), replaces: { id: receipt.id, type: 'correct', reason: 'Dummy correction' } }, renderDummyReceipt)],
  ['ReceiptsView: void receipt', () => voidReceipt('default', { receiptId: receipt.id, reason: 'Dummy cancellation' })],
  ['ReceiptsView: save issuer', () => store.saveReceiptIssuerName('New issuer')],
  ['ReceiptImport: create preview draft', () => store.upsertReceiptDraft({ ...draft, id: 'new' })],
  ['ReceiptImport: save scanned draft and form edits', () => store.upsertReceiptDraft({ ...draft, stage: 'result', form: { date: '2026-01-01', vendor: 'New', amount: '1', categoryId: 'food', methodId: 'cash', memo: 'Edited' } })],
  ['ReceiptImport: delete draft or remove promoted draft', () => store.deleteReceiptDraft('draft')],
  ['BookSwitcher/SettingsView: create book', () => store.createBook('New', 'household')],
  ['BookSwitcher/SettingsView: switch book', () => store.setActiveBook(other)],
  ['SettingsView: rename book', () => store.renameBook('default', 'Renamed')],
  ['SettingsView: change book kind', () => store.updateBookKind('default', 'business')],
  ['SettingsView: delete book', () => store.deleteBook(other)],
];
describe('local user edit notifications', () => {
  it.each(paths)('%s', async (_name, edit) => {
    const adapter = createVaultAdapter(); const callback = vi.fn(); const unsubscribe = adapter.subscribe(callback);
    const before = await adapter.snapshot(); await edit();
    expect(callback).toHaveBeenCalled(); expect(await adapter.snapshot()).not.toEqual(before); unsubscribe();
  });
});
it('notifies the UI once and never triggers the save subscription on apply', async () => {
  const adapter = createVaultAdapter(); const incoming = await adapter.snapshot();
  const save = vi.fn(), ui = vi.fn(); const stopSave = adapter.subscribe(save), stopUi = store.subscribeBooks(ui);
  await adapter.apply(incoming); expect(save).not.toHaveBeenCalled(); expect(ui).toHaveBeenCalledTimes(1); stopSave(); stopUi();
});
it('merge is commutative and idempotent for tied live records and tombstones', async () => {
  const adapter = createVaultAdapter(); const left = await adapter.snapshot(); const right = structuredClone(left);
  const record = right.records.find(r => r.kind === 'entry')!;
  (record.value as JournalEntry).description = 'tie';
  expect(adapter.merge(left, right)).toEqual(adapter.merge(right, left));
  expect(adapter.merge(left, left)).toEqual(left);
  right.records = right.records.filter(r => r !== record); right.tombstones.push({ kind: record.kind, bookId: record.bookId, id: record.id, deletedAt: record.updatedAt });
  expect(adapter.merge(left, right)).toEqual(adapter.merge(right, left));
  expect(adapter.merge(left, right).records.some(r => r.kind === 'entry')).toBe(false);
});
it('rejects malformed shape, unknown secret fields, duplicate IDs, and huge fields', async () => {
  const adapter = createVaultAdapter(); const state = await adapter.snapshot();
  const bad = structuredClone(state); (bad.records.find(r => r.kind === 'entry')!.value as JournalEntry).description = 'a'.repeat(65537);
  for (const input of [null, {}, { ...state, apiKey: 'secret' }, { ...state, records: [...state.records, state.records[0]] }, { ...state, records: Array(100001).fill(null) }, bad]) expect(() => adapter.parse(input)).toThrow();
});
it('keeps settings and credentials out of snapshot', async () => {
  for (const key of ['tc-vault:settings-v1', 'tc-shared-llm-config-v1', 'tc-books:settings-v1', 'tc-books:node-id', 'tc-books:theme']) localStorage.setItem(key, 'control-secret');
  expect(JSON.stringify(await createVaultAdapter().snapshot())).not.toContain('control-secret');
});
it('loads old unsuffixed data through migration', async () => {
  localStorage.clear(); localStorage.setItem('tc-books:journal-v1', JSON.stringify({ v: 1, entries: [entry()] }));
  localStorage.setItem('tc-books:accounts-v1', JSON.stringify({ v: 1, accounts: [account] }));
  expect(store.loadEntries()[0].description).toBe('Original'); expect(store.loadCustomAccounts()[0].name).toBe('Food');
  expect((await createVaultAdapter().snapshot()).records.some(r => r.kind === 'entry')).toBe(true);
});
