/// <reference types="node" />
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account, JournalEntry } from '../../types';
const blobs = vi.hoisted(() => ({ values: new Map<string, Uint8Array>(), next: 0 }));
vi.mock('../mistClient', () => ({
  storageAdd: async (bytes: Uint8Array) => { const id = 'review-' + ++blobs.next; blobs.values.set(id, bytes.slice()); return id; },
  storageGet: async (id: string) => { const bytes = blobs.values.get(id); if (!bytes) throw new Error('missing'); return bytes.slice(); },
}));
import * as store from '../store';
import { createVaultAdapter } from './adapter';
import { METADATA_KEY } from './metadata';
const date = '2026-01-01T00:00:00.000Z';
const entry = (description = 'original'): JournalEntry => ({ id: 'entry', date: '2026-01-01', description, lines: [{ accountId: 'cash', debit: 1, credit: 0 }, { accountId: 'food', debit: 0, credit: 1 }], source: 'manual', createdAt: date, updatedAt: date });
const account = (name = 'current local'): Account => ({ id: 'account', code: '100', name, type: 'expense', isCustom: true });
const save = () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!).sort().map(k => [k, localStorage.getItem(k)!] as [string, string]);
const restore = (data: [string, string][]) => { localStorage.clear(); for (const [k,v] of data) localStorage.setItem(k,v); };
const measure = (data: [string, string][]) => data.reduce((n, [k,v]) => n + k.length + v.length, 0);
beforeEach(() => { localStorage.clear(); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-14T00:00:00Z')); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('legacy revisions', () => {
  it.each(['account', 'issuer', 'book'] as const)('does not overwrite newer unversioned local %s with stale remote data', async kind => {
    store.loadBooks();
    // These values were last edited by the pre-adapter app on November 13.
    if (kind === 'account') localStorage.setItem('tc-books:accounts-v1:default', JSON.stringify({ v: 1, accounts: [account()] }));
    if (kind === 'issuer') localStorage.setItem('tc-books:receipt-issuer-v1:default', JSON.stringify({ v: 1, name: 'current local' }));
    if (kind === 'book') {
      const registry = JSON.parse(localStorage.getItem('tc-books:books-v1')!);
      registry.books[0].name = 'current local'; registry.books[0].createdAt = '2025-01-01T00:00:00Z';
      localStorage.setItem('tc-books:books-v1', JSON.stringify(registry));
    }
    localStorage.removeItem(METADATA_KEY);
    const adapter = createVaultAdapter();
    const incoming = structuredClone(await adapter.snapshot());
    const record = incoming.records.find(r => r.kind === kind)!;
    record.updatedAt = Date.parse('2026-10-01T00:00:00Z');
    if (kind === 'issuer') record.value = 'stale remote';
    else (record.value as { name: string }).name = 'stale remote';
    await adapter.apply(incoming);
    const actual = kind === 'account' ? store.loadCustomAccounts()[0].name : kind === 'issuer' ? store.loadReceiptIssuerName() : store.loadBooks()[0].name;
    expect(actual).toBe('current local');
  });
});

it('does not clobber another tab edit between the token check and commit writes', async () => {
  store.upsertEntry(entry());
  const adapter = createVaultAdapter();
  const incoming = await adapter.snapshot();
  const storage = localStorage;
  let injected = false;
  vi.stubGlobal('localStorage', new Proxy(storage, {
    get(target, property) {
      if (property === 'setItem') return (key: string, value: string) => {
        if (!injected && key === 'tc-books:books-v1') {
          injected = true;
          // Deterministic scheduling of the other tab's complete edit just
          // after apply's last getItem(METADATA_KEY), before its first write.
          vi.advanceTimersByTime(1000);
          store.upsertEntry(entry('other tab edit'));
        }
        target.setItem(key, value);
      };
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }));
  await adapter.apply(incoming);
  expect(injected).toBe(true);
  expect(store.loadEntries()[0].description).toBe('other tab edit');
});

it('restores all prior values after a quota failure even when rollback needs space', async () => {
  store.renameBook('default', 'x'.repeat(6000));
  store.upsertEntry(entry());
  const before = save();
  vi.advanceTimersByTime(1000);
  store.renameBook('default', 'New');
  store.upsertEntry(entry('y'.repeat(7000)));
  const adapter = createVaultAdapter();
  const incoming = await adapter.snapshot();
  const capacity = measure(save());
  restore(before);
  expect(measure(before)).toBeLessThan(capacity);
  const storage = localStorage;
  vi.stubGlobal('localStorage', new Proxy(storage, {
    get(target, property) {
      if (property === 'setItem') return (key: string, value: string) => {
        const data = Array.from({ length: target.length }, (_, i) => target.key(i)!).filter(k => k !== key).map(k => [k, target.getItem(k)!] as [string,string]);
        data.push([key, value]);
        if (measure(data) > capacity) throw new DOMException('quota', 'QuotaExceededError');
        target.setItem(key, value);
      };
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }));
  await expect(adapter.apply(incoming)).rejects.toThrow('quota');
  // Check a compact observable before the complete exact-state comparison.
  expect(store.loadBooks()[0].name).toBe('x'.repeat(6000));
  expect(save()).toEqual(before);
});

it('keeps a newer child edit reachable after its book was deleted elsewhere', async () => {
  const adapter = createVaultAdapter();
  const book = store.createBook('Business', 'business');
  store.setActiveBook(book.id);
  store.upsertEntry(entry());
  const baseline = save();
  vi.advanceTimersByTime(1000);
  store.deleteBook(book.id);
  const deleted = await adapter.snapshot();
  restore(baseline);
  vi.advanceTimersByTime(1000);
  store.upsertEntry(entry('newer child'));
  const merged = adapter.merge(deleted, await adapter.snapshot());
  await adapter.apply(merged);
  const visibleEntries = store.loadBooks().flatMap(b => { store.setActiveBook(b.id); return store.loadEntries(); });
  expect(visibleEntries.some(e => e.description === 'newer child')).toBe(true);
});

it('keeps binary receipt images out of a checkpoint exceeding the main slot limit', async () => {
  store.loadBooks();
  const image = new Uint8Array(4 * 1024 * 1024);
  // Deterministic high-entropy stand-in for an already compressed receipt photo.
  let seed = 0x12345678;
  for (let i = 0; i < image.length; i++) { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; image[i] = seed & 255; }
  blobs.values.set('large-image', image);
  const drafts = Array.from({ length: 9 }, (_, i) => ({ id: 'draft-' + i, stage: 'preview', imageName: 'receipt.png', imageCid: 'large-image', imageMime: 'image/png', form: null, createdAt: date, updatedAt: date }));
  localStorage.setItem('tc-books:receipt-drafts-v1:default', JSON.stringify({ v: 1, drafts }));
  const adapter = createVaultAdapter();
  const state = await adapter.snapshot();
  const bytes = new TextEncoder().encode(JSON.stringify(state));
  // Account for the actual client's default gzip and 28-byte encryption overhead.
  const encryptedSize = gzipSync(bytes).byteLength + 28;
  expect(encryptedSize, 'even gzip cannot fit these receipt images in the 32 MiB main slot').toBeLessThanOrEqual(32 * 1024 * 1024);
});
