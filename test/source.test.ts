import { describe, expect, it } from "vitest";

import {
  onlyAddsSource,
  searchWithReferrerSource,
  sourceOfReferrer,
  withSearchSource,
} from "~/lib/source";

describe("sourceOfReferrer", () => {
  it("names the platform of a known referrer, subdomains included", () => {
    expect(sourceOfReferrer("https://t.co/abc")).toBe("x");
    expect(sourceOfReferrer("https://l.instagram.com/")).toBe("ig");
    expect(sourceOfReferrer("https://www.tiktok.com/")).toBe("tt");
    expect(sourceOfReferrer("https://youtu.be/x")).toBe("yt");
  });

  it("names none for other, look-alike or missing referrers", () => {
    expect(sourceOfReferrer("https://notx.com/")).toBeNull();
    expect(sourceOfReferrer("https://x.com.evil.test/")).toBeNull();
    expect(sourceOfReferrer("")).toBeNull();
    expect(sourceOfReferrer(null)).toBeNull();
  });
});

describe("searchWithReferrerSource", () => {
  it("adds the referrer's source and keeps the rest of the query", () => {
    expect(searchWithReferrerSource("", "https://x.com/")).toBe("?s=x");
    expect(searchWithReferrerSource("?p=ig.Cabc123", "https://instagram.com/")).toBe(
      "?p=ig.Cabc123&s=ig",
    );
  });

  it("replaces an unknown `s` but never a known one", () => {
    expect(searchWithReferrerSource("?s=zz", "https://youtube.com/")).toBe("?s=yt");
    expect(searchWithReferrerSource("?s=tt", "https://x.com/")).toBeNull();
  });

  it("changes nothing when the referrer names no platform", () => {
    expect(searchWithReferrerSource("", "https://example.com/")).toBeNull();
    expect(searchWithReferrerSource("", "")).toBeNull();
  });
});

describe("withSearchSource", () => {
  it("adds the URL's known `s` to a query without one, before `p`", () => {
    expect(withSearchSource("", "?s=x")).toBe("?s=x");
    expect(withSearchSource("?p=ig.Cabc123", "?p=ig.Cabc123&s=ig")).toBe("?s=ig&p=ig.Cabc123");
  });

  it("keeps the query when it has a source or the URL has no known one", () => {
    expect(withSearchSource("?s=tt", "?s=x")).toBe("?s=tt");
    expect(withSearchSource("", "?s=zz")).toBe("");
    expect(withSearchSource("", "")).toBe("");
  });
});

const u = (path: string) => new URL(path, "http://a.localhost");

describe("onlyAddsSource", () => {
  it("is true only when a known `s` is the only change", () => {
    expect(onlyAddsSource(u("/r/a"), u("/r/a?s=x"))).toBe(true);
    expect(onlyAddsSource(u("/r/a?p=ig.C1"), u("/r/a?p=ig.C1&s=ig"))).toBe(true);
    expect(onlyAddsSource(u("/r/a"), u("/r/b?s=x"))).toBe(false);
    expect(onlyAddsSource(u("/r/a?s=yt"), u("/r/a?s=x"))).toBe(false);
    expect(onlyAddsSource(u("/r/a"), u("/r/a?s=zz"))).toBe(false);
    expect(onlyAddsSource(u("/r/a"), u("/r/a?s=x&p=ig.C1"))).toBe(false);
  });
});
