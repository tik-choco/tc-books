// Runs in the browser that cli/browser.ts starts, on a copy of the CLI's
// library: the app's own MistVault (personal vault and the vaults of shared
// ledgers) and ledger sharing, exactly as the web app starts them. cli/sync.ts
// copies the library in before this page loads, and changes both ways while
// it runs.
import { startLedgerSync } from '../../src/lib/ledgerNetwork';
import { loadBooks } from '../../src/lib/store';
import { getLedgerVaults, vault } from '../../src/lib/vault';

declare global {
  interface Window {
    engine: typeof engine;
    cliStatus?: (status: string) => Promise<void>;
  }
}

type Status = ReturnType<typeof vault.getView>['status'];
const BUSY: Status[] = ['searching', 'restoring', 'saving'];

async function settle(view: () => { status: string }): Promise<void> {
  while ((BUSY as string[]).includes(view().status)) await new Promise((resolve) => setTimeout(resolve, 100));
}

const engine = {
  start(): void {
    getLedgerVaults().start();
    startLedgerSync();
    let last = '';
    vault.subscribe(({ status, error }) => {
      const text = error ? `${status}: ${error}` : status;
      if (text !== last) void window.cliStatus?.((last = text));
    });
  },

  /**
   * One round: fetch and merge what the vaults have, then save what they lack.
   * The personal vault (the index of books) restores first, so that books of
   * other devices get their ledger vaults, and saves last, so that it lists the
   * checkpoints the ledger vaults just saved.
   */
  async round(): Promise<{ status: string; error?: string; ledgers: { bookId: string; status: string; error?: string }[] }> {
    await settle(() => vault.getView());
    const view = vault.getView();
    if (view.status === 'off' || view.status === 'noProvider') return { status: view.status, ledgers: [] };
    await vault.restoreNow();
    if (vault.getView().status === 'error') return { status: 'error', error: vault.getView().error, ledgers: [] };
    const ledgers = [];
    const { manager } = getLedgerVaults();
    for (const book of loadBooks()) {
      const scope = manager.get(book.roomId);
      if (!scope) continue;
      await settle(() => scope.getView());
      if (scope.getView().status !== 'noProvider' && scope.getView().mode !== 'off') {
        await scope.restoreNow();
        if (scope.getView().status !== 'error') await scope.saveNow();
      }
      const { status, error } = scope.getView();
      ledgers.push({ bookId: book.id, status, ...(error ? { error } : {}) });
    }
    await settle(() => vault.getView());
    await vault.saveNow();
    const { status, error } = vault.getView();
    return { status, ...(error ? { error } : {}), ledgers };
  },

  dump(): Record<string, string> {
    const all: Record<string, string> = {};
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key !== null) all[key] = localStorage.getItem(key) ?? '';
    }
    return all;
  },

  /** Changes of other commands: the app takes them as edits in another tab. */
  apply(changes: [string, string | null][]): void {
    for (const [key, value] of changes) {
      const oldValue = localStorage.getItem(key);
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
      window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue: value, storageArea: localStorage, url: location.href }));
    }
  },
};

window.engine = engine;
