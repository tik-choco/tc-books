// Runs the parts of the app that need a browser (MistLib's WebRTC, MistVault)
// in an installed Chrome, Edge or Chromium, without a window or the user's
// profile, as TC Presenter does.
import { existsSync, readFileSync } from 'node:fs';
import { platform } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import type { Browser, Page } from 'playwright-core';
import type { Io } from './command.ts';

export const BROWSER_HELP = `"vault sync" uses an installed Chrome, Edge or Chromium. Set $TC_BOOKS_BROWSER to the path of another one,
or install one with "npx playwright-core install chromium". The browser keeps its sandbox; TC_BOOKS_NO_SANDBOX=1
turns it off where Linux does not allow it, as a last resort. $TC_BOOKS_RELAYS (comma-separated ws:// or wss://
URLs) replaces the public relays that peers meet at.`;

/** A secure context that only exists inside the browser; requests to it never leave this process. */
const ORIGIN = 'https://tc-books.localhost';
const ENGINE = path.join(import.meta.dirname, 'engine');
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm' };

function relays(io: Io): string[] {
  const urls = (io.env.TC_BOOKS_RELAYS ?? '').split(',').map((url) => url.trim()).filter(Boolean);
  for (const url of urls) if (!/^wss?:\/\//.test(url)) throw new Error('$TC_BOOKS_RELAYS must list ws:// or wss:// URLs');
  return urls;
}

/** Ubuntu 23.10 and later let only programs with an AppArmor profile make the user namespaces of the sandbox. */
function appArmorRestrictsSandbox(): boolean {
  try {
    return platform() === 'linux' && readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1';
  } catch {
    return false;
  }
}

function sandboxAdvice(): string {
  return [
    'The browser cannot start with its sandbox here.',
    ...(appArmorRestrictsSandbox() ? [
      'AppArmor on this system only lets browsers with a profile of their own make it, and Playwright\'s Chromium has none.',
      'Install Google Chrome (its package adds the profile; tc-books uses it by itself), or add a profile for the browser',
      '(see "Browser sandbox" in docs/cli.md).',
    ] : ['Use a browser that can (such as Google Chrome) in $TC_BOOKS_BROWSER.']),
    'As a last resort, TC_BOOKS_NO_SANDBOX=1 starts it without the sandbox.',
  ].join('\n');
}

async function launch(io: Io): Promise<Browser> {
  const executablePath = io.env.TC_BOOKS_BROWSER;
  const choices = executablePath ? [{ executablePath }]
    : [{ channel: 'chrome' }, { channel: 'msedge' }, { executablePath: chromium.executablePath() }, { executablePath: '/usr/bin/chromium' }];
  const chromiumSandbox = io.env.TC_BOOKS_NO_SANDBOX !== '1';
  let reason: unknown;
  let sandbox = false;
  for (const choice of choices) {
    try {
      return await chromium.launch({ ...choice, chromiumSandbox, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
    } catch (error) {
      reason ??= error;
      if (chromiumSandbox && /sandbox/i.test((error as Error).message)) sandbox = true;
    }
  }
  if (sandbox) throw new Error(sandboxAdvice());
  if (executablePath) throw new Error(`The browser in $TC_BOOKS_BROWSER does not start: ${(reason as Error).message.split('\n')[0]}`);
  throw new Error('This command needs Chrome, Edge or Chromium. Install one, or run "npx playwright-core install chromium"');
}

/**
 * A page with `window.engine` (cli/engine) whose localStorage starts as `storage`.
 * `status` gets the changes of the personal vault's status.
 */
export async function withEngine<T>(io: Io, storage: Map<string, string>, status: (text: string) => void, run: (page: Page) => Promise<T>): Promise<T> {
  if (!existsSync(path.join(ENGINE, 'index.html'))) throw new Error('The engine is not built. Run "npm run build" in tc-books');
  const urls = relays(io);
  const browser = await launch(io);
  try {
    const context = await browser.newContext();
    await context.route(`${ORIGIN}/**`, (route) => {
      const { pathname } = new URL(route.request().url());
      const file = path.join(ENGINE, pathname === '/' ? 'index.html' : path.normalize(pathname));
      return route.fulfill(file.startsWith(ENGINE) && existsSync(file)
        ? { body: readFileSync(file), contentType: TYPES[path.extname(file)] ?? 'application/octet-stream' }
        : { status: 404 });
    });
    if (urls.length) {
      await context.route((url) => url.pathname.endsWith('/relays.json'), (route) => route.fulfill({ json: urls, headers: { 'Access-Control-Allow-Origin': '*' } }));
    }
    // For relays and mistl nodes on this machine or network. The page only runs the engine's code.
    await context.grantPermissions(['local-network-access'], { origin: ORIGIN }).catch(() => {});
    await context.addInitScript((entries) => {
      if (sessionStorage.getItem('tc-books-cli')) return;
      sessionStorage.setItem('tc-books-cli', '1');
      localStorage.clear();
      for (const [key, value] of entries) localStorage.setItem(key, value);
    }, [...storage]);
    const page = await context.newPage();
    if (io.env.TC_BOOKS_DEBUG === '1') page.on('console', (message) => io.stderr(`[engine] ${message.text()}\n`));
    page.on('pageerror', (error) => io.stderr(`tc-books: engine error: ${error.message}\n`));
    await page.exposeFunction('cliStatus', status);
    await page.goto(`${ORIGIN}/`);
    await page.waitForFunction(() => !!window.engine);
    try {
      return await run(page);
    } finally {
      // Closing the page first ends its connections, so that the mistl node does not wait for this node to come back.
      await page.close({ runBeforeUnload: true }).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  } finally {
    await browser.close();
  }
}
