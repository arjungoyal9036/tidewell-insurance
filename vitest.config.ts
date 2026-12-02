import fs from "node:fs";
import { defineConfig } from "vitest/config";

// Test projects map to CI stages. Contract checks (event schemas, consumer lists) run inside the integration tests.
// Test names carry acceptance-criteria IDs
// (e.g. "[AC-PAY-01]") so results trace back to docs/requirements.md.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["libs/*/test/**/*.unit.test.ts", "services/*/test/**/*.unit.test.ts", "gateway/test/**/*.unit.test.ts"],
          environment: "node",
        },
      },
      {
        test: {
          name: "integration",
          include: ["libs/*/test/**/*.int.test.ts", "services/*/test/**/*.int.test.ts", "gateway/test/**/*.int.test.ts"],
          environment: "node",
          testTimeout: 30000,
          hookTimeout: 60000,
        },
      },
      {
        test: {
          name: "e2e",
          include: ["tests/e2e/**/*.e2e.test.ts"],
          environment: "node",
          testTimeout: 60000,
          hookTimeout: 120000,
        },
      },
      ...(fs.existsSync("frontend/vitest.config.ts") ? ["frontend/vitest.config.ts"] : []),
    ],
  },
});
