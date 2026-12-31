/**
 * Hono API + stateless MCP for Postdrop.
 *
 * Native Hono routes and temporary delegates to the incumbent Next handlers
 * share the existing Mongo/storage services and response contracts. The
 * dashboard remains on Next while API routes move across in parity-tested
 * slices; the Hono Node service is the VPS primary.
 */
import { Hono } from "hono";
import { getToken } from "next-auth/jwt";

import { requireToken } from "@/lib/token-auth";
import { connectDb } from "@/lib/db";
import { Artifact, ShareLink, Token, User, type TokenDoc } from "@/lib/models";
import { c32hex } from "@/lib/ids";
import {
  apiError,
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
import { newId, newToken } from "@/lib/ids";
import { createPaste, fetchAndBurnPaste, MAX_CIPHERTEXT_BYTES, MAX_FILE_BYTES } from "@/lib/pastes";
import { sha256Hex } from "@/lib/crypto";
import { handleMcpPost } from "@/lib/mcp-server";
import { notifyErrorAfter } from "@/lib/error-notify";

type Vars = { token?: TokenDoc; userId?: string };

const UPLOAD_KEY_PATTERN = /^artifacts\/(art_[0-9a-f]{32})\/([A-Za-z0-9._-]{1,200})$/;
function hasSameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

async function sessionUserId(request: Request): Promise<string | null> {
  const secret = process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("AUTH_SECRET is required for session-authenticated Hono routes");

  // Auth.js v5 uses one of these default cookie names depending on HTTPS.
  // Pass only cookies: Next's auth() does not treat Authorization as a session.
  const req = {
    headers: new Headers({ cookie: request.headers.get("cookie") ?? "" }),
  };
  const token =
    (await getToken({ req, secret, secureCookie: true })) ??
    (await getToken({ req, secret, secureCookie: false }));
  return typeof token?.sub === "string" ? token.sub : null;
}
const PASTE_WINDOW_MS = 10 * 60 * 1000;
const PASTE_WINDOW_LIMIT = 10;
const recentPasteCreates = new Map<string, number[]>();

function pasteRateLimited(ip: string): boolean {
  const now = Date.now();
  const hits = (recentPasteCreates.get(ip) ?? []).filter((time) => now - time < PASTE_WINDOW_MS);
  if (hits.length >= PASTE_WINDOW_LIMIT) return true;
  hits.push(now);
  recentPasteCreates.set(ip, hits);
  if (recentPasteCreates.size > 5000) {
    for (const [key, times] of recentPasteCreates) {
      if (times.every((time) => now - time >= PASTE_WINDOW_MS)) recentPasteCreates.delete(key);
    }
  }
  return false;
}

function pasteClientIp(request: Request): string {
  return (
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip") ||
    "unknown"
  );
}

function sanitizePasteFilename(raw: string): string {
  const base = raw.split(/[/\\]/).pop() ?? "";
  const clean = base.replace(/[\u0000-\u001f<>:"|?*]/g, "").trim();
  return (clean || "file").slice(0, 200);
}

function decodePasteBase64(value: unknown): Buffer | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_CIPHERTEXT_BYTES * 2) {
    return null;
  }
  try {
    const bytes = Buffer.from(value, "base64");
    if (bytes.length === 0 || bytes.length > MAX_CIPHERTEXT_BYTES) return null;
    return bytes;
  } catch {
    return null;
  }
}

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

async function artifactContentResponse(
  request: Request,
  artifact: { storageKey: string; contentType: string; filename: string; size: number },
): Promise<Response> {
  const disposition = new URL(request.url).searchParams.get("dl") === "1" ? "attachment" : "inline";
  const headers = shareHeaders(artifact.contentType, artifact.filename, disposition);
  const size = artifact.size;
  const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") ?? "");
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
}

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

  return artifactContentResponse(c.req.raw, artifact);
});

// ---- session-authenticated private artifact content ----

