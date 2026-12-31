// `withSentryConfig` lives on the config subpath in this SDK version — the
// package root no longer exports it (named import from the root fails at
// config load, breaking both `next build` and the acceptance suite's
// `next start`).
import { withSentryConfig } from "@sentry/nextjs/config";

// Analytics identifiers are read at render time (apps/web/app/layout.tsx). A
// build without them still ships — pages re-render with runtime env on their
// next ISR revalidation — but say it loudly so deploys notice (issue #47).
// Build phase only: `next start` re-evaluates this config and the startup
// check in instrumentation.ts already logs there with runtime wording.
// argv check because `next build` loads this config before NEXT_PHASE is set.
const invokedForBuild =
  process.argv[2] === "build" || process.env.NEXT_PHASE === "phase-production-build";
if (invokedForBuild) {
  for (const [name, impact] of [
    ["GA_MEASUREMENT_ID", "GA4 pageviews"],
    ["NEXT_PUBLIC_POSTHOG_KEY", "PostHog product analytics"],
  ]) {
    if (!process.env[name]) {
      console.warn(
        `[postdrop:analytics] ${name} is not set at build time — ${impact} will be absent from ` +
          "prerendered HTML until the first runtime revalidation (300s). " +
          "Production deploys should pass analytics vars as build args (scripts/deploy-vps.sh).",
      );
    }
  }
}

/** @type {import('next').NextConfig} */
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
];

const nextConfig = {
  output: "standalone",
  experimental: {
    serverActions: { bodySizeLimit: "10mb" },
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  async redirects() {
    return [
      // The pre-pivot product served link pages under /l; the pivot moved
      // viewers to /a/[token] and /l now 404s (GSC issue: flagged /l/).
      // Retire the whole subtree with a permanent redirect to the homepage.
      { source: "/l", destination: "/", permanent: true },
      { source: "/l/:path*", destination: "/", permanent: true },
    ];
  },
};

// Tolerates missing env at build time: no SENTRY_AUTH_TOKEN in CI, so source
// map upload stays disabled; runtime error capture works via the DSN alone.
export default withSentryConfig(nextConfig, {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  silent: !process.env.CI,
  sourcemaps: {
    disable: true,
  },
});
