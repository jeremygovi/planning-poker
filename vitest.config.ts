import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Let jsdom provide Web Storage instead of inheriting Node's globals.
    execArgv: ['--no-experimental-webstorage'],
    include: ['tests/**/*.test.{ts,tsx}'],
    exclude: ['tests/e2e/**'],
    coverage: {
      reporter: ['text', 'html'],
      include: ['src/server/**/*.ts', 'src/shared/**/*.ts']
    }
  }
});