api.get("/api/artifacts/:artifactId/content", async (c) => {
  const req = c.req.raw;
  try {
    const userId = await sessionUserId(req);
    if (!userId) return new Response("Unauthorized", { status: 401 });

    await connectDb();
    const artifact = await Artifact.findOne({
      artifactId: c.req.param("artifactId"),
      userId,
    });
    if (!artifact) return new Response("Not found", { status: 404 });

    return artifactContentResponse(req, artifact);
  } catch (error) {
    notifyErrorAfter({
      error,
      source: "api/artifacts/[artifactId]/content",
      status: 500,
      details: { path: new URL(req.url).pathname, method: req.method },
    });
    return apiError(500, "INTERNAL_ERROR");
  }
});

// ---- session-authenticated dashboard token actions ----

api.post("/api/dashboard/tokens", async (c) => {
  const req = c.req.raw;
  try {
    if (!hasSameOrigin(req)) {
      return Response.json({ ok: false, error: "Invalid request origin." }, { status: 403 });
    }
    const userId = await sessionUserId(req);
    if (!userId) return Response.json({ ok: false, error: "You must be signed in." }, { status: 401 });

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return Response.json({ ok: false, error: "Token name is required." });
    }
    const name =
      typeof body === "object" && body !== null && !Array.isArray(body) && "name" in body
        ? body.name
        : undefined;
    if (typeof name !== "string" || name.trim() === "") {
      return Response.json({ ok: false, error: "Token name is required." });
    }

    await connectDb();
    const { token, tokenHash, tokenPrefix } = newToken();
    const doc = await Token.create({
      userId,
      name: name.trim(),
      keyHash: tokenHash,
      keyPrefix: tokenPrefix,
    });
    recordEvent({ type: "token_created", userId, data: { tokenId: doc.tokenId } });
    return Response.json({
      ok: true,
      created: {
        tokenId: doc.tokenId,
        name: doc.name,
        keyPrefix: doc.keyPrefix,
        createdAt: doc.createdAt.toISOString(),
        token,
      },
    });
  } catch (error) {
    notifyErrorAfter({
      error,
      source: "api/dashboard/tokens",
      status: 500,
      details: { path: new URL(req.url).pathname, method: req.method },
    });
    return Response.json({ ok: false, error: "Token creation failed. Please try again." }, { status: 500 });
  }
});

api.delete("/api/dashboard/tokens/:tokenId", async (c) => {
  const req = c.req.raw;
  try {
    if (!hasSameOrigin(req)) {
      return Response.json({ ok: false, error: "Invalid request origin." }, { status: 403 });
    }
    const userId = await sessionUserId(req);
    if (!userId) return Response.json({ ok: false, error: "You must be signed in." }, { status: 401 });

    await connectDb();
    const doc = await Token.findOne({ tokenId: c.req.param("tokenId"), userId });
    if (!doc) return Response.json({ ok: false, error: "Token not found." });
    if (doc.revokedAt === null) {
      doc.revokedAt = new Date();
      await doc.save();
    }
    return Response.json({ ok: true, revoked: true });
  } catch (error) {
    notifyErrorAfter({
      error,
      source: "api/dashboard/tokens",
      status: 500,
      details: { path: new URL(req.url).pathname, method: req.method },
    });
    return Response.json({ ok: false, error: "Token revocation failed. Please try again." }, { status: 500 });
  }
});

// ---- one-time paste API ----

