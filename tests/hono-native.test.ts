import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { encode } from "../apps/web/node_modules/next-auth/jwt.js";
import { Artifact, Token } from "../apps/web/lib/models";
import { getStorage } from "../apps/web/lib/storage";
import {
  closeDb,
  collection,
  connectDb,
  info,
  PNG_BYTES,
  RUN,
  seedUser,
} from "./helpers";

process.env.MONGODB_URI = info.mongoUri;
process.env.STORAGE_DRIVER = "disk";
process.env.DISK_STORAGE_PATH = info.storagePath;
process.env.MAX_ARTIFACT_BYTES = String(info.maxArtifactBytes);
process.env.QUOTA_BYTES = String(info.quotaBytes);
process.env.BASE_URL = info.baseUrl;
process.env.AUTH_SECRET = "hono-native-session-test-secret";

// The direct Hono app owns its Mongo client; set its test URI before loading it.
const { default: api } = await import("../apps/web/server/api");

let user: Awaited<ReturnType<typeof seedUser>>;
let otherUser: Awaited<ReturnType<typeof seedUser>>;

beforeAll(async () => {
  await connectDb();
  user = await seedUser(`hono-native-${RUN}@postdrop.test`, "Native Hono");
  otherUser = await seedUser(`hono-native-other-${RUN}@postdrop.test`, "Other Hono");
});

afterAll(async () => {
  await closeDb();
});

describe("native Hono identity route", () => {
  test("returns the token owner without proxying through the Next sidecar", async () => {
    const res = await api.request("/v1/me", {
      headers: { authorization: `Bearer ${user.key}` },
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      userId: user.userId,
      email: user.email,
      name: "Native Hono",
    });
  });
});

describe("native Hono share routes", () => {
  test("lists only the owner's links and revokes only an owned link", async () => {
    const linkId = `link-${RUN}`;
    await collection("share_links").insertOne({
      linkId,
      linkToken: `token-${RUN}`,
      artifactId: `artifact-${RUN}`,
      userId: user.userId,
      createdAt: new Date(),
      revokedAt: null,
      expiresAt: null,
      expiredAt: null,
    });

    const list = await api.request("/v1/share", {
      headers: { authorization: `Bearer ${user.key}` },
    });
    expect(list.status).toBe(200);
    expect((await list.json()).items.map((item: { linkId: string }) => item.linkId)).toContain(linkId);

    const foreignList = await api.request("/v1/share", {
      headers: { authorization: `Bearer ${otherUser.key}` },
    });
    expect((await foreignList.json()).items.map((item: { linkId: string }) => item.linkId)).not.toContain(linkId);

    const foreignDelete = await api.request(`/v1/share/${linkId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${otherUser.key}` },
    });
    expect(foreignDelete.status).toBe(404);
    expect((await foreignDelete.json()).error.code).toBe("NOT_FOUND");

    const ownDelete = await api.request(`/v1/share/${linkId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${user.key}` },
    });
    expect(ownDelete.status).toBe(204);

    const afterDelete = await api.request("/v1/share", {
      headers: { authorization: `Bearer ${user.key}` },
    });
    const revoked = (await afterDelete.json()).items.find((item: { linkId: string }) => item.linkId === linkId);
    expect(revoked.revokedAt).toBeTruthy();
  });

  test("creates owner-scoped share links and validates optional expiry", async () => {
    const artifactId = `hono-share-${RUN}`;
    const now = new Date();
    await collection("artifacts").insertOne({
      artifactId,
      userId: otherUser.userId,
      filename: "share.txt",
      contentType: "text/plain",
      size: 1,
      storageKey: `${otherUser.userId}/${artifactId}`,
      createdAt: now,
      updatedAt: now,
    });

    const post = (key: string, body?: string) =>
      api.request(`/v1/artifacts/${artifactId}/share`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body }),
      });

    const foreign = await post(user.key, "{}");
    expect(foreign.status).toBe(404);

    const malformed = await post(otherUser.key, "{");
    expect(malformed.status).toBe(400);
    expect((await malformed.json()).error.message).toBe("Request body must be JSON");

    const nonString = await post(otherUser.key, JSON.stringify({ expiresAt: 123 }));
    expect(nonString.status).toBe(400);

    const invalidDate = await post(otherUser.key, JSON.stringify({ expiresAt: "not-a-date" }));
    expect(invalidDate.status).toBe(400);

    const pastDate = await post(
      otherUser.key,
      JSON.stringify({ expiresAt: new Date(Date.now() - 60_000).toISOString() }),
    );
    expect(pastDate.status).toBe(400);

    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const created = await post(otherUser.key, JSON.stringify({ expiresAt }));
    expect(created.status).toBe(201);
    const link = (await created.json()).shareLink;
    expect(link.linkId).toBeTruthy();
    expect(link.url).toContain("/a/");
    expect(link.expiresAt).toBe(expiresAt);
    const storedLink = await collection("share_links").findOne({ linkId: link.linkId });
    expect(storedLink?.artifactId).toBe(artifactId);
  });
});

