import { defineConfig } from "vitest/config";

// `npm run e2e`: real-site checks, kept out of `npm test`.
export default defineConfig({
  test: {
    include: ["e2e/**/*.test.ts"],
    testTimeout: 180_000,
    hookTimeout: 60_000,
  },
});
