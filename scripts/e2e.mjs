// End to end between the real applications: the built web app, the CLI and
// the CLI's MCP server, with MISTL as the vault. Everything runs on this
// machine, with data of its own in a temporary directory, and peers meet at a
// relay in this process.
//
//   npm run build && MISTL_BIN=<path of mistl> npm run test:e2e
//
// MISTL_BIN must be a mistl that knows network.signaling_relays and network.ice_servers: 0.4.0-beta.2 or later.
// TC_BOOKS_BROWSER is the browser to use (default: Playwright's Chromium).
// E2E_DEBUG=1 prints the console of the app's pages; E2E_KEEP=1 keeps the temporary directory (with mistl's log).
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { chromium } from 'playwright-core'
import { startRelay } from './lib/relay.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-books-e2e-'))
// mistl may run as another user (a wrapper around sudo -u): it needs to write its state here.
fs.chmodSync(temp, 0o777)
const at = (file) => path.join(temp, file)
const cleanup = []
after(async () => {
  for (const undo of cleanup.reverse()) await undo()
  if (process.env.E2E_KEEP) console.error(`e2e: kept ${temp}`)
  else fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 })
})

const browserPath = process.env.TC_BOOKS_BROWSER || chromium.executablePath()
const skip = !process.env.MISTL_BIN ? 'set MISTL_BIN' : !fs.existsSync(browserPath) ? 'run "npx playwright-core install chromium" first'
  : !fs.existsSync(path.join(root, 'dist-cli/engine/index.html')) ? 'run "npm run build" first' : false

async function until(check, what, ms = 90_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
}

// ---- The applications --------------------------------------------------------------

const relay = await startRelay()
cleanup.push(() => relay.close())
// The browser keeps its sandbox, as the CLI's does. Where Linux does not let it start with it (AppArmor on Ubuntu
// 23.10 and later, for a browser without a profile: see "Browser sandbox" in docs/cli.md), the test stops and
// says so; TC_BOOKS_NO_SANDBOX=1 runs both the CLI's browser and the app's without it, as a deliberate choice.
const noSandbox = process.env.TC_BOOKS_NO_SANDBOX === '1' ? '1' : '0'
if (noSandbox === '1') console.error(`e2e: TC_BOOKS_NO_SANDBOX=1: ${browserPath} runs without its sandbox`)
async function launchBrowser() {
  try {
    return await chromium.launch({ executablePath: browserPath, chromiumSandbox: noSandbox !== '1' })
  } catch (error) {
    if (noSandbox === '1') throw error
    throw new Error(`${browserPath} cannot start with its sandbox here. Give it an AppArmor profile or use Google Chrome `
      + `(TC_BOOKS_BROWSER): see "Browser sandbox" in docs/cli.md. TC_BOOKS_NO_SANDBOX=1 runs it without, as a last resort.\n${error.message}`)
  }
}
const env = { ...process.env, TC_BOOKS_RELAYS: relay.url, TC_BOOKS_NO_SANDBOX: noSandbox }
const execute = promisify(execFile)
const command = (dir, args) => ['--disable-warning=ExperimentalWarning', path.join(root, 'dist-cli/main.js'), ...args, '--json', '--dir', at(dir)]

/** Never blocks this process: the relay is in it. */
async function cli(dir, args, input = '') {
  const running = execute(process.execPath, command(dir, args), { env, timeout: 180_000 })
  running.child.stdin.end(input)
  return JSON.parse((await running).stdout)
}

/** The CLI's MCP server, as an MCP client starts it. */
function mcp(dir) {
  return rpc(spawn(process.execPath, command(dir, ['mcp']), { env, stdio: ['pipe', 'pipe', 'inherit'] }))
}

