import { describe, expect, it } from "vitest";

import { parsePostUrl } from "~/lib/post-url";

type Case = { input: string; platform: string; postId: string; url: string };
const c = (input: string, platform: string, postId: string, url: string): Case => ({
  input,
  platform,
  postId,
  url,
});
const parsedAll = (cases: Case[]) => cases.map(({ input }) => parsePostUrl(input));
const expectedAll = (cases: Case[]) => cases.map(({ input: _input, ...post }) => post);

describe("parsePostUrl", () => {
  it("parses X status URLs", () => {
    const cases: Case[] = [];
    const url = "https://x.com/shara/status/1234567890";
    cases.push(c("https://x.com/shara/status/1234567890", "x", "1234567890", url));
    cases.push(
      c("https://twitter.com/shara/status/1234567890?s=20&t=abc#top", "x", "1234567890", url),
    );
    cases.push(c("https://www.x.com/shara/status/1234567890/", "x", "1234567890", url));
    cases.push(c("https://mobile.twitter.com/shara/status/1234567890", "x", "1234567890", url));
    cases.push(c("https://X.COM/shara/status/1234567890", "x", "1234567890", url));
    cases.push(
      c(
        "https://x.com/i/web/status/1234567890",
        "x",
        "1234567890",
        "https://x.com/i/status/1234567890",
      ),
    );
    cases.push(
      c(
        "https://x.com/i/status/1234567890",
        "x",
        "1234567890",
        "https://x.com/i/status/1234567890",
      ),
    );
    expect(parsedAll(cases)).toEqual(expectedAll(cases));
  });

  it("parses Instagram post and reel URLs", () => {
    const cases: Case[] = [];
    cases.push(
      c(
        "https://www.instagram.com/p/Cabc_123-x/?utm_source=ig_web_copy_link",
        "instagram",
        "Cabc_123-x",
        "https://www.instagram.com/p/Cabc_123-x/",
      ),
    );
    cases.push(
      c(
        "https://instagram.com/reel/Cabc_123-x",
        "instagram",
        "Cabc_123-x",
        "https://www.instagram.com/reel/Cabc_123-x/",
      ),
    );
    cases.push(
      c(
        "https://www.instagram.com/shara/p/Cabc_123-x/",
        "instagram",
        "Cabc_123-x",
        "https://www.instagram.com/p/Cabc_123-x/",
      ),
    );
    expect(parsedAll(cases)).toEqual(expectedAll(cases));
  });

  it("parses TikTok video URLs", () => {
    const cases: Case[] = [];
    const url = "https://www.tiktok.com/@shara.s/video/7123456789012345678";
    cases.push(
      c(
        "https://www.tiktok.com/@shara.s/video/7123456789012345678?lang=en",
        "tiktok",
        "7123456789012345678",
        url,
      ),
    );
    cases.push(
      c(
        "https://tiktok.com/@shara.s/video/7123456789012345678",
        "tiktok",
        "7123456789012345678",
        url,
      ),
    );
    cases.push(
      c(
        "https://m.tiktok.com/@shara.s/video/7123456789012345678/",
        "tiktok",
        "7123456789012345678",
        url,
      ),
    );
    expect(parsedAll(cases)).toEqual(expectedAll(cases));
  });

  it("parses YouTube watch, shorts and youtu.be URLs to one canonical post", () => {
    const cases: Case[] = [];
    const url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
    cases.push(
      c(
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s&list=PL1",
        "youtube",
        "dQw4w9WgXcQ",
        url,
      ),
    );
    cases.push(
      c("https://youtube.com/watch?feature=share&v=dQw4w9WgXcQ", "youtube", "dQw4w9WgXcQ", url),
    );
    cases.push(c("https://m.youtube.com/watch?v=dQw4w9WgXcQ", "youtube", "dQw4w9WgXcQ", url));
    cases.push(c("https://www.youtube.com/shorts/dQw4w9WgXcQ", "youtube", "dQw4w9WgXcQ", url));
    cases.push(c("https://youtu.be/dQw4w9WgXcQ?si=abc", "youtube", "dQw4w9WgXcQ", url));
    expect(parsedAll(cases)).toEqual(expectedAll(cases));
  });

  it("trims surrounding whitespace", () => {
    expect(parsePostUrl("  https://x.com/a/status/1  ")).toMatchObject({ postId: "1" });
  });

  it("rejects anything that is not https", () => {
    for (const input of [
      "http://x.com/a/status/1",
      "//x.com/a/status/1",
      "x.com/a/status/1",
      "ftp://x.com/a/status/1",
      "javascript:alert(1)",
      "data:text/html,x",
      "",
      "   ",
    ]) {
      expect([input, parsePostUrl(input)]).toEqual([input, null]);
    }
  });

  it("rejects userinfo, ports and look-alike hosts", () => {
    for (const input of [
      "https://user@x.com/a/status/1",
      "https://user:pw@x.com/a/status/1",
      "https://x.com@evil.com/a/status/1",
      "https://x.com:443/a/status/1",
      "https://x.com:8443/a/status/1",
      "https://x.com\\@evil.com/a/status/1",
      "https://evil.com/x.com/a/status/1",
      "https://x.com.evil.com/a/status/1",
      "https://evilx.com/a/status/1",
      "https://notyoutube.com/watch?v=dQw4w9WgXcQ",
      "https://vm.tiktok.com/ZMabc123/",
      "https://www.www.x.com/a/status/1",
      "https://constructor.x.com/a/status/1",
    ]) {
      expect([input, parsePostUrl(input)]).toEqual([input, null]);
    }
  });

  it("rejects URLs that are not a post", () => {
    for (const input of [
      "https://x.com/shara",
      "https://x.com/shara/status/abc",
      "https://x.com/shara/status/1/photo/1",
      "https://x.com/shara/likes/1",
      "https://x.com/shara/web/status/1",
      "https://x.com/shara/status/0",
      "https://x.com/shara/status/0123",
      "https://tiktok.com/@shara/video/007",
      "https://x.com/a/status/1\n",
      "https://x.com/a/sta\ttus/1",
      "https://x.com/a/status/1\r\n",
      "https://instagram.com/shara/",
      "https://instagram.com/stories/shara/123",
      "https://instagram.com/p/ab",
      "https://tiktok.com/@shara",
      "https://tiktok.com/@shara/video/abc",
      "https://tiktok.com/video/7123456789012345678",
      "https://youtube.com/watch",
      "https://youtube.com/watch?v=short",
      "https://youtube.com/channel/UCabcdefghijklmnopqrstuv",
      "https://youtube.com/shorts/dQw4w9WgXcQ/extra",
      "https://youtu.be/",
    ]) {
      expect([input, parsePostUrl(input)]).toEqual([input, null]);
    }
  });

  it("rejects overlong input", () => {
    expect(parsePostUrl(`https://x.com/a/status/1?${"a".repeat(2100)}`)).toBeNull();
  });
});
