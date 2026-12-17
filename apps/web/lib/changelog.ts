/**
 * Public changelog data for the /changelog page.
 *
 * Writing rules (owner-mandated):
 * - Layman language for everyday users: plain sentences only.
 * - No commit messages, no PR/issue numbers, no tech jargon.
 */

export type ChangelogLink = {
  /** Short link text shown under the entry. */
  label: string;
  /** Path on this site, e.g. "/login" or "/s". */
  href: string;
};

export type ChangelogEntry = {
  /** ISO date (YYYY-MM-DD) the change became visible on the site. Newest entry first overall. */
  date: string;
  /** Plain-language headline, at most 70 characters. */
  title: string;
  /** One or two plain sentences: what changed for people using the site. */
  summary: string;
  /** Site pages affected by (or related to) this change. */
  links?: ChangelogLink[];
};

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** Newest first. Dates are the day a change went live, taken from the release history. */
export const changelogEntries: ChangelogEntry[] = [
  {
    date: "2026-11-12",
    title: "Videos and audio in shared links now start playing right away",
    summary:
      "Shared video and audio files now play while they load instead of waiting for the whole file, and downloads always keep the correct file name and extension.",
    links: [{ label: "Try it: share a file", href: "/login" }],
  },
  {
    date: "2026-11-12",
    title: "Share links now appear on your file’s row as soon as you create them",
    summary:
      "Creating a share link from your dashboard now shows the link immediately on the file’s row — no reloading the page to find it.",
    links: [{ label: "Open the dashboard", href: "/login" }],
  },
  {
    date: "2026-11-11",
    title: "Files with unusual names (accents, emoji) now upload correctly",
    summary:
      "Files with accents, emoji, or other special characters in their names now upload and download with their original name intact.",
    links: [{ label: "Upload a file", href: "/login" }],
  },
  {
    date: "2026-11-11",
    title: "You can now download files straight from a shared link",
    summary:
      "Every shared file page now has a download button, so you can save the file to your device. Connected agents can download files through the API too.",
    links: [
      { label: "Sign in to share", href: "/login" },
      { label: "Agent guide", href: "/skills.md" },
    ],
  },
  {
    date: "2026-11-05",
    title: "Every upload now gets a share link automatically",
    summary:
      "Uploading a file now creates a permanent share link for it straight away, shown right on the file’s row — one less step to share your work.",
    links: [{ label: "Start uploading", href: "/login" }],
  },
  {
    date: "2026-11-05",
    title: "Your own visits can now be left out of analytics",
    summary:
      "Postdrop can now skip counting your own visits in its usage numbers. One special link switches it off for your browser, and it stays off for this site.",
    links: [{ label: "Privacy policy", href: "/privacy" }],
  },
  {
    date: "2026-11-04",
    title: "File previews now open at a comfortable size",
    summary:
      "The preview window in your dashboard no longer takes over the whole screen, so you can keep an eye on your file list while looking at a file.",
    links: [{ label: "Open the dashboard", href: "/login" }],
  },
  {
    date: "2026-11-01",
    title: "Added a step-by-step guide for connecting your AI agent",
    summary:
      "A plain-language walkthrough now shows how to point an agent at Postdrop and share its first file. Agents can read their own copy of the instructions at /skills.md.",
    links: [
      { label: "Agent skill guide", href: "/skills.md" },
      { label: "See how it works", href: "/#how-it-works" },
    ],
  },
  {
    date: "2026-11-01",
    title: "Signing in with Google now works reliably",
    summary:
      "Fixed a problem that could leave Google sign-in stuck on an error. Your dashboard opens as expected again.",
    links: [{ label: "Sign in", href: "/login" }],
  },
  {
    date: "2026-11-01",
    title: "Links to Postdrop now show a preview card when shared",
    summary:
      "Sharing a Postdrop page on social media or in chat now shows the site’s name, description, and artwork, and the Postdrop icon now appears in browser tabs.",
  },
  {
    date: "2026-11-01",
    title: "File checks now look at the file itself, not just its name",
    summary:
      "Uploads are now checked by their actual content, so a valid file is no longer turned away because of an odd file name.",
    links: [{ label: "Upload a file", href: "/login" }],
  },
  {
    date: "2026-11-01",
    title: "Verification and password-reset emails now send reliably",
    summary:
      "Emails for verifying your address and resetting your password now go out through a faster, more dependable email service.",
    links: [{ label: "Sign in", href: "/login" }],
  },
  {
    date: "2026-10-31",
    title: "Postdrop launches: share your agent’s work with a link",
    summary:
      "Postdrop is live. Connect your AI agent, let it upload charts, screenshots, and reports, and share them with a link anyone can open in a browser — no sign-in needed on the other end.",
    links: [
      { label: "How it works", href: "/#how-it-works" },
      { label: "Sign in", href: "/login" },
      { label: "Agent skill guide", href: "/skills.md" },
    ],
  },
  {
    date: "2026-10-31",
    title: "New free tool: one-time secret links for text and code",
    summary:
      "Paste any text to get a link that works exactly once. The content is encrypted in your browser, the key never reaches the server, and it deletes itself after a single view or at expiry.",
    links: [{ label: "Try the secret-link tool", href: "/s" }],
  },
  {
    date: "2026-10-31",
    title: "Agents now connect straight to Postdrop — nothing to install",
    summary:
      "The installable npm package is retired. Agents talk to Postdrop’s hosted server directly: one address, one token, and uploads work from anywhere.",
    links: [{ label: "Agent skill guide", href: "/skills.md" }],
  },
  {
    date: "2026-10-31",
    title: "Clearer messages when signing in doesn’t work",
    summary:
      "If Google or email sign-in fails, the page now says what went wrong and how to try again, instead of showing a bare error.",
    links: [{ label: "Sign in", href: "/login" }],
  },
];

export type ChangelogMonthGroup = {
  /** Human-readable month heading, e.g. "November 2026". */
  label: string;
  entries: ChangelogEntry[];
};

/**
 * Groups entries into calendar-month buckets, newest month first, preserving
 * the entries' order within each month. Deterministic (no locale/timezone
 * dependence) so server and client render identical headings.
 */
export function groupChangelogByMonth(
  entries: ChangelogEntry[] = changelogEntries,
): ChangelogMonthGroup[] {
  const groups: ChangelogMonthGroup[] = [];
  for (const entry of entries) {
    const year = Number(entry.date.slice(0, 4));
    const month = Number(entry.date.slice(5, 7));
    const label = `${MONTH_NAMES[month - 1]} ${year}`;
    const last = groups[groups.length - 1];
    if (last && last.label === label) {
      last.entries.push(entry);
    } else {
      groups.push({ label, entries: [entry] });
    }
  }
  return groups;
}
