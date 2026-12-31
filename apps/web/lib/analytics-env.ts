/**
 * Loud visibility for missing analytics env (issue #47).
 *
 * The analytics identifiers are read at render time (layout.tsx). When the
 * value is absent, pages render analytics-less — previously with no warning
 * anywhere, which is how prod shipped a GA-less prerendered homepage on
 * 2026-12-30. Surfaces every missing value so callers can log it loudly at
 * startup or build time instead of failing silently.
 */

export interface AnalyticsEnvIssue {
  envVar: string;
  impact: string;
}

/** Pure: returns one entry per missing analytics env var. */
export function checkAnalyticsEnv(
  env: Record<string, string | undefined>,
): AnalyticsEnvIssue[] {
  const issues: AnalyticsEnvIssue[] = [];
  if (!env.GA_MEASUREMENT_ID) {
    issues.push({
      envVar: "GA_MEASUREMENT_ID",
      impact: "GA4 pageviews are disabled",
    });
  }
  if (!env.NEXT_PUBLIC_POSTHOG_KEY) {
    issues.push({
      envVar: "NEXT_PUBLIC_POSTHOG_KEY",
      impact: "PostHog product analytics are disabled",
    });
  }
  return issues;
}
