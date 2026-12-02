import { fileURLToPath } from 'node:url';
import preact from '@preact/preset-vite';
import { defineConfig } from 'vite';
import { mockApi } from './dev/mock-server.js';

// 产物输出到 CLI 包的 dist/ui，随 CLI 一起发布。
const outDir = fileURLToPath(new URL('../cli/dist/ui', import.meta.url));

export default defineConfig(({ command }) => ({
  base: './',
  plugins: [preact(), ...(command === 'serve' ? [mockApi()] : [])],
  build: { outDir, emptyOutDir: true, target: 'es2022' },
  server: { host: '127.0.0.1' },
}));
