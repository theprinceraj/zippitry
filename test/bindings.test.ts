import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("environment bindings", () => {
  it("exposes the D1 database as DB", async () => {
    const row = await env.DB.prepare("select 1 as one").first<{ one: number }>();
    expect(row?.one).toBe(1);
  });

  it("exposes the KV namespace as KV", async () => {
    await env.KV.put("probe", "ok");
    expect(await env.KV.get("probe")).toBe("ok");
  });

  it("exposes the trial R2 bucket as TRIAL_BUCKET", async () => {
    await env.TRIAL_BUCKET.put("probe.txt", "ok");
    const obj = await env.TRIAL_BUCKET.get("probe.txt");
    expect(await obj?.text()).toBe("ok");
  });
});
