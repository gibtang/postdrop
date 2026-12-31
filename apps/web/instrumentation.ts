import { createReporter } from "@simple-alerts/nextjs";
// Static import: pure module, safe in both node and edge runtimes (unlike the
// sentry configs below, which are runtime-conditional).
import { checkAnalyticsEnv } from "./lib/analytics-env";

// Simple Alerts server-error reporter: no-op unless ALERTS_* env vars set.
const alertsOnRequestError =
  process.env.ALERTS_ENDPOINT && process.env.ALERTS_PROJECT_KEY
    ? createReporter({
        endpoint: process.env.ALERTS_ENDPOINT,
        projectKey: process.env.ALERTS_PROJECT_KEY,
      }).onRequestError
    : async () => {};

// Next.js instrumentation hook (App Router): wires the Sentry server/edge
// SDKs, captures every unhandled server error via onRequestError, and pages
// via Telegram for 5xx-class failures.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("./sentry.server.config");
    // In-process 5-min sweeper (VPS path). Workers runs it via cron instead;
    // set SWEEPER_DISABLED=1 there.
    const { startSweeper } = await import("./lib/sweeper");
    startSweeper();
    // Missing analytics env must be loud, never silent (issue #47). Pages
    // re-render with runtime env on their next revalidation, but only if the
    // running server actually carries the values.
    if (process.env.NODE_ENV === "production") {
      for (const issue of checkAnalyticsEnv(process.env)) {
        console.error(
          `[postdrop:analytics] ${issue.envVar} is not set — ${issue.impact}. ` +
            "Set it in the deploy environment (see .env.example); prerendered pages pick it up on their next revalidation.",
        );
      }
    }
  }
  if (process.env.NEXT_RUNTIME === "edge") {
    await import("./sentry.edge.config");
  }
}

export async function onRequestError(
  ...args: Parameters<typeof import("@sentry/nextjs").captureRequestError>
) {
  const [error, request] = args;

  await Promise.allSettled([
    (async () => {
      const { captureRequestError } = await import("@sentry/nextjs");
      captureRequestError(...args);

      const { notifyErrorAfter } = await import("./lib/error-notify");
      notifyErrorAfter({
        error,
        source: "server/request",
        status: 500,
        details: {
          path: "path" in request ? String(request.path) : undefined,
          method: "method" in request ? String(request.method) : undefined,
        },
      });
    })(),
    (async () => {
      await alertsOnRequestError(...args);
    })(),
  ]);
}
