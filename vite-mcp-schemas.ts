import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonicalJson } from '@tik-choco/mistlib-mcp/wire'
import { normalizePath } from 'vite'
import type { Plugin } from 'vite'
import { booksToolSchemas } from './src/lib/mcpSchemas.ts'

const mcpDir = dirname(fileURLToPath(import.meta.resolve('@tik-choco/mistlib-mcp/mcp')))
const schemaFile = join(mcpDir, 'schema.js')

/** CommonJS source of a replacement for the SDK's mcp/schema.js that only knows the app's own tools. */
export async function compiledSchemas(): Promise<string> {
  const require = createRequire(schemaFile)
  const { Ajv2020 } = require('ajv/dist/2020.js')
  const standaloneCode = require('ajv/dist/standalone/index.js').default
  const { compileSchema } = await import(pathToFileURL(schemaFile).href)
  // The options of the SDK, plus the source output.
  const ajv = new Ajv2020({ strict: true, validateFormats: false, allErrors: false, addUsedSchema: false, code: { source: true } })
  const validators = Object.entries(booksToolSchemas).map(([name, schema]) => {
    compileSchema(schema) // Applies the SDK's own restrictions, now at build time.
    ajv.addSchema(schema, name)
    return `[${JSON.stringify(canonicalJson(schema))}, exports.${name}]`
  })
  return `${standaloneCode(ajv)}
const { canonicalJson } = require("../wire/json.js");
const validators = new Map([${validators.join(',\n')}]);
exports.compileSchema = function (schema) {
  const validate = validators.get(canonicalJson(schema));
  if (!validate) throw new TypeError("No precompiled validator for this tool schema");
  return validate;
};`
}

/**
 * The MCP SDK compiles tool schemas with Ajv when tools are registered, which needs `new Function`
 * and so is blocked by the page's Content-Security-Policy (vite-csp.ts). It takes no other
 * validator, so the build replaces that module with validators compiled here.
 */
export function precompileMcpSchemas(): Plugin {
  const serverId = normalizePath(join(mcpDir, 'server.js'))
  // Next to the original, so that its requires resolve from the SDK.
  const generatedId = normalizePath(join(mcpDir, 'schema.generated.cjs'))
  return {
    name: 'tc-books:mcp-schemas',
    apply: 'build',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source === './schema.js' && importer === serverId) return generatedId
    },
    load(id) {
      if (id === generatedId) return compiledSchemas()
    },
  }
}
