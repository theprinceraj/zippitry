import { env } from "cloudflare:workers";
import { afterEach, expect, test, vi } from "vitest";

import { clientNetwork, isRateLimited } from "~/server/rate-limit";

afterEach(() => vi.restoreAllMocks());

const from = (ip?: string) =>
  clientNetwork(new Request("https://x.test", { headers: ip ? { "CF-Connecting-IP": ip } : {} }));

test("clients are told apart by IPv4 address or IPv6 /64", () => {
  expect(from("203.0.113.7")).toBe("203.0.113.7");
  expect(from("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2");
  expect(from("2001:0db8:0001:0002:ffff:1:2:3")).toBe(from("2001:db8:1:2:aaaa::1"));
  expect(from("2001:db8::1")).toBe("2001:db8:0:0");
  expect(from("::1")).toBe("0:0:0:0");
  expect(from("::ffff:203.0.113.7")).toBe("::ffff:203.0.113.7");
  expect(from()).toBe("unknown");
});

test("a key is limited once it passes the binding's limit, others are not", async () => {
  for (let i = 0; i < 10; i++) expect(await isRateLimited(env.FORM_LIMITER, "t:a")).toBe(false);
  expect(await isRateLimited(env.FORM_LIMITER, "t:a")).toBe(true);
  expect(await isRateLimited(env.FORM_LIMITER, "t:b")).toBe(false);
});

test("a failing limiter lets the request through", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const broken = { limit: () => Promise.reject(new Error("down")) };
  expect(await isRateLimited(broken, "t:a")).toBe(false);
});
