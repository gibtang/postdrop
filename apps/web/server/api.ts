/**
 * Hono API + stateless MCP for Postdrop.
 *
 * Native Hono routes and temporary delegates to the incumbent Next handlers
 * share the existing Mongo/storage services and response contracts. The
 * dashboard remains on Next while API routes move across in parity-tested
 * slices; the Hono Node service is the VPS primary.
 */
import { Hono } from "hono";

import { requireToken } from "@/lib/token-auth";
import { connectDb } from "@/lib/db";
import { Artifact, ShareLink, User, type TokenDoc } from "@/lib/models";
import { c32hex } from "@/lib/ids";
import {
  checkQuota,
  checkUploadFormat,
  createArtifactFromBytes,
  readStoredHead,
  serializeArtifact,
  serializeShareLink,
  shareHeaders,
  isShareLinkLive,
  toWebStream,
} from "@/lib/api";
import { recordEvent } from "@/lib/events";
import { contentMatchesFormat, isRenderable, maxArtifactBytes, mimeForFilename } from "@/lib/formats";
import { artifactKey, getStorage } from "@/lib/storage";
import { checkRateLimit, CREATE_RATE_LIMIT_PER_MIN, LINK_READ_RATE_LIMIT_PER_MIN, LINK_WRITE_RATE_LIMIT_PER_MIN } from "@/lib/rate-limit";
import { newId } from "@/lib/ids";

// Next route handlers: imported verbatim, executed as plain functions.
// Handlers only use web-standard Request APIs (url/json/text/formData), and
// their NextRequest annotations are type-only — a plain Request satisfies
// them at runtime; `as never` bridges the annotation for tsc without
// changing the contract.
// tsx/esm interop puts each route module's handlers under `default`. Loaded
// lazily (top-level await is unavailable in the CJS transform) and awaited by
// the boot middleware, so no request reaches a handler before imports land.
type RouteModule = Record<string, unknown>;
const handlers: Record<string, RouteModule> = {};
const ready = Promise.all(
  [
    "@/app/api/mcp/route",
  ].map(async (spec) => {
    const m = (await import(spec)) as Record<string, unknown>;
    const mod = (m.default ?? m) as RouteModule;
    handlers[spec] = mod;
  }),
);
const H = (spec: string, method: string): ((req: Request, ctx?: unknown) => Promise<Response>) => {
  const handler = () => {
    const mod = handlers[spec];
    const fn = (mod?.[method] ?? (mod?.default as RouteModule | undefined)?.[method]) as
      | ((req: Request, ctx?: unknown) => Promise<Response>)
      | undefined;
    if (!fn) throw new Error(`handler missing: ${spec} ${method}`);
    return fn;
  };
  return async (rq: Request, ctx?: unknown) => {
    await ready;
    const fn = handler();
    return fn(rq, ctx);
  };
};
const MCP_POST = H("@/app/api/mcp/route", "POST");
const MCP_GET = H("@/app/api/mcp/route", "GET");
const MCP_DELETE = H("@/app/api/mcp/route", "DELETE");
type Vars = { token?: TokenDoc; userId?: string };

const UPLOAD_KEY_PATTERN = /^artifacts\/(art_[0-9a-f]{32})\/([A-Za-z0-9._-]{1,200})$/;

export const api = new Hono<{ Variables: Vars }>();

api.use("/v1/*", authenticate);

async function authenticate(
  c: {
    req: { raw: Request };
    set: (key: "token" | "userId", value: unknown) => void;
  },
  next: () => Promise<void>,
): Promise<Response | void> {
  // Routes call connectDb() themselves; no eager connection here.
  const token = await requireToken(c.req.raw);
  if (!token) {
    return Response.json(
      { error: { code: "UNAUTHORIZED", message: "A valid Postdrop API key is required" } },
      { status: 401 },
    );
  }
  c.set("token", token);
  c.set("userId", token.userId);
  await next();
}

function limitOr429(
  c: { var: Vars },
  scope: string,
  limit: number,
): Response | null {
  if (checkRateLimit(`${scope}:${c.var.token!.keyHash}`, limit, 60_000)) return null;
  return Response.json(
    { error: { code: "TOO_MANY_REQUESTS", message: "Rate limit exceeded; retry later" } },
    { status: 429 },
  );
}

// ---- artifacts ----