describe("native Hono artifact listing", () => {
  test("paginates newest first, scopes by owner, and rejects invalid cursors", async () => {
    const prefix = `artifact-${RUN}`;
    const now = Date.now();
    for (const [suffix, owner, age] of [
      ["old", user.userId, 3000],
      ["middle", user.userId, 2000],
      ["new", user.userId, 1000],
      ["foreign", otherUser.userId, 500],
    ] as const) {
      const createdAt = new Date(now - age);
      await collection("artifacts").insertOne({
        artifactId: `${prefix}-${suffix}`,
        userId: owner,
        filename: `${suffix}.txt`,
        contentType: "text/plain",
        size: 1,
        createdAt,
        updatedAt: createdAt,
      });
    }

    const headers = { authorization: `Bearer ${user.key}` };
    const first = await api.request("/v1/artifacts?limit=2", { headers });
    expect(first.status).toBe(200);
    const firstPage = await first.json();
    expect(firstPage.items.map((item: { artifactId: string }) => item.artifactId)).toEqual([
      `${prefix}-new`,
      `${prefix}-middle`,
    ]);
    expect(firstPage.nextCursor).toEqual(expect.any(String));

    const secondUrl = new URL("http://localhost/v1/artifacts");
    secondUrl.searchParams.set("limit", "2");
    secondUrl.searchParams.set("cursor", firstPage.nextCursor);
    const second = await api.request(secondUrl, { headers });
    expect(second.status).toBe(200);
    const secondPage = await second.json();
    expect(secondPage.items.map((item: { artifactId: string }) => item.artifactId)).toEqual([
      `${prefix}-old`,
    ]);
    expect(secondPage.nextCursor).toBeNull();

    const invalid = await api.request("/v1/artifacts?cursor=invalid", { headers });
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error.code).toBe("BAD_REQUEST");
  });
});

