/**
 * Hono-mode global setup (slice-1 parity gate).
 *
 * Same fixtures as the incumbent global-setup (in-memory Mongo, disk storage,
 * deterministic limits) but boots the Hono server (server/main.ts via tsx)
 * instead of `next start`. BASE stays on the same port so the existing
 * acceptance suite runs unchanged against the Hono API.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import path from "node:path";
import { fileURLToPath } from "node:url";
import { MongoMemoryServer } from "mongodb-memory-server";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.HONO_TEST_PORT ?? 3111);
const NEXT_PORT = Number(process.env.NEXT_TEST_PORT ?? 3011);
const NEXT_INTERNAL_ORIGIN = `http://localhost:${NEXT_PORT}`;
export const BASE_URL = `http://localhost:${PORT}`;
const RUN_ID = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
export const MAX_ARTIFACT_BYTES = 4096;
export const QUOTA_BYTES = 4096;

export interface ServerInfo {
  baseUrl: string;
  mongoUri: string;
  runId: string;
  storagePath: string;
  maxArtifactBytes: number;
  quotaBytes: number;
}
export type Teardown = () => Promise<void>;

async function waitForServer(url: string, proc: ChildProcess): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`hono exited with code ${proc.exitCode}`);
    try {
      const res = await fetch(`${url}/v1/me`);
      if (res.status === 401 || res.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`server at ${url} did not become ready`);
}

export default async function setup(): Promise<Teardown> {
  // Local hosts may quota /tmp (tmpfs fassert); CI runners proved fine with the
  // default tmpdir. MMS_TMP_DIR lets a quotaed host redirect without forking CI.
  const mongod = await MongoMemoryServer.create({
    instance: process.env.MMS_DB_PATH ? { dbPath: process.env.MMS_DB_PATH } : {},
  });
  const mongoUri = mongod.getUri("postdrop");
  const storagePath = await mkdtemp(process.env.MMS_TMP_DIR ? path.join(process.env.MMS_TMP_DIR, "storage-") : path.join(tmpdir(), "postdrop-storage-hono-"));
  // `server-only` is a React Server Component guard that throws when imported
// outside Next's server runtime. The Hono API is server-side by definition;
// tsconfig.hono.json aliases the specifier to an empty shim for this runtime.
const serverEnv: NodeJS.ProcessEnv = {
    ...process.env,
    MONGODB_URI: mongoUri,
    BASE_URL,
    AUTH_SECRET: `auth-secret-${RUN_ID}`,
    GOOGLE_CLIENT_ID: `dummy-client-id-${RUN_ID}.apps.googleusercontent.com`,
    GOOGLE_CLIENT_SECRET: `dummy-client-secret-${RUN_ID}`,
    STORAGE_DRIVER: "disk",
    DISK_STORAGE_PATH: storagePath,
    MAX_ARTIFACT_BYTES: String(MAX_ARTIFACT_BYTES),
    QUOTA_BYTES: String(QUOTA_BYTES),
    SWEEPER_DISABLED: "1",
    NEXT_TELEMETRY_DISABLED: "1",
    NODE_ENV: "production",
    HONO_PORT: String(PORT),
    NEXT_INTERNAL_ORIGIN,
  };
  const proc = spawn(
    process.execPath,
    ["--import", "tsx", path.join("server", "main.ts")],
    { cwd: path.join(repoRoot, "apps", "web"), env: serverEnv, stdio: ["ignore", "pipe", "pipe"] },
  );
  const logs: string[] = [];
  proc.stdout.on("data", (d: Buffer) => logs.push(d.toString()));
  proc.stderr.on("data", (d: Buffer) => logs.push(d.toString()));
  const nextProc = spawn(
    process.execPath,
    [path.join("node_modules", "next", "dist", "bin", "next"), "start", "-p", String(NEXT_PORT)],
    { cwd: path.join(repoRoot, "apps", "web"), env: serverEnv, stdio: ["ignore", "pipe", "pipe"] },
  );
  const nextLogs: string[] = [];
  nextProc.stdout.on("data", (d: Buffer) => nextLogs.push(d.toString()));
  nextProc.stderr.on("data", (d: Buffer) => nextLogs.push(d.toString()));
  const waitForNext = async () => {
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      if (nextProc.exitCode !== null) throw new Error("next start (side port) exited: " + nextLogs.join("").slice(-400));
      try {
        const r = await fetch(NEXT_INTERNAL_ORIGIN + "/login");
        if (r.status < 500) return;
      } catch {}
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error("next side port never became ready");
  };
  try {
    await waitForServer(BASE_URL, proc);
    await waitForNext();
  } catch (err) {
    console.error("hono logs:", logs.join("").slice(-800));
    console.error("next logs:", nextLogs.join("").slice(-600));
    proc.kill("SIGKILL");
    nextProc.kill("SIGKILL");
    await mongod.stop();
    throw err;
  }
  const info: ServerInfo = {
    baseUrl: BASE_URL,
    mongoUri,
    runId: RUN_ID,
    storagePath,
    maxArtifactBytes: MAX_ARTIFACT_BYTES,
    quotaBytes: QUOTA_BYTES,
  };
  await writeFile(path.join(repoRoot, "tests", ".server-info.json"), JSON.stringify(info));
  return async () => {
    proc.kill("SIGTERM");
    nextProc.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (proc.exitCode !== null) { clearInterval(poll); resolve(); }
      }, 200);
      setTimeout(() => { proc.kill("SIGKILL"); clearInterval(poll); resolve(); }, 5000);
    });
    await mongod.stop();
  };
}
