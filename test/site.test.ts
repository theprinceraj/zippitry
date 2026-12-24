import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { isValidHandle, RESERVED_HANDLES } from "~/lib/handle";
import { routeHost } from "~/lib/site";

const site = (s: object) => ({ kind: "site", site: s });

describe("routeHost", () => {
  it("serves marketing on the apex", () => {
    expect(routeHost("localhost", "localhost")).toEqual(
      site({ kind: "marketing", offRoot: false }),
    );
    expect(routeHost("example.com", "example.com")).toEqual(
      site({ kind: "marketing", offRoot: false }),
    );
  });

  it("serves the dashboard on app.<root>", () => {
    expect(routeHost("app.localhost", "localhost")).toEqual(site({ kind: "dashboard" }));
    expect(routeHost("app.zippitry.com", "zippitry.com")).toEqual(site({ kind: "dashboard" }));
  });

  it("serves a creator site on <handle>.<root>", () => {
    expect(routeHost("shara.localhost", "localhost")).toEqual(
      site({ kind: "creator", handle: "shara" }),
    );
    expect(routeHost("its-shara-ai.example.com", "example.com")).toEqual(
      site({ kind: "creator", handle: "its-shara-ai" }),
    );
  });

  it("ignores case and a trailing dot on the host and the root", () => {
    expect(routeHost("shara.localhost.", "localhost")).toEqual(
      site({ kind: "creator", handle: "shara" }),
    );
    expect(routeHost("SHARA.Example.COM", "example.com.")).toEqual(
      site({ kind: "creator", handle: "shara" }),
    );
  });

  it("throws when ROOT_DOMAIN is empty", () => {
    expect(() => routeHost("localhost", "")).toThrow("ROOT_DOMAIN");
  });

  it("redirects www to the apex", () => {
    expect(routeHost("www.zippitry.com", "zippitry.com")).toEqual({
      kind: "redirect",
      to: "zippitry.com",
    });
    expect(routeHost("www.staging.example.co.uk", "staging.example.co.uk")).toEqual({
      kind: "redirect",
      to: "staging.example.co.uk",
    });
  });

  it("404s other reserved names", () => {
    for (const name of RESERVED_HANDLES) {
      if (name === "app" || name === "www") continue;
      expect(routeHost(`${name}.localhost`, "localhost")).toEqual({ kind: "not-found" });
    }
  });

  it("404s multi-level subdomains", () => {
    expect(routeHost("a.shara.localhost", "localhost")).toEqual({ kind: "not-found" });
    expect(routeHost("x.app.zippitry.com", "zippitry.com")).toEqual({ kind: "not-found" });
  });

  it("404s labels that cannot be handles", () => {
    for (const label of ["", "ab", "a".repeat(31), "-shara", "shara-", "its_shara"]) {
      expect(routeHost(`${label}.localhost`, "localhost")).toEqual({ kind: "not-found" });
    }
  });

  it("serves marketing on hosts outside the root (workers.dev, previews)", () => {
    expect(routeHost("pr-6-zippitry-staging.acme.workers.dev", "example.com")).toEqual(
      site({ kind: "marketing", offRoot: true }),
    );
    // A preview of staging: its host only shares the suffix of staging's own workers.dev address.
    expect(
      routeHost(
        "pr-6-zippitry-staging.zippitry.workers.dev",
        "zippitry-staging.zippitry.workers.dev",
      ),
    ).toEqual(site({ kind: "marketing", offRoot: true }));
    // A look-alike suffix is not a subdomain.
    expect(routeHost("evilexample.com", "example.com")).toEqual(
      site({ kind: "marketing", offRoot: true }),
    );
  });
});

describe("isValidHandle", () => {
  it("accepts 3-30 lowercase letters, digits and inner hyphens", () => {
    expect(isValidHandle("abc")).toBe(true);
    expect(isValidHandle("a".repeat(30))).toBe(true);
    expect(isValidHandle("a-1-b")).toBe(true);
  });

  it("rejects reserved names, bad characters and bad lengths", () => {
    expect(isValidHandle("admin")).toBe(false);
    expect(isValidHandle("Shara")).toBe(false);
    expect(isValidHandle("sh")).toBe(false);
    expect(isValidHandle("a".repeat(31))).toBe(false);
    expect(isValidHandle("its_shara")).toBe(false);
  });
});

describe("worker host routing", () => {
  it("renders the marketing page on the apex", async () => {
    const res = await exports.default.fetch("http://localhost/");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<title>Zippitry</title>");
  });

  it("serves the dashboard on app.localhost, behind sign-in", async () => {
    const res = await exports.default.fetch("http://app.localhost/");
    expect(res.status).toBe(200);
    expect(res.url).toBe("http://app.localhost/login");
    expect(await res.text()).toContain("<title>Sign in · Zippitry</title>");
  });

  // The profile itself is covered in creator-profile.test.ts.
  it("looks up the handle on a creator host: no workspace is a 404", async () => {
    const res = await exports.default.fetch("http://shara.localhost/");
    expect(res.status).toBe(404);
  });

  it("redirects www to the apex, keeping port, path and query", async () => {
    const res = await exports.default.fetch("http://www.localhost:5173/r/x?a=1", {
      redirect: "manual",
    });
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe("http://localhost:5173/r/x?a=1");
  });

  it("404s reserved and multi-level hosts", async () => {
    for (const host of ["admin.localhost", "a.shara.localhost"]) {
      const res = await exports.default.fetch(`http://${host}/`);
      expect(res.status).toBe(404);
    }
  });

  it("serves /_theme on every host kind", async () => {
    for (const host of ["localhost", "app.localhost", "shara.localhost"]) {
      const res = await exports.default.fetch(`http://${host}/_theme`, {
        method: "POST",
        body: new URLSearchParams({ theme: "dark", redirectTo: "/" }),
        redirect: "manual",
      });
      expect(res.headers.get("Set-Cookie")).toContain("theme=dark");
    }
  });
});
