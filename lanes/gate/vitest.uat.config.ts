import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["uat/**/*.test.ts"],
    testTimeout: 240000,
    hookTimeout: 60000,
    fileParallelism: false,
    maxWorkers: 1,
  },
});