api.post("/api/pastes", async (c) => {
  const req = c.req.raw;
  if (pasteRateLimited(pasteClientIp(req))) {
    return apiError(429, "RATE_LIMITED", "Too many secrets created. Try again later.");
  }

  try {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return apiError(400, "BAD_JSON");
    }
    const fields: Record<string, unknown> =
      typeof body === "object" && body !== null && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const field = (name: string): unknown => fields[name];

    const rawKind = field("kind");
    const kind = rawKind === "file" ? "file" : rawKind === "text" ? "text" : null;
    if (!kind) return apiError(400, "BAD_KIND", "kind must be 'text' or 'file'");

    const ciphertext = decodePasteBase64(field("ciphertext"));
    if (!ciphertext) {
      return apiError(
        400,
        "BAD_CIPHERTEXT",
        `ciphertext must be base64, 1–${MAX_CIPHERTEXT_BYTES} bytes`,
      );
    }

    const iv = field("iv");
    if (typeof iv !== "string" || iv.length === 0 || iv.length > 64) {
      return apiError(400, "BAD_IV");
    }

    const ttlHours = field("ttlHours");
    if (
      typeof ttlHours !== "number" ||
      !Number.isInteger(ttlHours) ||
      ttlHours < 1 ||
      ttlHours > 720
    ) {
      return apiError(400, "BAD_TTL", "ttlHours must be an integer between 1 and 720");
    }

    let filename: string | null = null;
    let mimeType: string | null = null;
    let sizeBytes: number;
    if (kind === "file") {
      const rawFilename = field("filename");
      if (typeof rawFilename !== "string" || rawFilename.trim().length === 0) {
        return apiError(400, "BAD_FILENAME", "filename is required for file secrets");
      }
      filename = sanitizePasteFilename(rawFilename);
      const rawMimeType = field("mimeType");
      mimeType = typeof rawMimeType === "string" ? rawMimeType.slice(0, 100) : null;
      const rawSize = field("sizeBytes");
      sizeBytes =
        typeof rawSize === "number" && Number.isInteger(rawSize) && rawSize > 0
          ? Math.min(rawSize, MAX_FILE_BYTES)
          : ciphertext.length;
    } else {
      sizeBytes = Math.max(0, ciphertext.length - 16);
    }

    await connectDb();
    const created = await createPaste({
      kind,
      iv,
      ciphertext,
      ttlHours,
      filename,
      mimeType,
      sizeBytes,
    });
    return Response.json({ token: created.token, expiresAt: created.expiresAt.toISOString() });
  } catch (error) {
    notifyErrorAfter({
      error,
      source: "api/pastes",
      status: 500,
      details: { path: new URL(req.url).pathname, method: req.method },
    });
    return apiError(500, "INTERNAL_ERROR");
  }
});

api.get("/api/pastes/:token", async (c) => {
  const req = c.req.raw;
  const token = c.req.param("token");
  if (!/^[0-9a-f]{64}$/.test(token)) return apiError(404, "NOT_FOUND");

  try {
    await connectDb();
    const result = await fetchAndBurnPaste(sha256Hex(token));
    if (result.outcome === "missing") return apiError(404, "NOT_FOUND");
    if (result.outcome !== "content") {
      return Response.json({ gone: true, reason: result.outcome }, { status: 410 });
    }
    return Response.json({
      kind: result.paste.kind,
      filename: result.paste.filename,
      mimeType: result.paste.mimeType,
      sizeBytes: result.paste.sizeBytes,
      iv: result.paste.iv,
      ciphertext: result.paste.ciphertextB64,
      expiresAt: result.paste.expiresAt,
    });
  } catch (error) {
    notifyErrorAfter({
      error,
      source: "api/pastes/[token]",
      status: 500,
      details: { path: new URL(req.url).pathname, method: req.method },
    });
    return apiError(500, "INTERNAL_ERROR");
  }
});

// ---- stateless MCP (JSON mode) ----
api.post("/api/mcp", async (c) => {
  const req = c.req.raw;
  try {
    await connectDb();
    const token = await requireToken(req);
    if (!token) {
      return Response.json(
        { error: { code: "UNAUTHORIZED", message: "A valid Postdrop API key is required" } },
        { status: 401 },
      );
    }
    return await handleMcpPost(req, token.userId);
  } catch (error) {
    notifyErrorAfter({
      error,
      source: "api/mcp",
      status: 500,
      details: { path: new URL(req.url).pathname, method: req.method },
    });
    return Response.json({ error: { code: "INTERNAL_ERROR" } }, { status: 500 });
  }
});

api.all("/api/mcp", (c) =>
  Response.json(
    {
      error: {
        code: "METHOD_NOT_ALLOWED",
        message: `${c.req.method} is not supported in stateless mode`,
      },
    },
    { status: 405 },
  ),
);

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
    // undici's fetch already decoded the upstream body but keeps the original
    // content-encoding/content-length headers; forwarding them makes every
    // gzip-capable client fail with "incorrect header check" (issue #47 CI).
    const outHeaders = new Headers(proxied.headers);
    outHeaders.delete("content-encoding");
    outHeaders.delete("content-length");
    const out = new Response(proxied.body, {
      status: proxied.status,
      statusText: proxied.statusText,
      headers: outHeaders,
    });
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
