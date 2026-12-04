import { defineConfig } from 'vitest/config';

export default defineConfig({
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true },
  build: { target: 'es2023' },
  test: { environment: 'node', include: ['test/**/*.test.ts'] },
});
