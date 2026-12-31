import { describe, expect, it } from "vitest";
import { checkAnalyticsEnv } from "../../apps/web/lib/analytics-env";

describe("checkAnalyticsEnv", () => {
  it("flags both missing vars with their impact", () => {
    expect(checkAnalyticsEnv({})).toEqual([
      { envVar: "GA_MEASUREMENT_ID", impact: "GA4 pageviews are disabled" },
      { envVar: "NEXT_PUBLIC_POSTHOG_KEY", impact: "PostHog product analytics are disabled" },
    ]);
  });

  it("flags each var independently", () => {
    expect(checkAnalyticsEnv({ GA_MEASUREMENT_ID: "G-TEST" })).toEqual([
      { envVar: "NEXT_PUBLIC_POSTHOG_KEY", impact: "PostHog product analytics are disabled" },
    ]);
    expect(checkAnalyticsEnv({ NEXT_PUBLIC_POSTHOG_KEY: "phc_test" })).toEqual([
      { envVar: "GA_MEASUREMENT_ID", impact: "GA4 pageviews are disabled" },
    ]);
  });

  it("is quiet when both are set", () => {
    expect(
      checkAnalyticsEnv({ GA_MEASUREMENT_ID: "G-TEST", NEXT_PUBLIC_POSTHOG_KEY: "phc_test" }),
    ).toEqual([]);
  });

  it("treats empty-string values as missing", () => {
    expect(checkAnalyticsEnv({ GA_MEASUREMENT_ID: "", NEXT_PUBLIC_POSTHOG_KEY: "" })).toHaveLength(
      2,
    );
  });
});
