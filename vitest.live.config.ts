import { defineConfig } from "vitest/config";

// Live tier: real hub, real devices, real minutes. TB_LIVE=1 TB_KEY=.. TB_SECRET=..
export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["tests/live/**/*.live.test.ts"],
    testTimeout: 600_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