/** An MCP client of a stdio server. */
function rpc(child) {
  cleanup.push(() => child.kill())
  const waiting = new Map()
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line)
    waiting.get(message.id)?.(message)
    waiting.delete(message.id)
  })
  let id = 0
  const request = (method, params) => new Promise((resolve) => {
    waiting.set(++id, resolve)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  return {
    request,
    async call(name, args) {
      const { result } = await request('tools/call', { name, arguments: args })
      if (result.isError) throw new Error(`${name}: ${result.content[0].text}`)
      return result.structuredContent
    },
    async denied(name, args) {
      const { result } = await request('tools/call', { name, arguments: args })
      return result.isError === true && /denied/.test(result.content[0].text)
    },
    notify: (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })}\n`),
    close: () => child.stdin.end(),
  }
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.json': 'application/json' }
const site = http.createServer((request, response) => {
  const file = path.join(root, 'dist', path.normalize(new URL(request.url, 'http://x').pathname))
  const found = fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(root, 'dist/index.html')
  response.writeHead(200, { 'Content-Type': TYPES[path.extname(found)] ?? 'application/octet-stream' }).end(fs.readFileSync(found))
})
await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve))
cleanup.push(() => { site.close(); site.closeAllConnections() })
const app = `http://localhost:${site.address().port}/`

// What the page's Content-Security-Policy (vite-csp.ts) blocked. Each test that opens the app expects nothing.
const blocked = []

let browser
cleanup.push(() => browser?.close())
async function openApp(storage) {
  browser ??= await launchBrowser()
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 900 } })
  // Otherwise it would ask for the list of public relays.
  await context.route((url) => url.hostname !== 'localhost', (route) => (route.request().url().endsWith('/relays.json')
    ? route.fulfill({ json: [relay.url], headers: { 'Access-Control-Allow-Origin': '*' } }) : route.abort()))
  await context.addInitScript((entries) => {
    if (localStorage.getItem('e2e')) return
    for (const [key, value] of Object.entries({ e2e: '1', 'tc-books:onboarding-done': '1', 'tc-books:locale': 'en', ...entries })) localStorage.setItem(key, value)
  }, storage)
  const page = await context.newPage()
  page.on('console', (message) => { if (/Content Security Policy/i.test(message.text())) blocked.push(message.text()) })
  page.on('pageerror', (error) => console.error('page error:', error.message))
  if (process.env.E2E_DEBUG) page.on('console', (message) => console.error('[app]', message.text()))
  await page.goto(`${app}#/journal`)
  return page
}

// ---- MistVault -----------------------------------------------------------------------

const mistlArgs = ['--instance', 'tc-books-e2e', '--state-dir', at('mistl')]
const mistl = (...args) => execute(process.env.MISTL_BIN, [...mistlArgs, ...args], { timeout: 60_000, cwd: temp })

test('the web app, the CLI and MCP share the same books through MISTL', { skip, timeout: 600_000 }, async () => {
  fs.mkdirSync(at('mistl'), { mode: 0o777 })
  fs.chmodSync(at('mistl'), 0o777)
  const { room } = await cli('cli', ['vault', 'enable'])
  await mistl('config', 'set', 'network.signaling_relays', JSON.stringify([relay.url])).catch((error) => {
    // mistl has it since 0.4.0-beta.2.
    throw new Error(`${process.env.MISTL_BIN} cannot use a relay of this test (network.signaling_relays): use a mistl that can\n${error.stderr ?? error.message}`)
  })
  // Only this machine: no STUN.
  await mistl('config', 'set', 'network.ice_servers', '[]')
  await mistl('escrow', 'rooms', 'add', room)
  cleanup.push(() => mistl('daemon', 'stop').catch(() => {}))
  // Also starts it.
  await mistl('network', 'on')

  // ---- The CLI and an MCP client write; the vault gets it.
  const club = (await cli('cli', ['book', 'add', 'Club', '--kind', 'circle'])).book
  const { book } = await cli('cli', ['book', 'use', 'default'])
  const groceries = (await cli('cli', ['expense', '1200', 'food', '--description', 'CLI groceries'])).entry
  const agent = mcp('cli')
  await agent.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } })
  // A book that was never set is read only.
  assert.ok(await agent.denied('add_journal_entry', {
    bookId: book.id, date: '2026-12-01', description: 'MCP denied',
    lines: [{ accountId: 'dining', debit: 1, credit: 0 }, { accountId: 'cash', debit: 0, credit: 1 }],
  }))
  await cli('cli', ['mcp', 'access', book.id, 'write'])
  const lunch = (await agent.call('add_journal_entry', {
    bookId: book.id, date: '2026-12-01', description: 'MCP lunch',
    lines: [{ accountId: 'dining', debit: 900, credit: 0 }, { accountId: 'cash', debit: 0, credit: 900 }],
  })).entry
  // Editing needs the destructive scope; write only adds.
  assert.ok(await agent.denied('update_journal_entry', { bookId: book.id, entryId: lunch.id, description: 'MCP lunch (edited)' }))
  await cli('cli', ['mcp', 'access', book.id, 'all'])
  await agent.call('update_journal_entry', { bookId: book.id, entryId: lunch.id, description: 'MCP lunch (edited)' })
  await cli('cli', ['vault', 'sync'])

  // ---- The app gets the code the way a user enters it: from the settings of another device.
  const { code } = await cli('cli', ['vault', 'code'])
  const { SETTINGS_KEY, defaultSettings } = await import('@tik-choco/mistvault')
  const page = await openApp({ [SETTINGS_KEY]: JSON.stringify({ ...defaultSettings(), code, mode: 'auto', rev: 1 }) })
  await page.getByText('MCP lunch (edited)').waitFor({ timeout: 120_000 })
  await page.getByText('CLI groceries').waitFor({ timeout: 60_000 })
  // The same book, with the same id, in the app's book switcher data.
  const appBooks = await page.evaluate(() => JSON.parse(localStorage.getItem('tc-books:books-v1')).books.map(({ id, name }) => ({ id, name })))
  assert.ok(appBooks.some(({ id, name }) => id === club.id && name === 'Club'), JSON.stringify(appBooks))

  // ---- The app writes; the CLI and MCP see it.
  await page.goto(`${app}#/home`)
  await page.locator('.home-amount-input').fill('450')
  await page.locator('.home-chip').first().click()
  await page.getByPlaceholder('e.g. Groceries at the supermarket').fill('App coffee')
  await page.locator('.home-submit-btn').click()
  const fromApp = await until(async () => {
    await cli('cli', ['vault', 'sync'])
    return (await agent.call('list_journal_entries', { bookId: book.id })).entries.find((entry) => entry.lines.some((line) => line.debit === 450))
  }, 'the entry of the app', 180_000)
  assert.equal((await cli('cli', ['get', fromApp.id])).entry.id, fromApp.id)

  // ---- Deletions go the other way too.
  await agent.call('delete_journal_entry', { bookId: book.id, entryId: groceries.id })
  const history = await cli('cli', ['mcp', 'history'])
  assert.deepEqual(history.changes.map((change) => change.tool), ['delete_journal_entry', 'update_journal_entry', 'add_journal_entry'])
  await cli('cli', ['vault', 'sync'])
  await page.goto(`${app}#/journal`)
  await page.reload()
  await page.getByText('MCP lunch (edited)').waitFor({ timeout: 120_000 })
  await until(async () => (await page.getByText('CLI groceries').count()) === 0, 'the deletion in the app', 120_000)
  agent.close()
  assert.deepEqual(blocked, [])
  await page.context().close()
})

