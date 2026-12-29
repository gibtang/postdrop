import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { closeDb, connectDb, info, RUN, seedUser } from "./helpers";

process.env.MONGODB_URI = info.mongoUri;

// The direct Hono app owns its Mongo client; set its test URI before loading it.
const { default: api } = await import("../apps/web/server/api");

let user: Awaited<ReturnType<typeof seedUser>>;

beforeAll(async () => {
  await connectDb();
  user = await seedUser(`hono-native-${RUN}@postdrop.test`, "Native Hono");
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
