import type { Metadata } from "next";
import Link from "next/link";

import { changelogEntries, groupChangelogByMonth } from "../../lib/changelog";

export const metadata: Metadata = {
  title: "What’s New at Postdrop — Changelog",
  description:
    "What’s new at Postdrop: the latest features, improvements, and fixes for sharing your agent’s work — newest first.",
  keywords: [
    "Postdrop changelog",
    "Postdrop updates",
    "what’s new at Postdrop",
    "Postdrop new features",
    "file sharing updates",
  ],
  openGraph: {
    title: "What’s new at Postdrop",
    description:
      "The latest Postdrop updates — new features, improvements, and fixes for sharing your agent’s work.",
    siteName: "Postdrop",
    type: "website",
  },
};

export default function ChangelogPage() {
  const groups = groupChangelogByMonth(changelogEntries);

  return (
    <main className="mx-auto min-h-screen max-w-3xl px-5 py-14 text-[#25253d] sm:px-8">
      <Link href="/" className="text-sm font-medium text-[#5b53df] hover:underline">
        Postdrop home
      </Link>
      <h1 className="mt-8 text-4xl font-semibold tracking-tight">What’s new at Postdrop</h1>
      <p className="mt-3 text-sm text-[#707087]">
        The latest updates to Postdrop — new features, improvements, and fixes. Newest first.
      </p>

      <div className="mt-10 space-y-12">
        {groups.map((group) => (
          <section key={group.label} aria-label={group.label}>
            <h2 className="text-xl font-semibold text-[#25253d]">{group.label}</h2>
            <div className="mt-4 space-y-5">
              {group.entries.map((entry) => (
                <article
                  key={entry.date + entry.title}
                  className="rounded-2xl border border-[#e9e8f1] bg-white/65 px-5 py-4"
                >
                  <p className="text-xs font-medium text-[#88879c]">{entry.date}</p>
                  <h3 className="mt-1 text-lg font-semibold text-[#25253d]">{entry.title}</h3>
                  <p className="mt-2 text-[15px] leading-7 text-[#55556c]">{entry.summary}</p>
                  {entry.links && entry.links.length > 0 ? (
                    <p className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm">
                      {entry.links.map((link) => (
                        <Link
                          key={link.href + link.label}
                          href={link.href}
                          className="font-medium text-[#5b53df] hover:underline"
                        >
                          {link.label}
                        </Link>
                      ))}
                    </p>
                  ) : null}
                </article>
              ))}
            </div>
          </section>
        ))}
      </div>
    </main>
  );
}