describe("native Hono artifact creation", () => {
  test("stores uploaded bytes and preserves a UTF-8 display name", async () => {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(PNG_BYTES)], { type: "image/png" }), "résumé.png");
    form.append("name", "Café → résumé");

    const res = await api.request("/v1/artifacts", {
      method: "POST",
      headers: { authorization: `Bearer ${user.key}` },
      body: form,
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.artifact.filename).toBe("Café → résumé");
    expect(body.artifact.contentType).toBe("image/png");
    expect(body.artifact.size).toBe(PNG_BYTES.length);
    const storedArtifact = await Artifact.findOne({ artifactId: body.artifact.artifactId });
    expect(storedArtifact).not.toBeNull();
    const storedBytes = Buffer.from(
      await new Response(await getStorage().getStream(storedArtifact!.storageKey)).arrayBuffer(),
    );
    expect(storedBytes).toEqual(PNG_BYTES);
  });

  test("details, edits, and deletes an artifact without the Next sidecar", async () => {
    const createForm = new FormData();
    createForm.append(
      "file",
      new Blob([new Uint8Array(PNG_BYTES)], { type: "image/png" }),
      "initial.png",
    );
    const created = await api.request("/v1/artifacts", {
      method: "POST",
      headers: { authorization: `Bearer ${user.key}` },
      body: createForm,
    });
    expect(created.status).toBe(201);
    const createdBody = await created.json();
    const artifactId = createdBody.artifact.artifactId;

    const detail = await api.request(`/v1/artifacts/${artifactId}`, {
      headers: { authorization: `Bearer ${user.key}` },
    });
    expect(detail.status).toBe(200);
    expect((await detail.json()).shareLinks).toEqual([]);

    const foreignDetail = await api.request(`/v1/artifacts/${artifactId}`, {
      headers: { authorization: `Bearer ${otherUser.key}` },
    });
    expect(foreignDetail.status).toBe(404);

    const replacement = Buffer.from("updated résumé → contents");
    const updateForm = new FormData();
    updateForm.append(
      "file",
      new Blob([new Uint8Array(replacement)], { type: "text/plain" }),
      "updated.txt",
    );
    updateForm.append("name", "Résumé updated.txt");
    const updated = await api.request(`/v1/artifacts/${artifactId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${user.key}` },
      body: updateForm,
    });
    expect(updated.status).toBe(200);
    const updatedBody = await updated.json();
    expect(updatedBody.artifact.filename).toBe("Résumé updated.txt");
    expect(updatedBody.artifact.contentType).toBe("text/plain");
    expect(updatedBody.artifact.size).toBe(replacement.length);

    const storedArtifact = await Artifact.findOne({ artifactId });
    expect(storedArtifact).not.toBeNull();
    const storedBytes = Buffer.from(
      await new Response(await getStorage().getStream(storedArtifact!.storageKey)).arrayBuffer(),
    );
    expect(storedBytes).toEqual(replacement);

    const deleted = await api.request(`/v1/artifacts/${artifactId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${user.key}` },
    });
    expect(deleted.status).toBe(204);
    expect(await getStorage().head(storedArtifact!.storageKey)).toBeNull();

    const missing = await api.request(`/v1/artifacts/${artifactId}`, {
      headers: { authorization: `Bearer ${user.key}` },
    });
    expect(missing.status).toBe(404);
  });

  test("streams exact raw bytes only to the artifact owner", async () => {
    const form = new FormData();
    form.append(
      "file",
      new Blob([new Uint8Array(PNG_BYTES)], { type: "image/png" }),
      "raw résumé.png",
    );
    const created = await api.request("/v1/artifacts", {
      method: "POST",
      headers: { authorization: `Bearer ${otherUser.key}` },
      body: form,
    });
    expect(created.status).toBe(201);
    const artifactId = (await created.json()).artifact.artifactId;

    const raw = await api.request(`/v1/artifacts/${artifactId}/raw`, {
      headers: { authorization: `Bearer ${otherUser.key}` },
    });
    expect(raw.status).toBe(200);
    expect(raw.headers.get("content-type")).toBe("image/png");
    expect(raw.headers.get("content-disposition")).toContain("inline");
    expect(Buffer.from(await raw.arrayBuffer())).toEqual(PNG_BYTES);

    const foreign = await api.request(`/v1/artifacts/${artifactId}/raw`, {
      headers: { authorization: `Bearer ${user.key}` },
    });
    expect(foreign.status).toBe(404);
  });
});

