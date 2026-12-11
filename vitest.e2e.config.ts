import { defineConfig } from "vitest/config";

// End-to-end harness: the real hosted server over HTTP against fake auth/API
// backends, a fake Appium driver and (when found) real chromedriver + Chrome.
// `npm run test:e2e`; CHROMEDRIVER=/path/to/chromedriver to pick a binary.
export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["tests/e2e/**/*.e2e.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
