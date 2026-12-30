# Restore GA4 on the prerendered homepage

Run this ticket under `/goal`. Skip non-blocking steps that require Gibson's manual action; ping him on Telegram if a manual step blocks completion.

## Observed in production

On Dec 31, 2026 at 07:19 SGT the homepage https://thepostdrop.dev/ loads no Google Analytics at all:

- No `G-M0YZL8SPXX` anywhere in the served HTML.
- None of the 13 JavaScript chunks that page references contains `googletagmanager` or `gtag`.
- In a fresh browser `window.gtag` and `window.dataLayer` are both undefined, and no request to googletagmanager or google-analytics is made. Waiting past load changes nothing, so this is not slow injection.
- `https://thepostdrop.dev/login` is fine: its HTML carries the id, `gtag` is a function, and gtag.js plus a `/g/collect` page_view both fire.
- The homepage responds with `x-nextjs-cache: HIT` and `x-nextjs-prerender: 1`. The check on Dec 30 still found the id in the homepage HTML, so this changed in the last day.

## Likely cause, and what to confirm

`apps/web/app/layout.tsx` emits the tag conditionally:

```
const gaId = process.env.GA_MEASUREMENT_ID;
...
{gaId && (<script dangerouslySetInnerHTML={{ __html: ownerAnalyticsLoaderScript(gaId) }} />)}
```

That value is resolved when the HTML is generated, not in the browser. `/login` renders per request, so it sees the runtime value; `/` is prerendered and served from the ISR cache, so its HTML carries whatever `GA_MEASUREMENT_ID` was at the time that build ran. An empty or missing value renders nothing at all, with no warning.

Confirm before changing anything: whether `GA_MEASUREMENT_ID` is present in the build/prerender environment for the deploy that produced the cached homepage, and whether the cached page predates it being set. Both produce this exact symptom.

## Fix

- Make the prerender and the runtime agree: the value the tag needs must be available at build time, or the tag must be injected in a way that does not depend on prerender-time env.
- Do not let a missing measurement id fail silently. A build-time assertion, or a startup check that logs loudly, should make an absent `GA_MEASUREMENT_ID` visible instead of shipping pages without analytics.
- Revalidate the homepage cache after the fix so the cached HTML is regenerated.
- Preserve the owner opt-out behaviour: `ownerAnalyticsLoaderScript` must still suppress every GA request for an opted-out visit.

## Verification

1. Fetch the homepage HTML and confirm the owner loader script and `G-M0YZL8SPXX` are present in the response itself, not only after client-side work.
2. Fresh browser on `/`: `window.gtag` is a function, `window.dataLayer` contains a `config` entry for `G-M0YZL8SPXX`, and a `/g/collect` request with `tid=G-M0YZL8SPXX` and `en=page_view` fires.
3. Same checks on `/login`, and on one other prerendered public route if any exist besides `/`, to establish the scope rather than assuming only the homepage was affected.
4. Opt-out check: with the owner opt-out armed, confirm zero requests to googletagmanager or google-analytics.
5. Record the deployed revision, the routes tested, and the collection summary in this issue.

WHEN DONE: Once implemented, deployed and verified, move this Markdown ticket into `research/tickets/executed/` with the same filename and commit the move.
