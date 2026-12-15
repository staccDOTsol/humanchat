import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", "lanes/**/test/**/*.test.ts"],
    exclude: [
      "node_modules/**",
      "lanes/**/uat/**",
      "lanes/**/e2e/**",
      "apps/**",
    ],
  },
});