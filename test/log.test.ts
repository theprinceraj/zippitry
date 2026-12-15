import { env, exports } from "cloudflare:workers";
import { RouterContextProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleError } from "~/entry.server";
import { getDb } from "~/server/db/client";
import { leads } from "~/server/db/schema";
import { logError, newRequestId, withRequestId } from "~/server/log";

const db = getDb(env.DB);
const EMAIL = "o'brien+tag@mail.example.co.uk";

type Entry = { event: string; requestId?: string; error: { name: string; message: string } };
let entries: Entry[] = [];
beforeEach(() => {
  entries = [];
  vi.spyOn(console, "error").mockImplementation((entry: Entry) => {
    entries.push(entry);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const logged = () => JSON.stringify(entries);
const thrown = async (run: () => Promise<unknown>): Promise<Error> => {
  try {
    await run();
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error("expected an Error");
};
const messageOf = (text: string) => {
  entries = [];
  logError("x", new Error(text));
  return entries[0].error.message;
};

const withRay = (ray: string) => new Request("http://localhost/", { headers: { "cf-ray": ray } });

describe("logError", () => {
  it("keeps the email of a lead whose insert failed out of the log", async () => {
    const id = crypto.randomUUID();
    // No such tenant or resource: the foreign keys refuse the row.
    const error = await thrown(() =>
      db.insert(leads).values({ tenantId: id, resourceId: id, email: EMAIL }),
    );
    // The trap: Drizzle's message and stack quote the values.
    expect(error.message).toContain(EMAIL);
    expect(error.stack).toContain(EMAIL);
    logError("insert failed", new Error(`Wrapped: ${error.message}`, { cause: error }));
    expect(logged()).not.toContain("brien");
    expect(logged()).not.toContain("mail.example");
    expect(logged()).not.toContain(id);
    expect(logged()).toContain('insert into \\"leads\\"');
    expect(logged()).toContain("FOREIGN KEY constraint failed");
    expect(entries[0].error).toHaveProperty("cause.cause.message");
    expect(entries[0].error).toHaveProperty("stack", expect.stringMatching(/^\s+at /));
  });

  it("keeps a signed URL's query string out of the log", () => {
    const url = "https://acct.r2.cloudflarestorage.com/trial/tenants/t/files/f/a.pdf";
    const signed = `${url}?X-Amz-Credential=AKID%2F2026&X-Amz-Expires=900&X-Amz-Signature=${"ab12".repeat(16)}`;
    const error = new Error(`PUT ${signed} failed`);
    logError("upload failed", error, { target: signed });
    expect(logged()).not.toMatch(/AKID|X-Amz|ab12/);
    expect(entries[0].error.message).toBe(`PUT ${url}?[redacted] failed`);
    expect(entries[0]).toHaveProperty("target", `${url}?[redacted]`);
  });

  it.each([
    ["Authorization: Bearer abc.def-ghi", "abc.def"],
    ["sent bearer s3cr3tvalue", "s3cr3t"],
    ['{"client_secret":"hunter2"}', "hunter2"],
    ["Cookie: __Host-session=hunter2", "hunter2"],
    ["Cookie: theme=dark; zp_u=hunter2", "hunter2"],
    ["set-cookie: a=b; Path=/, zp_u=hunter2; HttpOnly", "hunter2"],
    ["Authorization: Token hunter2", "hunter2"],
    ['{"authorization":"Token hunter2"}', "hunter2"],
    ["body grant_type=authorization_code&code=hunter2&code_verifier=v&state=s", "hunter2"],
    ["body grant_type=x&code=c&code_verifier=hunter2&state=s", "hunter2"],
    ["body grant_type=x&code=c&state=hunter2", "hunter2"],
    ["failed with code_verifier=hunter2", "hunter2"],
    ["https://user:hunter2@example.com/x", "hunter2"],
    ["GET /auth/x/callback?code=hunter2&state=s", "hunter2"],
    [`bad session ${"aB3_".repeat(11)}`, "aB3_"],
    ["mailto a%40x.com", "x.com"],
    ["<jos\u00e9@caf\u00e9.example>", "caf\u00e9"],
    [`Unexpected token 'h', "hunter2, Jane" is not valid JSON`, "Jane"],
  ])("redacts %s", (text, secret) => {
    expect(messageOf(text)).not.toContain(secret);
  });

  it("keeps what is needed to find the fault", () => {
    const text =
      "D1_ERROR: no such column: leads.emial at /node_modules/@react-router/x.js:1:2, resource 019b0000-0000-7000-8000-000000000001";
    expect(messageOf(text)).toBe(text);
  });

  it("does not read the contents of thrown objects or extra error properties", () => {
    logError("a", { email: EMAIL });
    logError("b", Object.assign(new Error("no"), { body: EMAIL }));
    expect(logged()).not.toContain("brien");
    expect(entries[0].error).toEqual({ name: "object", message: "" });
  });

  it.each<[string, PropertyDescriptor]>([
    ["is not a string", { value: { secret: EMAIL } }],
    ["is undefined", { value: undefined }],
    ["cannot become a string", { value: { __proto__: null } }],
    [
      "throws when read",
      {
        get() {
          throw new Error("no");
        },
      },
    ],
  ])("still logs the event and request id when an error's text %s", (_, descriptor) => {
    for (const key of ["name", "message", "stack"]) {
      entries = [];
      const error = Object.defineProperty(new Error("x"), key, descriptor);
      withRequestId("id-1", () => logError("odd error", error));
      expect(entries).toEqual([
        expect.objectContaining({ level: "error", event: "odd error", requestId: "id-1" }),
      ]);
      expect(logged()).not.toContain("brien");
    }
  });

  it("stops at a cause that points back at itself", () => {
    const error = new Error("loop");
    error.cause = error;
    logError("x", error);
    expect(entries).toHaveLength(1);
  });
});

describe("request ids", () => {
  it("uses the Ray ID, or a random id when it is missing or malformed", () => {
    expect(newRequestId(withRay("8f1a2b3c4d5e6f70-SIN"))).toBe("8f1a2b3c4d5e6f70-SIN");
    expect(newRequestId(withRay("not a ray"))).toMatch(/^[0-9a-f-]{36}$/);
    expect(newRequestId()).not.toBe(newRequestId());
  });

  it("keeps concurrent requests apart", async () => {
    await Promise.all(
      ["one", "two"].map((id) =>
        withRequestId(id, async () => {
          await scheduler.wait(1);
          logError(id);
        }),
      ),
    );
    expect(entries.map((e) => [e.event, e.requestId])).toEqual([
      ["one", "one"],
      ["two", "two"],
    ]);
  });

  it.each([
    ["a page", "http://localhost/", 200],
    ["a not-found host", "http://a.b.localhost/", 404],
    ["a redirect with immutable headers", "http://www.localhost/x", 301],
    ["a missing image", "http://localhost/_img/x", 404],
  ])("are sent with %s", async (_, url, status) => {
    const res = await exports.default.fetch(url, {
      redirect: "manual",
      headers: { "cf-ray": "8f1a2b3c4d5e6f70-SIN" },
    });
    expect(res.status).toBe(status);
    expect(res.headers.get("x-request-id")).toBe("8f1a2b3c4d5e6f70-SIN");
  });
});

describe("unhandled errors", () => {
  it("answers a plain 500 and logs what escapes the router", async () => {
    vi.spyOn(env.IMAGES_BUCKET, "get").mockRejectedValue(new Error(`R2 down for ${EMAIL}`));
    const key = `tenants/${crypto.randomUUID()}/avatar/${"a".repeat(32)}.png`;
    const res = await exports.default.fetch(`http://localhost/_img/${key}`);
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("Internal Server Error");
    expect(entries).toEqual([
      expect.objectContaining({
        event: "request failed",
        requestId: res.headers.get("x-request-id"),
      }),
    ]);
    expect(entries[0].error.message).toBe("R2 down for [email]");
  });

  it("logs a loader's error once, with the request's id", async () => {
    vi.spyOn(env.DB, "prepare").mockImplementation(() => {
      throw new Error("D1 is down");
    });
    const res = await exports.default.fetch("http://someone.localhost/");
    expect(res.status).toBe(500);
    await res.text();
    expect(entries).toEqual([
      expect.objectContaining({
        event: "unhandled error",
        path: "/",
        requestId: res.headers.get("x-request-id"),
      }),
    ]);
  });

  it("does not log a 404, a thrown Response or an aborted request", async () => {
    await (await exports.default.fetch("http://localhost/nope")).text();
    const request = new Request("http://localhost/");
    const args = { context: new RouterContextProvider(), params: {} };
    handleError(new Response(null, { status: 503 }), { ...args, request });
    const aborted = new Request(request, { signal: AbortSignal.abort() });
    handleError(new Error("left"), { ...args, request: aborted });
    expect(entries).toEqual([]);
  });
});
