import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { parseThemeCookie, safeRedirectPath, serializeThemeCookie } from "~/lib/theme";

const origin = new URL("https://app.example.test/");

describe("parseThemeCookie", () => {
  it("reads light or dark from the theme cookie", () => {
    expect(parseThemeCookie("theme=dark")).toBe("dark");
    expect(parseThemeCookie("a=1; theme=light; b=2")).toBe("light");
  });

  it("treats a missing or invalid value as System (null)", () => {
    for (const header of [
      null,
      "",
      "a=1",
      "theme=",
      "theme=Dark",
      "theme=system",
      "theme=dark2",
      "theme=%64ark",
      'theme="dark"',
      "xtheme=dark",
    ]) {
      expect(parseThemeCookie(header)).toBeNull();
    }
  });
});

describe("serializeThemeCookie", () => {
  it("stores light or dark for a year, host-only", () => {
    expect(serializeThemeCookie("dark", true)).toBe(
      "theme=dark; Max-Age=31536000; Path=/; SameSite=Lax; HttpOnly; Secure",
    );
    expect(serializeThemeCookie("light", false)).toBe(
      "theme=light; Max-Age=31536000; Path=/; SameSite=Lax; HttpOnly",
    );
  });

  it("deletes the cookie for system", () => {
    expect(serializeThemeCookie("system", true)).toBe(
      "theme=; Max-Age=0; Path=/; SameSite=Lax; HttpOnly; Secure",
    );
  });
});

describe("safeRedirectPath", () => {
  it("keeps a same-origin relative path", () => {
    expect(safeRedirectPath("/_dev/ui?x=1#top", null, origin)).toBe("/_dev/ui?x=1#top");
  });

  it("rejects absolute, protocol-relative and odd targets", () => {
    for (const target of [
      "//evil.com",
      "/\\evil.com",
      "https://evil.com",
      "evil.com",
      "javascript:alert(1)",
      "/\t/evil.com",
      "/.//evil.com",
      "/%2e//evil.com",
      "/a/..//evil.com",
    ]) {
      expect(safeRedirectPath(target, null, origin)).toBe("/");
    }
  });

  it("falls back to a same-origin Referer, never a foreign one", () => {
    expect(safeRedirectPath(null, "https://app.example.test/a?b=1", origin)).toBe("/a?b=1");
    expect(safeRedirectPath("//evil.com", "https://evil.com/x", origin)).toBe("/");
    expect(safeRedirectPath(null, "https://app.example.test//evil.com", origin)).toBe("/");
  });
});

function postTheme(fields: Record<string, string>, headers: Record<string, string> = {}) {
  return exports.default.fetch("http://localhost/_theme", {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    redirect: "manual",
  });
}

describe("POST /_theme", () => {
  it("sets the cookie for light and dark and redirects back", async () => {
    for (const theme of ["light", "dark"]) {
      const res = await postTheme({ theme, redirectTo: "/_dev/ui" });
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe("/_dev/ui");
      // Fetcher submissions replace the history entry instead of pushing one per click.
      expect(res.headers.get("X-Remix-Replace")).toBe("true");
      expect(res.headers.get("Set-Cookie")).toBe(
        `theme=${theme}; Max-Age=31536000; Path=/; SameSite=Lax; HttpOnly`,
      );
    }
  });

  it("clears the cookie for system", async () => {
    const res = await postTheme({ theme: "system", redirectTo: "/" });
    expect(res.status).toBe(302);
    expect(res.headers.get("Set-Cookie")).toContain("theme=; Max-Age=0");
  });

  it("rejects an invalid value without setting a cookie", async () => {
    const res = await postTheme({ theme: "blue", redirectTo: "/" });
    expect(res.status).toBe(400);
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  it("never redirects off-origin", async () => {
    for (const redirectTo of ["//evil.com", "https://evil.com"]) {
      const res = await postTheme({ theme: "dark", redirectTo });
      expect(res.headers.get("Location")).toBe("/");
    }
  });

  it("accepts a same-origin submission", async () => {
    const res = await postTheme({ theme: "dark" }, { Origin: "http://localhost" });
    expect(res.status).toBe(302);
    expect(res.headers.get("Set-Cookie")).toContain("theme=dark");
  });

  it("404s on GET", async () => {
    const res = await exports.default.fetch("http://localhost/_theme");
    expect(res.status).toBe(404);
  });

  it("rejects a cross-origin submission", async () => {
    const res = await postTheme({ theme: "dark" }, { Origin: "https://evil.com" });
    expect(res.status).toBe(403);
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });
});

async function htmlTag(cookie?: string) {
  const res = await exports.default.fetch("http://localhost/_dev/ui", {
    headers: cookie ? { Cookie: cookie } : {},
  });
  return (await res.text()).match(/<html[^>]*>/)?.[0];
}

describe("root theme", () => {
  it("renders data-theme from the cookie", async () => {
    expect(await htmlTag("theme=dark")).toContain('data-theme="dark"');
    expect(await htmlTag("theme=light")).toContain('data-theme="light"');
  });

  it("varies HTML on the cookie", async () => {
    const res = await exports.default.fetch("http://localhost/_dev/ui");
    expect(res.headers.get("Vary")).toContain("Cookie");
  });

  it("renders no data-theme without a valid cookie (System)", async () => {
    expect(await htmlTag()).not.toContain("data-theme");
    expect(await htmlTag("theme=evil")).not.toContain("data-theme");
  });

  it("keeps the theme on error pages", async () => {
    const res = await exports.default.fetch("http://localhost/nope", {
      headers: { Cookie: "theme=dark" },
    });
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('data-theme="dark"');
  });
});