describe("native Hono presigned upload routes", () => {
  test("presign preserves disk-driver unavailability and auth responses", async () => {
    const body = JSON.stringify({
      filename: "preview.png",
      contentType: "image/png",
      size: PNG_BYTES.length,
    });
    const unavailable = await api.request("/v1/uploads/presign", {
      method: "POST",
      headers: {
        authorization: `Bearer ${user.key}`,
        "content-type": "application/json",
      },
      body,
    });
    expect(unavailable.status).toBe(501);
    expect((await unavailable.json()).error.code).toBe("PRESIGN_UNAVAILABLE");

    const unauthenticated = await api.request("/v1/uploads/presign", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(unauthenticated.status).toBe(401);
  });

  test("completes only uploaded, format-matching objects", async () => {
    const artifactId = `art_${"a".repeat(32)}`;
    const key = `artifacts/${artifactId}/upload.png`;
    await getStorage().putStream(
      key,
      new Blob([new Uint8Array(PNG_BYTES)]).stream(),
      { contentType: "image/png", contentLength: PNG_BYTES.length },
    );

    const complete = (uploadKey: string, filename: string) =>
      api.request("/v1/uploads/complete", {
        method: "POST",
        headers: {
          authorization: `Bearer ${user.key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ key: uploadKey, filename }),
      });

    const missing = await complete(`artifacts/art_${"c".repeat(32)}/missing.png`, "missing.png");
    expect(missing.status).toBe(400);
    expect((await missing.json()).error.code).toBe("KEY_NOT_UPLOADED");

    const created = await complete(key, "résumé.png");
    expect(created.status).toBe(201);
    const body = (await created.json()).artifact;
    expect(body.artifactId).toBe(artifactId);
    expect(body.filename).toBe("résumé.png");
    expect(body.contentType).toBe("image/png");
    expect(body.size).toBe(PNG_BYTES.length);

    const invalidId = `art_${"b".repeat(32)}`;
    const invalidKey = `artifacts/${invalidId}/not-a-png.png`;
    const invalidBytes = Buffer.from("not a PNG");
    await getStorage().putStream(
      invalidKey,
      new Blob([new Uint8Array(invalidBytes)]).stream(),
      { contentType: "image/png", contentLength: invalidBytes.length },
    );
    const rejected = await complete(invalidKey, "broken.png");
    expect(rejected.status).toBe(422);
    expect((await rejected.json()).error.code).toBe("UNSUPPORTED_FORMAT");
  });
});

describe("native Hono public raw delivery", () => {
  test("serves shared bytes, download disposition, and single byte ranges", async () => {
    const form = new FormData();
    form.append(
      "file",
      new Blob([new Uint8Array(PNG_BYTES)], { type: "image/png" }),
      "shared résumé.png",
    );
    const created = await api.request("/v1/artifacts", {
      method: "POST",
      headers: { authorization: `Bearer ${user.key}` },
      body: form,
    });
    expect(created.status).toBe(201);
    const artifactId = (await created.json()).artifact.artifactId;

    const share = await api.request(`/v1/artifacts/${artifactId}/share`, {
      method: "POST",
      headers: { authorization: `Bearer ${user.key}` },
    });
    expect(share.status).toBe(201);
    const link = (await share.json()).shareLink;
    const rawPath = `${new URL(link.url).pathname}/raw`;

    const range = await api.request(rawPath, { headers: { range: "bytes=1-3" } });
    expect(range.status).toBe(206);
    expect(range.headers.get("content-range")).toBe(`bytes 1-3/${PNG_BYTES.length}`);
    expect(Buffer.from(await range.arrayBuffer())).toEqual(PNG_BYTES.subarray(1, 4));

    const suffix = await api.request(rawPath, { headers: { range: "bytes=-3" } });
    expect(suffix.status).toBe(206);
    expect(Buffer.from(await suffix.arrayBuffer())).toEqual(PNG_BYTES.subarray(-3));

    const unsatisfiable = await api.request(rawPath, { headers: { range: "bytes=999-" } });
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get("content-range")).toBe(`bytes */${PNG_BYTES.length}`);

    const download = await api.request(`${rawPath}?dl=1`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toContain("attachment");

    const missing = await api.request("/a/not-a-share-token/raw");
    expect(missing.status).toBe(404);
  });
});
describe("native Hono session-authenticated artifact content", () => {
  test("preserves cookie auth, owner scoping, bytes, and download disposition", async () => {
    const form = new FormData();
    form.append(
      "file",
      new Blob([new Uint8Array(PNG_BYTES)], { type: "image/png" }),
      "session résumé.png",
    );
    const created = await api.request("/v1/artifacts", {
      method: "POST",
      headers: { authorization: `Bearer ${user.key}` },
      body: form,
    });
    expect(created.status).toBe(201);
    const { artifactId } = (await created.json()).artifact;

    const unauthenticated = await api.request(`/api/artifacts/${artifactId}/content`);
    expect(unauthenticated.status).toBe(401);

    async function sessionCookie(userId: string, name: string): Promise<string> {
      const value = await encode({
        token: { sub: userId },
        secret: process.env.AUTH_SECRET!,
        salt: name,
      });
      return `${name}=${value}`;
    }

    const session = await sessionCookie(user.userId, "authjs.session-token");
    const bearerOnly = await api.request(`/api/artifacts/${artifactId}/content`, {
      headers: { authorization: `Bearer ${session.slice("authjs.session-token=".length)}` },
    });
    expect(bearerOnly.status).toBe(401);

    for (const cookieName of ["authjs.session-token", "__Secure-authjs.session-token"]) {
      const cookie = await sessionCookie(user.userId, cookieName);
      const response = await api.request(`/api/artifacts/${artifactId}/content`, {
        headers: { cookie },
      });
      expect(response.status).toBe(200);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(PNG_BYTES);
    }

    const range = await api.request(`/api/artifacts/${artifactId}/content`, {
      headers: { cookie: session, range: "bytes=1-3" },
    });
    expect(range.status).toBe(206);
    expect(range.headers.get("content-range")).toBe(`bytes 1-3/${PNG_BYTES.length}`);
    expect(Buffer.from(await range.arrayBuffer())).toEqual(PNG_BYTES.subarray(1, 4));

    const unsatisfiable = await api.request(`/api/artifacts/${artifactId}/content`, {
      headers: { cookie: session, range: "bytes=999-" },
    });
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get("content-range")).toBe(`bytes */${PNG_BYTES.length}`);

    const download = await api.request(`/api/artifacts/${artifactId}/content?dl=1`, {
      headers: { cookie: session },
    });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toContain("attachment");
    expect(download.headers.get("content-disposition")).toContain("session%20r%C3%A9sum%C3%A9.png");

    const foreignCookie = await sessionCookie(otherUser.userId, "authjs.session-token");
    const foreign = await api.request(`/api/artifacts/${artifactId}/content`, {
      headers: { cookie: foreignCookie },
    });
    expect(foreign.status).toBe(404);
  });
});

describe("native Hono dashboard token actions", () => {
  test("creates once-only secrets and revokes only for the owning session", async () => {
    const cookieName = "authjs.session-token";
    const sessionToken = await encode({
      token: { sub: user.userId },
      secret: process.env.AUTH_SECRET!,
      salt: cookieName,
    });
    const cookie = `${cookieName}=${sessionToken}`;
    const body = JSON.stringify({ name: "  dashboard agent  " });

    const blocked = await api.request("https://postdrop.test/api/dashboard/tokens", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body,
    });
    expect(blocked.status).toBe(403);

    const created = await api.request("https://postdrop.test/api/dashboard/tokens", {
      method: "POST",
      headers: {
        cookie,
        origin: "https://postdrop.test",
        "content-type": "application/json",
      },
      body,
    });
    expect(created.status).toBe(200);
    const result = await created.json();
    expect(result.ok).toBe(true);
    expect(result.created.name).toBe("dashboard agent");
    expect(result.created.token).toMatch(/^pd_live_[0-9a-f]{64}$/);
    expect(result.created.tokenId).toMatch(/^tok_[0-9a-f]{32}$/);

    const foreignSession = await encode({
      token: { sub: otherUser.userId },
      secret: process.env.AUTH_SECRET!,
      salt: cookieName,
    });
    const foreign = await api.request(
      `https://postdrop.test/api/dashboard/tokens/${result.created.tokenId}`,
      {
        method: "DELETE",
        headers: {
          cookie: `${cookieName}=${foreignSession}`,
          origin: "https://postdrop.test",
        },
      },
    );
    expect(foreign.status).toBe(200);
    expect((await foreign.json()).error).toBe("Token not found.");

    const revoked = await api.request(
      `https://postdrop.test/api/dashboard/tokens/${result.created.tokenId}`,
      {
        method: "DELETE",
        headers: { cookie, origin: "https://postdrop.test" },
      },
    );
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({ ok: true, revoked: true });
    const stored = await Token.findOne({ tokenId: result.created.tokenId, userId: user.userId });
    expect(stored?.revokedAt).toBeInstanceOf(Date);
  });
});

describe("native Hono one-time paste", () => {
  test("concurrent reads burn the ciphertext exactly once", async () => {
    const ciphertext = Buffer.from("sensitive text").toString("base64");
    const created = await api.request("/api/pastes", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.42" },
      body: JSON.stringify({
        kind: "text",
        iv: "AAAAAAAAAAAAAAAAAAAAAA==",
        ciphertext,
        ttlHours: 24,
      }),
    });
    expect(created.status).toBe(200);
    const { token } = (await created.json()) as { token: string };
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    const [first, second] = await Promise.all([
      api.request(`/api/pastes/${token}`),
      api.request(`/api/pastes/${token}`),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 410]);

    const contentResponse = first.status === 200 ? first : second;
    const goneResponse = first.status === 410 ? first : second;
    expect((await contentResponse.json()).ciphertext).toBe(ciphertext);
    expect((await goneResponse.json()).gone).toBe(true);
  });
});
