import { describe, expect, it } from "vitest";

import { searchWithReferrerSource, sourceOfReferrer } from "~/lib/source";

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
