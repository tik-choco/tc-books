// @vitest-environment node
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { createBooksTools } from './src/lib/mcpCore'
import { policyFor } from './vite-csp'
import { compiledSchemas } from './vite-mcp-schemas'

describe('content security policy', () => {
  const html = readFileSync('index.html', 'utf8')

  it('allows the theme script by its hash, and no other inline script or eval', () => {
    const text = html.replace(/\r\n?/g, '\n').split('<script>')[1].split('</script>')[0]
    const hash = createHash('sha256').update(text).digest('base64')
    const scripts = policyFor(html).split('; ').find(part => part.startsWith('script-src'))
    expect(scripts).toBe(`script-src 'self' 'wasm-unsafe-eval' 'sha256-${hash}'`)
    expect(policyFor(html.replace(/\r?\n/g, '\r\n'))).toBe(policyFor(html))
  })

  it('blocks plugins and a changed base URL', () => {
    expect(policyFor(html).split('; ')).toEqual(expect.arrayContaining(["object-src 'none'", "base-uri 'none'"]))
  })
})

describe('precompiled MCP schemas', () => {
  type Compile = (schema: object) => (args: unknown) => boolean

  async function load(): Promise<Compile> {
    const require = createRequire(createRequire(import.meta.url).resolve('@tik-choco/mistlib-mcp/mcp'))
    const module = { exports: {} as { compileSchema: Compile } }
    new Function('module', 'exports', 'require', await compiledSchemas())(module, module.exports, require)
    return module.exports.compileSchema
  }
  const tools = createBooksTools({
    listBooks: () => [], activeBookId: () => null, accountsOf: () => [], entriesOf: () => [],
    appendEntry: () => false, updateEntry: () => false, deleteEntry: () => false,
  })

  it('covers every tool and generates no code at run time', async () => {
    const compile = await load()
    for (const tool of tools) expect(compile(tool.inputSchema), tool.name).toBeTypeOf('function')
    expect(await compiledSchemas()).not.toMatch(/\bFunction\(|\beval\(/)
    expect(() => compile({ type: 'object' })).toThrow('No precompiled validator')
  })

  it('still rejects invalid arguments', async () => {
    const validate = (await load())(tools.find(tool => tool.name === 'add_journal_entry')!.inputSchema)
    const line = { accountId: 'cash', debit: 1, credit: 0 }
    const entry = { bookId: 'b', date: '2026-12-01', description: '', lines: [line, line] }
    expect(validate(entry)).toBe(true)
    expect(validate({ ...entry, bookId: '' })).toBe(false)
    expect(validate({ ...entry, lines: [line] })).toBe(false)
    expect(validate({ ...entry, lines: [line, { ...line, debit: -1 }] })).toBe(false)
    expect(validate({ ...entry, extra: true })).toBe(false)
  })
})