api.get("/v1/artifacts", async (c) => {
  const blocked = limitOr429(c, "list", LINK_READ_RATE_LIMIT_PER_MIN);
  if (blocked) return blocked;

  const url = new URL(c.req.raw.url);
  const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  const limit = Number.isInteger(limitRaw) ? Math.min(Math.max(limitRaw, 1), 200) : 50;
  const cursorParam = url.searchParams.get("cursor");
  let cursorFilter: Record<string, unknown> = {};
  if (cursorParam !== null && cursorParam !== "") {
    let parsed: { c?: unknown; i?: unknown };
    try {
      parsed = JSON.parse(Buffer.from(cursorParam, "base64").toString("utf8")) as {
        c?: unknown;
        i?: unknown;
      };
    } catch {
      return Response.json(
        { error: { code: "BAD_REQUEST", message: "Invalid cursor" } },
        { status: 400 },
      );
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.c !== "string" ||
      typeof parsed.i !== "string" ||
      Number.isNaN(Date.parse(parsed.c))
    ) {
      return Response.json(
        { error: { code: "BAD_REQUEST", message: "Invalid cursor" } },
        { status: 400 },
      );
    }
    const createdAt = new Date(parsed.c);
    cursorFilter = {
      $or: [
        { createdAt: { $lt: createdAt } },
        { createdAt, artifactId: { $lt: parsed.i } },
      ],
    };
  }

  const docs = await Artifact.find({ userId: c.var.token!.userId, ...cursorFilter })
    .sort({ createdAt: -1, artifactId: -1 })
    .limit(limit + 1);
  const hasMore = docs.length > limit;
  const page = hasMore ? docs.slice(0, limit) : docs;
  const nextCursor = hasMore
    ? Buffer.from(
        JSON.stringify({
          c: page[page.length - 1].createdAt.toISOString(),
          i: page[page.length - 1].artifactId,
        }),
      ).toString("base64")
    : null;

  return Response.json({
    items: page.map(serializeArtifact),
    nextCursor,
  });
});

api.post("/v1/artifacts", async (c) => {
  const blocked = limitOr429(c, "create", CREATE_RATE_LIMIT_PER_MIN);
  if (blocked) return blocked;

  const token = c.var.token!;
  if (!checkRateLimit(`upload:${token.keyHash}`, CREATE_RATE_LIMIT_PER_MIN, 60_000)) {
    return Response.json(
      { error: { code: "TOO_MANY_REQUESTS", message: "Upload rate limit exceeded; retry later" } },
      { status: 429 },
    );
  }

  let form: FormData;
  try {
    form = await c.req.raw.formData();
  } catch {
    return Response.json(
      { error: { code: "BAD_REQUEST", message: "Expected multipart/form-data with a file field" } },
      { status: 400 },
    );
  }
  const file = form.get("file");
  if (!(file instanceof File)) {
    return Response.json(
      { error: { code: "BAD_REQUEST", message: "Missing file field" } },
      { status: 400 },
    );
  }
  const nameField = form.get("name");
  const mergedName = typeof nameField === "string" && nameField !== "" ? nameField : undefined;

  const format = checkUploadFormat(file.name, file.size);
  if (!format.ok) {
    return Response.json({ error: { code: format.code, message: format.message } }, { status: format.status });
  }
  const quota = await checkQuota(token.userId, file.size);
  if (!quota.ok) {
    return Response.json({ error: { code: quota.code, message: quota.message } }, { status: quota.status });
  }

  const bytes = Buffer.from(await file.arrayBuffer());
  const result = await createArtifactFromBytes(token.userId, bytes, file.name, {
    storedFilename: mergedName,
  });
  if (!result.ok) return result.res;
  return Response.json({ artifact: serializeArtifact(result.artifact) }, { status: 201 });
});

async function loadOwnArtifact(userId: string, artifactId: string) {
  return Artifact.findOne({ artifactId, userId });
}

api.get("/v1/artifacts/:artifactId", async (c) => {
  const blocked = limitOr429(c, "read", LINK_READ_RATE_LIMIT_PER_MIN);
  if (blocked) return blocked;
  const artifact = await loadOwnArtifact(c.var.token!.userId, c.req.param("artifactId"));
  if (!artifact) {
    return Response.json(
      { error: { code: "NOT_FOUND", message: "Artifact not found" } },
      { status: 404 },
    );
  }
  const links = await ShareLink.find({ artifactId: artifact.artifactId }).sort({ createdAt: -1 });
  return Response.json({
    artifact: serializeArtifact(artifact),
    shareLinks: links.map(serializeShareLink),
  });
});

