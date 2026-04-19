import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/e2e/**/*.test.ts"],
    // Real Daytona round-trips can take a while.
    testTimeout: 10 * 60 * 1000,
    hookTimeout: 5 * 60 * 1000,
    // Serialize: real sandboxes are expensive; don't parallelize.
    pool: "forks",
    poolOptions: { forks: { singleFork: true } },
    globals: false,
  },
});
