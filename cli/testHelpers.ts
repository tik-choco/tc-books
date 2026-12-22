import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect } from 'vitest';
import { run } from './app.ts';
import type { Io } from './app.ts';

const dirs: string[] = [];
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tc-books-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Result {
  code: number;
  out: string;
  err: string;
}

export function makeIo(dir: string, stdin: string, out: string[], err: string[]): Io {
  return {
    stdout: (text) => void out.push(text),
    stderr: (text) => void err.push(text),
    stdin: async () => stdin,
    env: {},
    cwd: dir,
    today: () => '2026-03-15',
  };
}

export async function cli(dir: string, args: string[], stdin = ''): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(['--dir', dir, ...args], makeIo(dir, stdin, out, err));
  return { code, out: out.join(''), err: err.join('') };
}

export async function json<T = any>(dir: string, args: string[], stdin = ''): Promise<T> {
  const result = await cli(dir, ['--json', ...args], stdin);
  expect(result.err).toBe('');
  expect(result.code).toBe(0);
  return JSON.parse(result.out) as T;
}