api.patch("/v1/artifacts/:artifactId", async (c) => {
  const blocked = limitOr429(c, "write", LINK_WRITE_RATE_LIMIT_PER_MIN);
  if (blocked) return blocked;
  const token = c.var.token!;
  const artifactId = c.req.param("artifactId");
  const artifact = await loadOwnArtifact(token.userId, artifactId);
  if (!artifact) {
    return Response.json(
      { error: { code: "NOT_FOUND", message: "Artifact not found" } },
      { status: 404 },
    );
  }

  let form: FormData;
  try {
    form = await c.req.raw.formData();
  } catch {
    return Response.json(
      { error: { code: "BAD_REQUEST", message: "Expected multipart/form-data with a file field" } },
      { status: 400 },
    );
  }
  const file = form.get("file");
  if (!(file instanceof File)) {
    return Response.json(
      { error: { code: "BAD_REQUEST", message: "Missing file field" } },
      { status: 400 },
    );
  }
  const nameField = form.get("name");
  const filename = typeof nameField === "string" && nameField !== "" ? nameField : file.name;
  const format = checkUploadFormat(filename, file.size);
  if (!format.ok) {
    return Response.json({ error: { code: format.code, message: format.message } }, { status: format.status });
  }
  const quota = await checkQuota(token.userId, file.size - artifact.size);
  if (!quota.ok) {
    return Response.json({ error: { code: quota.code, message: quota.message } }, { status: quota.status });
  }

  const bytes = Buffer.from(await file.arrayBuffer());
  await getStorage().putStream(artifact.storageKey, toWebStream(bytes), {
    contentType: format.contentType,
    contentLength: bytes.byteLength,
  });
  artifact.filename = filename;
  artifact.contentType = format.contentType;
  artifact.size = bytes.byteLength;
  artifact.updatedAt = new Date();
  await artifact.save();
  recordEvent({
    type: "artifact_edited",
    userId: token.userId,
    data: { artifactId, filename, size: bytes.byteLength },
  });
  return Response.json({ artifact: serializeArtifact(artifact) });
});

api.delete("/v1/artifacts/:artifactId", async (c) => {
  const blocked = limitOr429(c, "write", LINK_WRITE_RATE_LIMIT_PER_MIN);
  if (blocked) return blocked;
  const userId = c.var.token!.userId;
  const artifactId = c.req.param("artifactId");
  const artifact = await loadOwnArtifact(userId, artifactId);
  if (!artifact) {
    return Response.json(
      { error: { code: "NOT_FOUND", message: "Artifact not found" } },
      { status: 404 },
    );
  }

  await getStorage().remove(artifact.storageKey);
  await ShareLink.deleteMany({ artifactId: artifact.artifactId });
  await artifact.deleteOne();
  recordEvent({ type: "artifact_deleted", userId, data: { artifactId } });
  return new Response(null, { status: 204 });
});

api.post("/v1/artifacts/:artifactId/share", async (c) => {
  const blocked = limitOr429(c, "write", LINK_WRITE_RATE_LIMIT_PER_MIN);
  if (blocked) return blocked;
  const token = c.var.token!;
  const artifactId = c.req.param("artifactId");
  const artifact = await loadOwnArtifact(token.userId, artifactId);
  if (!artifact) {
    return Response.json(
      { error: { code: "NOT_FOUND", message: "Artifact not found" } },
      { status: 404 },
    );
  }

  let body: unknown = {};
  try {
    const text = await c.req.raw.text();
    body = text === "" ? {} : JSON.parse(text) as unknown;
  } catch {
    return Response.json(
      { error: { code: "BAD_REQUEST", message: "Request body must be JSON" } },
      { status: 400 },
    );
  }

  let expiresAt: Date | null = null;
  const rawExpiresAt =
    typeof body === "object" && body !== null && "expiresAt" in body
      ? body.expiresAt
      : undefined;
  if (rawExpiresAt !== undefined && rawExpiresAt !== null) {
    const raw = rawExpiresAt;
    if (typeof raw !== "string") {
      return Response.json(
        { error: { code: "BAD_REQUEST", message: "expiresAt must be an ISO timestamp string" } },
        { status: 400 },
      );
    }
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) {
      return Response.json(
        { error: { code: "BAD_REQUEST", message: "expiresAt must be an ISO timestamp string" } },
        { status: 400 },
      );
    }
    if (parsed.getTime() <= Date.now()) {
      return Response.json(
        { error: { code: "BAD_REQUEST", message: "expiresAt must be in the future" } },
        { status: 400 },
      );
    }
    expiresAt = parsed;
  }

  const link = await ShareLink.create({
    linkToken: c32hex(),
    artifactId,
    userId: token.userId,
    expiresAt,
  });
  recordEvent({ type: "share_created", userId: token.userId, data: { linkId: link.linkId, artifactId } });
  return Response.json({ shareLink: serializeShareLink(link) }, { status: 201 });
});

