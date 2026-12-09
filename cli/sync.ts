// Syncs the library with MistVault through the app's own code in a browser
// (cli/engine). The browser starts with a copy of the library; afterwards
// every key that changed on one side is copied to the other. A key changed on
// both sides keeps the library's value: what the vault brought in stays in
// the vault and is merged again, record by record, in the next round.
import type { Page } from 'playwright-core';
import { withEngine } from './browser.ts';
import { note } from './command.ts';
import type { Io } from './command.ts';
import type { Library } from './store.ts';

type Round = Awaited<ReturnType<Window['engine']['round']>>;

function withTimeout<T>(work: Promise<T>, seconds: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), seconds * 1000); })])
    .finally(() => clearTimeout(timer));
}

/** Resolves on Ctrl+C or when the process is asked to stop. */
export function untilStopped(): Promise<void> {
  return new Promise((resolve) => {
    const stop = () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      resolve();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
}

/**
 * Kept only in the browser of one run. As in TC Presenter, each run is a new
 * node: a mistl node keeps answering the connection of the last run with the
 * same id, so that run's requests would time out.
 */
const EPHEMERAL = new Set(['tc-books:node-id']);

/** The library without what each run makes anew. */
export function seed(library: Library): Map<string, string> {
  const all = library.snapshot();
  for (const key of EPHEMERAL) all.delete(key);
  return all;
}

/** Keeps the library and the page's localStorage in step. */
function mirror(library: Library, page: Page) {
  let base = seed(library);
  return {
    /** Returns how many keys went each way. */
    async step(): Promise<{ toLibrary: number; toPage: number }> {
      const inPage = new Map(Object.entries(await page.evaluate(() => window.engine.dump())).filter(([key]) => !EPHEMERAL.has(key)));
      const toPage: [string, string | null][] = [];
      let toLibrary = 0;
      library.transact(() => {
        const inLibrary = seed(library);
        const next = new Map<string, string>();
        for (const key of new Set([...base.keys(), ...inPage.keys(), ...inLibrary.keys()])) {
          const [was, page, here] = [base.get(key), inPage.get(key), inLibrary.get(key)];
          if (here !== was) {
            // Another command changed it meanwhile.
            if (page !== here) toPage.push([key, here ?? null]);
          } else if (page !== was) {
            if (page === undefined) library.storage.removeItem(key);
            else library.storage.setItem(key, page);
            toLibrary++;
          }
          const value = here !== was ? here : page;
          if (value !== undefined) next.set(key, value);
        }
        base = next;
      });
      if (toPage.length) await page.evaluate((changes) => window.engine.apply(changes), toPage);
      return { toLibrary, toPage: toPage.length };
    },
  };
}

function check(result: Round): Round {
  if (result.status === 'off') throw new Error('MistVault is off; use "vault enable" or "vault import" first');
  if (result.status === 'noProvider') throw new Error('No mistl node that keeps this vault was found. Check that it is running and has the room shown by "vault status"');
  if (result.status === 'error') throw new Error(`MistVault could not sync: ${result.error ?? 'unknown error'}`);
  const failed = result.ledgers.filter((ledger) => ledger.status === 'error');
  if (failed.length) throw new Error(`The vaults of ${failed.length} ledgers could not sync: ${failed.map((ledger) => ledger.error ?? ledger.bookId).join('; ')}`);
  return result;
}

export async function syncLibrary(io: Io, library: Library, { watch, seconds }: { watch: boolean; seconds: number }): Promise<Round> {
  const stopped = watch ? untilStopped() : null;
  let last = '';
  const status = (text: string) => { if (text !== last) note(io, `MistVault: ${(last = text)}`); };
  return withEngine(io, seed(library), status, async (page) => {
    const keys = mirror(library, page);
    await page.evaluate(() => window.engine.start());
    // A request to the escrow can time out for a moment; the app tries again later, here a few seconds later.
    const round = async () => {
      for (let attempt = 1; ; attempt++) {
        const result = await page.evaluate(() => window.engine.round());
        await keys.step();
        const failed = result.status === 'error' || result.ledgers.some((ledger) => ledger.status === 'error');
        if (!failed || attempt === 3) return check(result);
        note(io, 'MistVault: trying again');
        await new Promise((resolve) => setTimeout(resolve, 3_000));
      }
    };
    let result = await withTimeout(round(), seconds, 'No mistl node that keeps this vault answered in time. Check that it is running and has the room shown by "vault status"');
    // Edits made by other commands during the round are saved in one more.
    for (let again = 0; again < 2 && (await keys.step()).toPage > 0; again++) result = await withTimeout(round(), seconds, 'The last edits were not synced');
    if (!stopped) return result;

    note(io, 'Synced. Keeps syncing until Ctrl+C');
    // The app's vaults save edits by themselves a few seconds after them; others' edits are fetched every minute.
    let running = Promise.resolve();
    const every = (ms: number, work: () => Promise<unknown>) => setInterval(() => {
      running = running.then(work).then(() => {}, (error: Error) => note(io, error.message));
    }, ms);
    const timers = [every(2_000, () => keys.step()), every(60_000, async () => { result = await round(); })];
    await stopped;
    timers.forEach(clearInterval);
    await running;
    await withTimeout(round(), 30, 'The last edits were not synced').catch((error: Error) => note(io, error.message));
    return result;
  });
}