test('two CLI libraries converge on the later edit and keep deletions', { skip, timeout: 600_000 }, async () => {
  // Uses the vault of the test above: the same code in a second library.
  const { code } = await cli('cli', ['vault', 'code'])
  await cli('other', ['vault', 'import', '-'], code)
  await cli('other', ['vault', 'sync'])
  const { entries } = await cli('other', ['entries', '--book', 'default'])
  const target = entries.find((entry) => entry.description === 'MCP lunch (edited)')
  assert.ok(target, 'the second library has the books of the first')
  assert.deepEqual((await cli('other', ['books'])).books.map(({ id }) => id).sort(), (await cli('cli', ['books'])).books.map(({ id }) => id).sort())

  // Both edit the same entry; the later edit wins on both sides.
  await cli('cli', ['edit', target.id, '--book', 'default', '--description', 'Edited first'])
  await new Promise((resolve) => setTimeout(resolve, 1_100))
  await cli('other', ['edit', target.id, '--book', 'default', '--description', 'Edited later'])
  await cli('cli', ['vault', 'sync'])
  await cli('other', ['vault', 'sync'])
  await cli('cli', ['vault', 'sync'])
  for (const dir of ['cli', 'other']) assert.equal((await cli(dir, ['get', target.id, '--book', 'default'])).entry.description, 'Edited later', dir)

  // A deletion is not undone by a library that still had the entry.
  await cli('other', ['delete', target.id, '--book', 'default'])
  await cli('other', ['vault', 'sync'])
  await cli('cli', ['vault', 'sync'])
  for (const dir of ['cli', 'other']) {
    assert.equal((await cli(dir, ['entries', '--book', 'default'])).entries.some((entry) => entry.id === target.id), false, dir)
  }
})

test('vault sync --watch carries the edits of other commands while it runs', { skip, timeout: 600_000 }, async () => {
  const child = spawn(process.execPath, command('cli', ['vault', 'sync', '--watch']), { env, stdio: ['ignore', 'pipe', 'pipe'] })
  cleanup.push(() => child.kill('SIGKILL'))
  let stderr = ''
  child.stderr.on('data', (data) => { stderr += data })
  const done = new Promise((resolve) => child.on('close', resolve))
  await until(() => stderr.includes('Keeps syncing') || child.exitCode !== null, 'the first sync')
  assert.equal(child.exitCode, null, stderr)

  // Another command writes the library meanwhile; the running sync saves it to the vault.
  await cli('cli', ['expense', '777', 'food', '--description', 'While watching', '--book', 'default'])
  const { code } = await cli('cli', ['vault', 'code'])
  await until(async () => {
    await cli('watcher', ['vault', 'import', '-'], code)
    await cli('watcher', ['vault', 'sync'])
    return (await cli('watcher', ['entries', '--book', 'default'])).entries.some((entry) => entry.description === 'While watching')
  }, 'the edit made during --watch', 180_000)

  child.kill('SIGINT')
  assert.equal(await done, 0, stderr)
})

// ---- The app's MCP, through the mistl gateway -------------------------------------------