api.get("/v1/artifacts/:artifactId/raw", async (c) => {
  const blocked = limitOr429(c, "read", LINK_READ_RATE_LIMIT_PER_MIN);
  if (blocked) return blocked;
  const artifact = await loadOwnArtifact(c.var.token!.userId, c.req.param("artifactId"));
  if (!artifact) {
    return Response.json(
      { error: { code: "NOT_FOUND", message: "Artifact not found" } },
      { status: 404 },
    );
  }
  const stream = await getStorage().getStream(artifact.storageKey);
  return new Response(stream, {
    headers: shareHeaders(artifact.contentType, artifact.filename),
  });
});

// ---- shares ----

api.get("/v1/share", async (c) => {
  const blocked = limitOr429(c, "read", LINK_READ_RATE_LIMIT_PER_MIN);
  if (blocked) return blocked;
  const links = await ShareLink.find({ userId: c.var.token!.userId }).sort({ createdAt: -1 });
  return Response.json({ items: links.map(serializeShareLink) });
});

api.delete("/v1/share/:linkId", async (c) => {
  const blocked = limitOr429(c, "write", LINK_WRITE_RATE_LIMIT_PER_MIN);
  if (blocked) return blocked;
  const userId = c.var.token!.userId;
  const link = await ShareLink.findOne({ linkId: c.req.param("linkId"), userId });
  if (!link) {
    return Response.json(
      { error: { code: "NOT_FOUND", message: "Share link not found" } },
      { status: 404 },
    );
  }
  if (link.revokedAt === null) {
    link.revokedAt = new Date();
    await link.save();
    recordEvent({ type: "share_revoked", userId, data: { linkId: link.linkId } });
  }
  return new Response(null, { status: 204 });
});

// ---- uploads (presigned B2 flow) ----

api.post("/v1/uploads/presign", async (c) => {
  const blocked = limitOr429(c, "create", CREATE_RATE_LIMIT_PER_MIN);
  if (blocked) return blocked;

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return Response.json(
      { error: { code: "BAD_REQUEST", message: "Request body must be JSON" } },
      { status: 400 },
    );
  }
  if (typeof body !== "object" || body === null) {
    return Response.json(
      { error: { code: "BAD_REQUEST", message: "filename is required" } },
      { status: 400 },
    );
  }
  const filename = "filename" in body ? body.filename : undefined;
  const contentType = "contentType" in body ? body.contentType : undefined;
  const size = "size" in body ? body.size : undefined;
  if (typeof filename !== "string" || filename === "") {
    return Response.json(
      { error: { code: "BAD_REQUEST", message: "filename is required" } },
      { status: 400 },
    );
  }
  if (typeof contentType !== "string" || !isRenderable(contentType)) {
    return Response.json(
      {
        error: {
          code: "UNSUPPORTED_FORMAT",
          message: `contentType "${String(contentType)}" is not renderable`,
        },
      },
      { status: 422 },
    );
  }
  if (typeof size !== "number") {
    return Response.json(
      { error: { code: "BAD_REQUEST", message: "size must be a number" } },
      { status: 400 },
    );
  }
  const format = checkUploadFormat(filename, size);
  if (!format.ok) {
    return Response.json(
      { error: { code: format.code, message: format.message } },
      { status: format.status },
    );
  }
  const token = c.var.token!;
  const quota = await checkQuota(token.userId, size);
  if (!quota.ok) {
    return Response.json(
      { error: { code: quota.code, message: quota.message } },
      { status: quota.status },
    );
  }

  const artifactId = newId("art_");
  const key = artifactKey(artifactId, filename);
  try {
    const uploadUrl = (await getStorage().presignPut(key, contentType)).url;
    return Response.json({ uploadUrl, key, contentType }, { status: 201 });
  } catch (err: unknown) {
    console.error(
      "presign: storage driver rejected presignPut:",
      err instanceof Error ? err.message : err,
    );
    return Response.json(
      {
        error: {
          code: "PRESIGN_UNAVAILABLE",
          message: "Direct upload is not available on this storage driver",
        },
      },
      { status: 501 },
    );
  }
});

