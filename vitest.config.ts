import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      include: ["src/**/*.ts"],
      exclude: ["src/index.ts", "src/context.ts"],
      thresholds: {
        statements: 92,
        branches: 85,
        functions: 95,
        lines: 92,
      },
    },
  },
});
