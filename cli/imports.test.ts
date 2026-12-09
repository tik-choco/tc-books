// @vitest-environment node
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');

function resolveImport(from: string, spec: string): string | null {
  const base = resolve(dirname(from), spec);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function walk(start: string) {
  const seen = new Set<string>();
  const missing: string[] = [];
  const queue = [join(root, start)];
  while (queue.length) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)) {
      if (!match[1].startsWith('.')) continue;
      const target = resolveImport(file, match[1]);
      if (target) queue.push(target);
      else missing.push(`${relative(root, file)} -> ${match[1]}`);
    }
  }
  return { files: [...seen].map((file) => relative(root, file).split('\\').join('/')), missing };
}

describe('CLI import graph', () => {
  it('runs the app\'s own store in Node, and its network only in the engine', () => {
    const { files, missing } = walk('cli/main.ts');
    expect(missing).toEqual([]);
    expect(files).toContain('src/lib/store.ts');
    // These start MistLib nodes: they run in the browser of cli/engine only.
    for (const file of ['src/lib/vault/index.ts', 'src/lib/ledgerNetwork.ts', 'src/lib/network.ts']) expect(files).not.toContain(file);
    expect(files.filter((file) => file.startsWith('src/views') || file.startsWith('src/components'))).toEqual([]);
    const engine = walk('cli/engine/main.ts').files;
    expect(engine).toContain('src/lib/vault/index.ts');
    expect(engine).toContain('src/lib/ledgerNetwork.ts');
  });
});