test('an MCP client reaches the app through the mistl gateway, within the scopes chosen in the app', { skip, timeout: 600_000 }, async () => {
  // Uses the mistl node of the first test.
  const page = await openApp({})
  await page.goto(`${app}#/settings`)
  await page.getByRole('button', { name: 'Enable MCP' }).click()

  // The owner pairs in mistl, granting writes but not deletions, and answers both approvals.
  const pair = spawn(process.env.MISTL_BIN, [...mistlArgs, 'mcp', 'pair', '--write'], { cwd: temp, stdio: ['pipe', 'pipe', 'pipe'] })
  cleanup.push(() => pair.kill())
  let said = ''
  let answered = 0
  const requests = []
  pair.stdout.on('data', (data) => {
    said += data
    const asked = said.split('Approve? [y/N]').length - 1
    for (; answered < asked; answered++) pair.stdin.write('y\n')
  })
  pair.stderr.on('data', (data) => { said += data })
  const paired = new Promise((resolve) => pair.on('close', resolve))
  const code = await until(() => said.match(/Pairing code \(expires in 120 seconds\): (\S+)/)?.[1], 'the pairing code', 30_000)

  // In the app: the code, and the scope of the book (additions only).
  await page.getByLabel('One-time code').fill(code)
  await page.locator('.settings-mcp-scopes select').first().selectOption('write')
  await page.getByRole('button', { name: 'Pair', exact: true }).click()
  // mistl up to 0.4.0-beta.2 gives the request for the tool list another pair_id than the one `mcp pair` looks for
  // (mcp/secure/service.rs, authenticate), so that command never asks. Approve it by its id then, as the app explains.
  let done
  void paired.then((exit) => { done = { exit } })
  const approvals = async () => {
    const { stdout } = await mistl('mcp', 'pair-status')
    return JSON.parse(stdout.slice(stdout.indexOf('[')))
  }
  const review = await until(async () => {
    if (done) return done
    const rows = await approvals()
    const origin = rows.find((row) => row.phase === 'origin')
    return rows.find((row) => row.phase === 'namespace' && row.state === 'pending' && row.pair_id !== origin?.id)
  }, 'the request to approve the tool list', 60_000)
  if (review.id) {
    await page.getByText('Connected, waiting for approval in mistl').waitFor({ timeout: 30_000 })
    await mistl('mcp', 'approve', review.id, '--write')
  } else assert.equal(review.exit, 0, said)
  await page.getByText('Connected', { exact: false }).waitFor({ timeout: 30_000 })
  await page.getByText('waiting for approval').waitFor({ state: 'detached', timeout: 30_000 })
  for (const match of said.matchAll(/"origin": "([^"]+)"/g)) requests.push(match[1])
  assert.ok(requests.includes(new URL(app).origin), said)

  // An MCP client of mistl sees the app's tools once the namespace is published.
  const agent = rpc(spawn(process.env.MISTL_BIN, [...mistlArgs, 'mcp'], { cwd: temp, stdio: ['pipe', 'pipe', 'inherit'] }))
  const init = await agent.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } })
  assert.ok(init.result, JSON.stringify(init))
  agent.notify('notifications/initialized')
  const names = await until(async () => {
    const { result } = await agent.request('tools/list', {})
    const found = (result?.tools ?? []).map((tool) => tool.name)
    return found.includes('tc-books__add_journal_entry') ? found : null
  }, 'the tools of the app', 120_000)
  assert.ok(names.includes('tc-books__list_books'), names.join(', '))

  const { books, activeBookId } = await agent.call('tc-books__list_books', {})
  assert.ok(books.some((book) => book.id === activeBookId), JSON.stringify(books))
  const added = await agent.call('tc-books__add_journal_entry', {
    bookId: activeBookId, date: '2026-12-02', description: 'Gateway taxi',
    lines: [{ accountId: 'transport', debit: 640, credit: 0 }, { accountId: 'cash', debit: 0, credit: 640 }],
  })
  assert.equal(added.entry.description, 'Gateway taxi')
  // The app keeps it, and lists it as a change made through MCP.
  await page.goto(`${app}#/journal`)
  await page.getByText('Gateway taxi').waitFor({ timeout: 60_000 })

  // Editing is destructive: neither mistl's grant nor the book's scope allow it, and the entry stays.
  const { result, error } = await agent.request('tools/call', {
    name: 'tc-books__update_journal_entry', arguments: { bookId: activeBookId, entryId: added.entry.id, description: 'Changed by the agent' },
  })
  assert.ok(error || result?.isError, JSON.stringify(result))
  await page.reload()
  await page.getByText('Gateway taxi').waitFor({ timeout: 60_000 })
  assert.equal(await page.getByText('Changed by the agent').count(), 0)
  agent.close()
  assert.deepEqual(blocked, [])
  await page.context().close()
})
