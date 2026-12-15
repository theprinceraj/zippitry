// The only place server code writes to the console (checked by test/console.node.test.ts). Each
// error is one JSON object, whose fields Workers Logs indexes (docs/runbooks/errors.md).
// Types for that module only; all of "node" would put Node's globals into app code.
/// <reference types="node/async_hooks" />
import { AsyncLocalStorage } from "node:async_hooks";

const requestIds = new AsyncLocalStorage<string>();

// Cloudflare's Ray ID, or a random id for cron runs and local dev, where there is none.
export function newRequestId(request?: Request): string {
  const ray = request?.headers.get("cf-ray");
  return ray && /^[\w-]{1,64}$/.test(ray) ? ray : crypto.randomUUID();
}

// Everything logged while `fn` runs, async work included, carries `id`.
export const withRequestId = <T>(id: string, fn: () => T): T => requestIds.run(id, fn);

// For a callback a stream makes after the response is returned, which would lose the id.
export const keepRequestId = <A extends unknown[], R>(fn: (...args: A) => R) =>
  AsyncLocalStorage.bind(fn);

const MAX_INPUT = 10_000;
const MAX_TEXT = 2_000;
const MAX_CAUSES = 4;
const HIDDEN = "[redacted]";

// Order matters: the first rules drop whole stretches that the later ones would only pick at.
const REDACTIONS: [RegExp, string][] = [
  // DrizzleQueryError quotes the bound values after the SQL; they run to the end of the message.
  [/\nparams:[\s\S]*/, `\nparams: ${HIDDEN}`],
  // To the end of the line: these headers hold several values, or a scheme and then the value.
  [/\b((?:set-)?cookie|(?:proxy-)?authorization)\b["']?\s*[:=][^\r\n]*/gi, `$1: ${HIDDEN}`],
  // JSON.parse quotes the text it could not read.
  [/"[\s\S]*"(?=(?:\.{3})? is not valid JSON)/, `"${HIDDEN}"`],
  // Query strings and fragments: presigned URLs, OAuth codes.
  [/([?#])[\w.~%+[\]-]+=[^\s"'<>]*/g, `$1${HIDDEN}`],
  // Form bodies (`code=...&code_verifier=...`), and the OAuth fields on their own.
  [/[\w.~%+[\]-]{1,100}=[^\s"'<>&]*(?:&[\w.~%+[\]-]{1,100}=[^\s"'<>&]*)+/g, HIDDEN],
  [/\b(code|code_verifier|state)=[^\s"'<>&]+/g, `$1=${HIDDEN}`],
  [/:\/\/[^\s/@]+@/g, `://${HIDDEN}@`],
  [
    /[^\s"<>()[\],;:=/\\@]{1,64}(?:@|%40)[^\s"'<>()[\],;:=/\\@]{1,255}\.\p{L}[\p{L}\d-]+/giu,
    "[email]",
  ],
  [/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, `$1 ${HIDDEN}`],
  [
    /((?:secret|token|password|api[_-]?key|access[_-]?key|signature)[\w-]*["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi,
    `$1${HIDDEN}`,
  ],
  // Any other long run with a digit in it: keys, hashes, session tokens. Uuids are shorter.
  [/(?<![\w-])(?=[\w-]*\d)[\w-]{40,}/g, HIDDEN],
];

// An error's name, message and stack can be set to anything, whatever their types say.
const textOf = (value: unknown) => (typeof value === "string" ? value : "");

function redact(text: unknown): string {
  let out = textOf(text).slice(0, MAX_INPUT);
  for (const [pattern, replacement] of REDACTIONS) out = out.replace(pattern, replacement);
  return out.length > MAX_TEXT ? `${out.slice(0, MAX_TEXT)}…` : out;
}

// Only the "at ..." lines: a stack starts with the raw message, which may span lines itself.
function frames(error: Error): string {
  const stack = textOf(error.stack);
  const message = textOf(error.message);
  const start = stack.indexOf(message);
  const lines = stack.slice(start < 0 ? 0 : start + message.length).split("\n");
  return redact(lines.filter((line) => /^\s+at /.test(line)).join("\n"));
}

type ErrorFields = { name: string; message: string; stack?: string; cause?: ErrorFields };

// Other properties an error may carry (a query's `params`, a response body) are never read.
function describe(error: unknown, depth = 1): ErrorFields {
  if (!(error instanceof Error)) {
    // A thrown object is only named: its contents are unknown.
    return { name: typeof error, message: typeof error === "string" ? redact(error) : "" };
  }
  const fields: ErrorFields = {
    name: redact(error.name),
    message: redact(error.message),
    stack: frames(error),
  };
  if (error.cause !== undefined && depth < MAX_CAUSES) {
    fields.cause = describe(error.cause, depth + 1);
  }
  return fields;
}

// `event` is a fixed text, so equal errors group together: anything that varies goes in `context`.
// Errors and context are redacted, but never pass an email, a token or a signed URL on purpose.
export function logError(
  event: string,
  error?: unknown,
  context: Record<string, string | number | undefined> = {},
) {
  const base = { level: "error", event, requestId: requestIds.getStore() };
  let entry: Record<string, unknown> = {};
  try {
    for (const [key, value] of Object.entries(context)) {
      entry[key] = typeof value === "string" ? redact(value) : value;
    }
    Object.assign(entry, base);
    if (error !== undefined) entry.error = describe(error);
  } catch {
    // Logging must never be what breaks a request (an error whose `message` getter throws).
    entry = { ...base, error: { name: "unreadable", message: "" } };
  }
  console.error(entry);
}