api.post("/v1/uploads/complete", async (c) => {
  const blocked = limitOr429(c, "create", CREATE_RATE_LIMIT_PER_MIN);
  if (blocked) return blocked;

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return Response.json(
      { error: { code: "BAD_REQUEST", message: "Request body must be JSON" } },
      { status: 400 },
    );
  }
  if (typeof body !== "object" || body === null) {
    return Response.json(
      { error: { code: "BAD_REQUEST", message: "key and filename are required" } },
      { status: 400 },
    );
  }
  const key = "key" in body ? body.key : undefined;
  const filename = "filename" in body ? body.filename : undefined;
  if (typeof key !== "string" || typeof filename !== "string" || filename === "") {
    return Response.json(
      { error: { code: "BAD_REQUEST", message: "key and filename are required" } },
      { status: 400 },
    );
  }
  const match = UPLOAD_KEY_PATTERN.exec(key);
  if (!match) {
    return Response.json(
      { error: { code: "BAD_REQUEST", message: "Invalid upload key" } },
      { status: 400 },
    );
  }
  const contentType = mimeForFilename(filename);
  if (contentType === null) {
    return Response.json(
      {
        error: {
          code: "UNSUPPORTED_FORMAT",
          message: `Unsupported file extension for "${filename}". Use a renderable format.`,
        },
      },
      { status: 422 },
    );
  }

  const head = await getStorage().head(key);
  if (!head) {
    return Response.json(
      { error: { code: "KEY_NOT_UPLOADED", message: "No object exists at this key yet" } },
      { status: 400 },
    );
  }
  const max = maxArtifactBytes();
  if (head.size > max) {
    return Response.json(
      { error: { code: "FILE_TOO_LARGE", message: `Uploaded object is ${head.size} bytes; the limit is ${max}` } },
      { status: 413 },
    );
  }
  const token = c.var.token!;
  const quota = await checkQuota(token.userId, head.size);
  if (!quota.ok) {
    return Response.json(
      { error: { code: quota.code, message: quota.message } },
      { status: quota.status },
    );
  }
  const contentMatch = contentMatchesFormat(await readStoredHead(key, 64), contentType);
  if (contentMatch === false) {
    const extension = filename.slice(filename.lastIndexOf(".") + 1) || "file";
    return Response.json(
      {
        error: {
          code: "UNSUPPORTED_FORMAT",
          message: `Uploaded content does not look like a valid ${extension} file.`,
        },
      },
      { status: 422 },
    );
  }

  const artifactId = match[1];
  const now = new Date();
  const artifact = await Artifact.create({
    artifactId,
    userId: token.userId,
    filename,
    contentType,
    size: head.size,
    storageKey: key,
    createdAt: now,
    updatedAt: now,
  });
  recordEvent({
    type: "artifact_uploaded",
    userId: token.userId,
    data: { artifactId, filename, size: head.size, via: "presign" },
  });
  return Response.json({ artifact: serializeArtifact(artifact) }, { status: 201 });
});

// ---- me ----

api.get("/v1/me", async (c) => {
  const blocked = limitOr429(c, "read", LINK_READ_RATE_LIMIT_PER_MIN);
  if (blocked) return blocked;
  const user = await User.findOne({ _id: c.var.token!.userId });
  if (!user) {
    return Response.json(
      { error: { code: "UNAUTHORIZED", message: "User for this API key no longer exists" } },
      { status: 401 },
    );
  }
  return Response.json({
    userId: String(user._id),
    email: user.email,
    name: user.name ?? "",
  });
});

// ---- public raw viewer delivery ----

