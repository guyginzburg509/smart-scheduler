import { defineConfig } from 'vitest/config';

/**
 * Coverage gate: 100% of src/ on Linux (CI and `npm run test:docker`).
 *
 * - src/main.ts is excluded: it only wires real dependencies together and is exercised end to end
 *   by the kill tests, which run it as a separate process (v8 coverage is collected in this process only).
 * - On Windows the POSIX-only tests (real processes, process groups, /proc) are skipped, so the gate
 *   can't be met there and is not applied. That is the only place it is relaxed.
 */
const isLinux = process.platform === 'linux';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 20_000,
    hookTimeout: 30_000,
    // Kill and chaos tests start real service processes on random ports; run files one at a time
    // so they don't compete for CPU and make timing-sensitive steps flaky.
    fileParallelism: false,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/main.ts'],
      reporter: ['text', 'html', 'json-summary'],
      thresholds: isLinux ? { lines: 100, branches: 100, functions: 100, statements: 100 } : undefined,
    },
  },
});
