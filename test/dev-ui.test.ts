import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import css from "~/app.css?raw";
import { isDevLoginEnabled, isDevUiEnabled } from "~/lib/dev-ui";

describe("/_dev/ui", () => {
  it("renders the UI kit on the dashboard host when enabled (dev/test build)", async () => {
    const res = await exports.default.fetch("http://app.localhost/_dev/ui");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<h1");
  });

  it("renders on off-root hosts, where PR previews live", async () => {
    const res = await exports.default.fetch("http://pr-6.example.workers.dev/_dev/ui");
    expect(res.status).toBe(200);
  });

  it("is a 404 on the apex and creator hosts", async () => {
    for (const host of ["localhost", "shara.localhost"]) {
      const res = await exports.default.fetch(`http://${host}/_dev/ui`);
      expect(res.status).toBe(404);
    }
  });

  it("is enabled in dev or with VITE_DEV_UI=1, and disabled otherwise", () => {
    expect(isDevUiEnabled({ DEV: true })).toBe(true);
    expect(isDevUiEnabled({ DEV: false, VITE_DEV_UI: "1" })).toBe(true);
    expect(isDevUiEnabled({ DEV: false })).toBe(false);
    expect(isDevUiEnabled({ DEV: false, VITE_DEV_UI: "0" })).toBe(false);
  });
});

const postDevLogin = (body: Record<string, string>) =>
  exports.default.fetch("http://app.localhost/_dev/login", {
    method: "POST",
    body: new URLSearchParams(body),
    redirect: "manual",
  });

// Local dev only: the /_dev/ui build gate (tested above for production-like builds) plus
// ROOT_DOMAIN "localhost" at runtime.
describe("/_dev/login", () => {
  it("renders on the dashboard host only", async () => {
    expect((await exports.default.fetch("http://app.localhost/_dev/login")).status).toBe(200);
    for (const host of ["localhost", "shara.localhost", "pr-6.example.workers.dev"]) {
      const res = await exports.default.fetch(`http://${host}/_dev/login`);
      expect(res.status).toBe(404);
    }
  });

  it("signs in as the named test user, the same user each time, and returns to redirectTo", async () => {
    const first = await postDevLogin({ name: "Dev Shara", redirectTo: "/settings" });
    expect(first.status).toBe(302);
    expect(first.headers.get("Location")).toBe("/settings");
    const cookie = first.headers.get("Set-Cookie") ?? "";
    expect(cookie).toMatch(/^__Host-session=/);
    const onboarding = await exports.default.fetch("http://app.localhost/onboarding", {
      headers: { Cookie: cookie.split(";")[0] },
    });
    expect(await onboarding.text()).toContain('value="Dev Shara"');

    const second = await postDevLogin({ name: "Dev Shara", redirectTo: "//evil.com" });
    expect(second.headers.get("Location")).toBe("/");
  });

  it("needs a dev build and ROOT_DOMAIN localhost", () => {
    expect(isDevLoginEnabled({ DEV: true }, "localhost")).toBe(true);
    expect(isDevLoginEnabled({ DEV: false, VITE_DEV_UI: "1" }, "localhost")).toBe(true);
    expect(isDevLoginEnabled({ DEV: true }, "watching.cv")).toBe(false);
    expect(isDevLoginEnabled({ DEV: false, VITE_DEV_UI: "1" }, "watching.cv")).toBe(false);
    expect(isDevLoginEnabled({ DEV: false }, "localhost")).toBe(false);
  });

  it("is a 404 on a dashboard whose ROOT_DOMAIN is not localhost", async () => {
    const original = env.ROOT_DOMAIN;
    // Simulates the staging config on a dev build.
    Object.assign(env, { ROOT_DOMAIN: "watching.cv" });
    try {
      // /_dev/ui still answers, so the host is the dashboard and only the runtime guard says no.
      expect((await exports.default.fetch("http://app.watching.cv/_dev/ui")).status).toBe(200);
      expect((await exports.default.fetch("http://app.watching.cv/_dev/login")).status).toBe(404);
      const html = await (await exports.default.fetch("http://app.watching.cv/login")).text();
      expect(html).not.toContain("/_dev/login");
    } finally {
      Object.assign(env, { ROOT_DOMAIN: original });
    }
  });

  it("is linked from /login in dev builds", async () => {
    const html = await (await exports.default.fetch("http://app.localhost/login")).text();
    expect(html).toContain('href="/_dev/login"');
  });
});

describe("fonts", () => {
  it("serves every font file the CSS references from public/fonts", () => {
    const files = Object.keys(import.meta.glob("/public/fonts/*.woff2"));
    const urls = [...css.matchAll(/url\("\/fonts\/([^"]+)"\)/g)].map((m) => m[1]);
    expect(urls.length).toBeGreaterThan(0);
    for (const name of urls) expect(files).toContain(`/public/fonts/${name}`);
  });
});
