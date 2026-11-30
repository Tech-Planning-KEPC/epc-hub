import { defineConfig } from "vitest/config";

// Rules tests share one emulator; run files one after another so their data resets don't collide.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 20000,
    hookTimeout: 30000,
  },
});
