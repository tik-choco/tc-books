// @vitest-environment node
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');
const FORBIDDEN = ['src/lib/store.ts', 'src/lib/mistClient.ts', 'src/lib/accounts.ts', 'src/lib/reports.ts', 'src/lib/journal.ts', 'src/lib/mcpTools.ts'];

function resolveImport(from: string, spec: string): string | null {
  const base = resolve(dirname(from), spec);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function walk() {
  const seen = new Set<string>();
  const bare = new Set<string>();
  const missing: string[] = [];
  const queue = [join(root, 'cli/main.ts')];
  while (queue.length) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)) {
      const spec = match[1];
      if (!spec.startsWith('.')) {
        bare.add(spec);
        continue;
      }
      const target = resolveImport(file, spec);
      if (target) queue.push(target);
      else missing.push(`${relative(root, file)} -> ${spec}`);
    }
  }
  return { files: [...seen].map((file) => relative(root, file).split('\\').join('/')), bare: [...bare], missing };
}

describe('CLI import graph', () => {
  const { files, bare, missing } = walk();

  it('reaches the shared pure modules', () => {
    expect(files).toContain('src/lib/mcpCore.ts');
    expect(files).toContain('src/lib/bundle.ts');
    expect(missing).toEqual([]);
  });

  it('does not reach app-only modules', () => {
    for (const file of FORBIDDEN) expect(files).not.toContain(file);
    expect(files.filter((file) => file.startsWith('src/views') || file.startsWith('src/components'))).toEqual([]);
  });

  it('does not import @tik-choco packages', () => {
    expect(bare.filter((spec) => spec.startsWith('@tik-choco/'))).toEqual([]);
  });
});
