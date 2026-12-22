import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("worker fetch", () => {
  it("serves the home page", async () => {
    const res = await exports.default.fetch("http://localhost/");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<title>Zippitry</title>");
  });

  it("returns 404 for an unknown route", async () => {
    const res = await exports.default.fetch("http://localhost/nope");
    expect(res.status).toBe(404);
  });

  it("forbids sniffing and framing on every answer", async () => {
    for (const path of ["/", "/nope"]) {
      const res = await exports.default.fetch(`http://localhost${path}`);
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
      // It would send `Origin: null` on our own form posts (SPEC §10).
      expect(res.headers.get("Referrer-Policy")).toBeNull();
    }
  });
});
