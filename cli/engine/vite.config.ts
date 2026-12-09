import path from 'node:path';
import { defineConfig } from 'vite';

// The parts of the app that need a browser (MistLib, MistVault), loaded by cli/browser.ts.
export default defineConfig({
  root: import.meta.dirname,
  base: './',
  resolve: { dedupe: ['preact'] },
  optimizeDeps: { exclude: ['@tik-choco/mistlib', '@tik-choco/mistlib-web'] },
  build: { outDir: path.resolve(import.meta.dirname, '../../dist-cli/engine'), emptyOutDir: true },
});
