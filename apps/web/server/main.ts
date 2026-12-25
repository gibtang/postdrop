/**
 * Node entrypoint for the Postdrop Hono API (slice 1).
 *
 * Runs the V1 API + stateless MCP under Node on the VPS alongside the Next
 * dashboard (Traefik routes /v1/* + /api/mcp here). The React dashboard keeps
 * its Next runtime until slice 2. Entrypoint only — all behavior lives in
 * server/api.ts, which delegates to the incumbent route handlers.
 */
import { serve } from "@hono/node-server";
import api from "./api";

const port = Number(process.env.HONO_PORT ?? 3112);

const server = serve({ fetch: api.fetch, port }, (info) => {
  console.log(`hono api listening on http://${info.address}:${info.port}`);
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    server.close();
    process.exit(0);
  });
}
