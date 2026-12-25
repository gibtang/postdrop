import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Artifact } from "../apps/web/lib/models";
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
});
