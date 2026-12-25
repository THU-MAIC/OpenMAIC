import { resolve } from 'path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@': resolve(__dirname, '.'),
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/build-local-parser.ts'],
    setupFiles: ['tests/setup-env.ts', 'tests/pg-contract-database.ts'],
  },
});
