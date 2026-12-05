import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  notifyNewRegistration,
  notifyNewRegistrationAfter,
  registrationAlertsEnabled,
} from "@/lib/registration-notify";

const TOKEN = "test-bot-token";
const CHAT_ID = "12345";

type FetchCall = { url: string; init: RequestInit };

const calls: FetchCall[] = [];

function stubFetch(impl?: (url: string, init: RequestInit) => Response | Promise<Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}): Promise<Response> => {
      const call = { url, init };
      calls.push(call);
      if (impl) return impl(url, init);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }),
  );
}

beforeEach(() => {
  calls.length = 0;
  process.env.TELEGRAM_BOT_TOKEN = TOKEN;
  process.env.TELEGRAM_CHAT_ID = CHAT_ID;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("registration-notify", () => {
  test("disabled without env vars", () => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    expect(registrationAlertsEnabled()).toBe(false);
    stubFetch();
    return expect(notifyNewRegistration({ email: "a@b.test" })).resolves.toBeUndefined().then(() => {
      expect(calls).toHaveLength(0);
    });
  });

  test("sends message to Telegram with URL and payload", async () => {
    stubFetch();
    await notifyNewRegistration({ email: "new@user.test", provider: "password" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.chat_id).toBe(CHAT_ID);
    expect(body.text).toContain("new user: new@user.test");
    expect(body.text).toContain("(password)");
  });

  test("skips the internal test account", async () => {
    stubFetch();
    await notifyNewRegistration({ email: "GibTang@gmail.com" });
    expect(calls).toHaveLength(0);
  });

  test("signup is unaffected when Telegram fails or rejects", async () => {
    stubFetch(() => new Response("boom", { status: 500 }));
    await expect(notifyNewRegistration({ email: "a@b.test" })).resolves.toBeUndefined();

    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
    await expect(notifyNewRegistration({ email: "a@b.test" })).resolves.toBeUndefined();

    // fire-and-forget wrapper must not throw synchronously either
    expect(() =>
      notifyNewRegistrationAfter({ email: "a@b.test" }),
    ).not.toThrow();
    // settle the swallowed rejection via microtasks, no real timer needed
    await Promise.resolve();
    await Promise.resolve();
  });
});
