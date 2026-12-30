import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import UpdatesPage from "../../apps/web/app/updates/page";
import {
  updatesEntries,
  groupUpdatesByMonth,
  type UpdateEntry,
} from "../../apps/web/lib/updates";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
// Conventional-commit style tokens ("feat:", "fix(scope)", "#123") must never
// leak into user-facing titles.
const CONVENTIONAL_TOKEN =
  /^(feat|fix|chore|docs|ci|test|refactor|perf|build|style)(\(|!|:)|#\d+|\bmerge pull request\b/i;

describe("updates data integrity", () => {
  it("has entries", () => {
    expect(updatesEntries.length).toBeGreaterThan(0);
  });

  it("uses valid ISO dates sorted newest-first", () => {
    for (const entry of updatesEntries) {
      expect(entry.date, entry.title).toMatch(ISO_DATE);
      expect(Number.isNaN(Date.parse(entry.date)), entry.title).toBe(false);
      expect(entry.date, entry.title).toBe(new Date(entry.date).toISOString().slice(0, 10));
    }
    for (let i = 1; i < updatesEntries.length; i++) {
      expect(Date.parse(updatesEntries[i].date), updatesEntries[i].title).toBeLessThanOrEqual(
        Date.parse(updatesEntries[i - 1].date),
      );
    }
  });

  it("keeps titles short, plain, and free of commit-message tokens", () => {
    for (const entry of updatesEntries) {
      expect(entry.title.length, entry.title).toBeGreaterThan(0);
      expect(entry.title.length, entry.title).toBeLessThanOrEqual(70);
      expect(entry.title, entry.title).not.toMatch(CONVENTIONAL_TOKEN);
      expect(entry.summary.length, entry.title).toBeGreaterThan(20);
    }
    const titles = updatesEntries.map((entry) => entry.title);
    expect(new Set(titles).size).toBe(titles.length);
  });

  it("only links to site pages or https URLs", () => {
    for (const entry of updatesEntries) {
      for (const link of entry.links ?? []) {
        expect(link.label.length).toBeGreaterThan(0);
        expect(link.href).toMatch(/^(\/|https:\/\/)/);
      }
    }
  });

  it("documents the odd-filename fix in the mandated wording", () => {
    expect(updatesEntries.some((entry) => entry.title.startsWith("Files with unusual names")))
      .toBe(true);
  });
});

describe("groupUpdatesByMonth", () => {
  it("buckets entries into labelled months, newest month first", () => {
    const groups = groupUpdatesByMonth(updatesEntries);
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
    const entries: UpdateEntry[] = [
      { date: "2027-01-02", title: "Second", summary: "Later entry in the same month." },
      { date: "2027-01-01", title: "First", summary: "Earlier entry in the same month." },
      { date: "2026-12-31", title: "Older", summary: "Entry from the previous month." },
    ];
    const groups = groupUpdatesByMonth(entries);
    expect(groups.map((group) => group.label)).toEqual(["January 2027", "December 2026"]);
    expect(groups[0].entries.map((entry) => entry.title)).toEqual(["Second", "First"]);
    expect(groups[1].entries.map((entry) => entry.title)).toEqual(["Older"]);
  });
});

describe("updates page render", () => {
  const html = renderToStaticMarkup(createElement(UpdatesPage));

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
