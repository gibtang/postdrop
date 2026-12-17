import { defineConfig } from "vitest/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      // Order matters: react-dom must come before react so "react-dom/server"
      // keeps its subpath. These point at apps/web's own dependencies so the
      // unit suite resolves React without any node_modules symlink trickery.
      { find: "@", replacement: path.resolve(root, "apps/web") },
      { find: "server-only", replacement: path.resolve(root, "tests/unit/server-only.ts") },
      { find: "react-dom", replacement: path.resolve(root, "apps/web/node_modules/react-dom") },
      { find: "react", replacement: path.resolve(root, "apps/web/node_modules/react") },
    ],
  },
  esbuild: {
    jsx: "automatic",
  },
  test: {
    include: ["tests/unit/**/*.test.ts"],
    environment: "node",
  },
});