api.get("/a/:token/raw", async (c) => {
  await connectDb();
  const link = await ShareLink.findOne({ linkToken: c.req.param("token") });
  if (!link || !isShareLinkLive(link)) {
    return Response.json(
      { error: { code: "NOT_FOUND", message: "This link does not exist or is no longer available" } },
      { status: 404 },
    );
  }
  const artifact = await Artifact.findOne({ artifactId: link.artifactId });
  if (!artifact) {
    return Response.json(
      { error: { code: "NOT_FOUND", message: "This link does not exist or is no longer available" } },
      { status: 404 },
    );
  }

  const disposition = new URL(c.req.raw.url).searchParams.get("dl") === "1" ? "attachment" : "inline";
  const headers = shareHeaders(artifact.contentType, artifact.filename, disposition);
  const size = artifact.size;
  const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(c.req.raw.headers.get("range") ?? "");
  if (rangeMatch && (rangeMatch[1] !== "" || rangeMatch[2] !== "")) {
    let start = rangeMatch[1] === "" ? null : Number.parseInt(rangeMatch[1], 10);
    let end = rangeMatch[2] === "" ? null : Number.parseInt(rangeMatch[2], 10);
    if (start === null) {
      const suffix = end ?? 0;
      if (suffix === 0) {
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${size}` },
        });
      }
      start = Math.max(0, size - suffix);
      end = size - 1;
    } else {
      end = end === null ? size - 1 : Math.min(end, size - 1);
    }
    if (start >= size || (end ?? 0) < start) {
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${size}` },
      });
    }
    const body = await getStorage().getRange(artifact.storageKey, start, end ?? size - 1);
    if (body) {
      headers.set("Content-Range", `bytes ${start}-${end ?? size - 1}/${size}`);
      headers.set("Content-Length", String((end ?? size - 1) - start + 1));
      return new Response(body, { status: 206, headers });
    }
  }

  const stream = await getStorage().getStream(artifact.storageKey);
  headers.set("Content-Length", String(size));
  return new Response(stream, { headers });
});

// ---- stateless MCP (JSON mode) ----
api.post("/api/mcp", async (c) => {
  const token = await requireToken(c.req.raw);
  if (!token) {
    return Response.json(
      { error: { code: "UNAUTHORIZED", message: "A valid Postdrop API key is required" } },
      { status: 401 },
    );
  }
  return MCP_POST(c.req.raw, { params: Promise.resolve({}) });
});

api.all("/api/mcp", async (c) => {
  const method = c.req.method;
  const ctx = { params: Promise.resolve({}) };
  if (method === "GET") return MCP_GET(c.req.raw, ctx);
  if (method === "DELETE") return MCP_DELETE(c.req.raw, ctx);
  return Response.json(
    { error: { code: "METHOD_NOT_ALLOWED", message: `${method} is not supported in stateless mode` } },
    { status: 405 },
  );
});

// ---- Next-origin proxy for remaining routes ----
// The React dashboard, viewer pages (/a/<token>, /s/*), marketing and auth
// still use Next. The parity server proxies those
// routes to the Next side-port so the unchanged acceptance suite (which uses a
// single BASE) covers both runtimes exactly as Traefik will in production.
const NEXT_ORIGIN = process.env.NEXT_INTERNAL_ORIGIN ?? "http://localhost:3011";

api.all("*", async (c) => {
  const incoming = new URL(c.req.raw.url);
  const target = NEXT_ORIGIN + incoming.pathname + incoming.search;
  const headers = new Headers(c.req.raw.headers);
  headers.delete("connection");
  headers.set("host", new URL(NEXT_ORIGIN).host);
  try {
    const hasBody = !["GET", "HEAD"].includes(c.req.raw.method);
    const proxied = await fetch(target, {
      method: c.req.raw.method,
      headers,
      body: hasBody ? c.req.raw.body : undefined,
      ...(hasBody ? { duplex: "half" } : {}),
    } as RequestInit);
    const out = new Response(proxied.body, proxied);
    return out;
  } catch (err) {
    console.log("proxy error:", target, err instanceof Error ? err.message : err);
    return Response.json({ error: { code: "PROXY_ERROR" } }, { status: 502 });
  }
});

api.onError((err, c) => {
  console.log("api onError:", c.req.raw.url, err instanceof Error ? err.stack : String(err));
  return c.json({ error: { code: "INTERNAL_ERROR", message: "Internal server error" } }, 500);
});

export default api;
export type ApiType = typeof api;
