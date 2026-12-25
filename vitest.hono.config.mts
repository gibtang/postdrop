import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = path.dirname(fileURLToPath(import.meta.url));

// Slice-1 parity gate: run the UNCHANGED acceptance suite against the Hono
// server. Same tests, same fixtures, different runtime.
export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(root, "apps/web"),
      "server-only": path.resolve(root, "tests/shims/server-only.ts"),
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/unit/**", "**/node_modules/**"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    globalSetup: ["tests/global-setup.hono.ts"],
    pool: "forks",
    poolOptions: { forks: { singleFork: true } },
    fileParallelism: false,
  },
});
