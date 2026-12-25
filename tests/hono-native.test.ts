import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { closeDb, collection, connectDb, info, RUN, seedUser } from "./helpers";

process.env.MONGODB_URI = info.mongoUri;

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
