import { createHash } from 'node:crypto'
import type { Plugin } from 'vite'

/** The policy for a page, allowing the inline scripts of its template by hash. */
export function policyFor(html: string): string {
  // Browsers normalize line endings before they hash a script.
  const scripts = html.replace(/\r\n?/g, '\n').matchAll(/<script>([\s\S]*?)<\/script>/g)
  const hashes = Array.from(scripts, ([, text]) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`)
  return [
    // mistlib and mistlib-mcp are WebAssembly. This does not allow JavaScript's eval.
    ["script-src 'self' 'wasm-unsafe-eval'", ...hashes].join(' '),
    // mistlib hashes storage blocks in a worker that it starts from a Blob.
    'worker-src blob:',
    "object-src 'none'",
    "base-uri 'none'",
  ].join('; ')
}

/**
 * GitHub Pages cannot send response headers, so the policy is a <meta> tag, ahead of every script.
 * Only in the build: the dev server relies on inline scripts. There is no connect-src because
 * relays and AI endpoints are chosen at run time.
 */
export function contentSecurityPolicy(): Plugin {
  return {
    name: 'tc-books:csp',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler: (html) => [{
        tag: 'meta',
        attrs: { 'http-equiv': 'Content-Security-Policy', content: policyFor(html) },
        injectTo: 'head-prepend',
      }],
    },
  }
}
