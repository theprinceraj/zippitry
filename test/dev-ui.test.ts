import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import css from "~/app.css?raw";
import { isDevUiEnabled } from "~/lib/dev-ui";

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

describe("fonts", () => {
  it("serves every font file the CSS references from public/fonts", () => {
    const files = Object.keys(import.meta.glob("/public/fonts/*.woff2"));
    const urls = [...css.matchAll(/url\("\/fonts\/([^"]+)"\)/g)].map((m) => m[1]);
    expect(urls.length).toBeGreaterThan(0);
    for (const name of urls) expect(files).toContain(`/public/fonts/${name}`);
  });
});
