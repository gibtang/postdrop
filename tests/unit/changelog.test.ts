import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import ChangelogPage from "../../apps/web/app/changelog/page";
import {
  changelogEntries,
  groupChangelogByMonth,
  type ChangelogEntry,
} from "../../apps/web/lib/changelog";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
// Conventional-commit style tokens ("feat:", "fix(scope)", "#123") must never
// leak into user-facing titles.
const CONVENTIONAL_TOKEN =
  /^(feat|fix|chore|docs|ci|test|refactor|perf|build|style)(\(|!|:)|#\d+|\bmerge pull request\b/i;

describe("changelog data integrity", () => {
  it("has entries", () => {
    expect(changelogEntries.length).toBeGreaterThan(0);
  });

  it("uses valid ISO dates sorted newest-first", () => {
    for (const entry of changelogEntries) {
      expect(entry.date, entry.title).toMatch(ISO_DATE);
      expect(Number.isNaN(Date.parse(entry.date)), entry.title).toBe(false);
      expect(entry.date, entry.title).toBe(new Date(entry.date).toISOString().slice(0, 10));
    }
    for (let i = 1; i < changelogEntries.length; i++) {
      expect(Date.parse(changelogEntries[i].date), changelogEntries[i].title).toBeLessThanOrEqual(
        Date.parse(changelogEntries[i - 1].date),
      );
    }
  });

  it("keeps titles short, plain, and free of commit-message tokens", () => {
    for (const entry of changelogEntries) {
      expect(entry.title.length, entry.title).toBeGreaterThan(0);
      expect(entry.title.length, entry.title).toBeLessThanOrEqual(70);
      expect(entry.title, entry.title).not.toMatch(CONVENTIONAL_TOKEN);
      expect(entry.summary.length, entry.title).toBeGreaterThan(20);
    }
    const titles = changelogEntries.map((entry) => entry.title);
    expect(new Set(titles).size).toBe(titles.length);
  });

  it("only links to site pages or https URLs", () => {
    for (const entry of changelogEntries) {
      for (const link of entry.links ?? []) {
        expect(link.label.length).toBeGreaterThan(0);
        expect(link.href).toMatch(/^(\/|https:\/\/)/);
      }
    }
  });

  it("documents the odd-filename fix in the mandated wording", () => {
    expect(changelogEntries.some((entry) => entry.title.startsWith("Files with unusual names")))
      .toBe(true);
  });
});

describe("groupChangelogByMonth", () => {
  it("buckets entries into labelled months, newest month first", () => {
    const groups = groupChangelogByMonth(changelogEntries);
    expect(groups[0].label).toBe("November 2026");
    expect(groups.map((group) => group.label)).toEqual([
      "November 2026",
      "October 2026",
    ]);
    for (const group of groups) {
      for (const entry of group.entries) {
        expect(entry.date.startsWith(group.label === "November 2026" ? "2026-11" : "2026-10")).toBe(
          true,
        );
      }
    }
  });

  it("groups a synthetic list without reordering entries", () => {
    const entries: ChangelogEntry[] = [
      { date: "2027-01-02", title: "Second", summary: "Later entry in the same month." },
      { date: "2027-01-01", title: "First", summary: "Earlier entry in the same month." },
      { date: "2026-12-31", title: "Older", summary: "Entry from the previous month." },
    ];
    const groups = groupChangelogByMonth(entries);
    expect(groups.map((group) => group.label)).toEqual(["January 2027", "December 2026"]);
    expect(groups[0].entries.map((entry) => entry.title)).toEqual(["Second", "First"]);
    expect(groups[1].entries.map((entry) => entry.title)).toEqual(["Older"]);
  });
});

describe("changelog page render", () => {
  const html = renderToStaticMarkup(createElement(ChangelogPage));

  it("renders the page heading and intro", () => {
    expect(html).toContain("What’s new at Postdrop");
    expect(html).toMatch(/<h1[^>]*>What’s new at Postdrop<\/h1>/);
  });

  it("renders month headings and entry content", () => {
    expect(html).toContain("November 2026");
    expect(html).toContain("October 2026");
    expect(html).toContain("Files with unusual names (accents, emoji) now upload correctly");
    expect(html).toContain("2026-10-31");
  });

  it("links to the affected app pages", () => {
    expect(html).toContain('href="/login"');
    expect(html).toContain('href="/s"');
    expect(html).toContain('href="/skills.md"');
  });
});
