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
});
