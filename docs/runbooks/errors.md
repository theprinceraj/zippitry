# Runbook: errors

How to find an error in production or staging, and how errors become GitHub issues (ADR-0001). Cloudflare facts below were checked against its docs on 2026-12-16; each section links its source.

## What is logged

`observability.enabled` in `wrangler.jsonc` sends everything the Worker logs to [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) (both environments inherit it, at the default 100% sampling). Every error goes through `logError` in `app/server/log.ts` as one JSON object:

| Field | Meaning |
|---|---|
| `level` | always `error` |
| `event` | fixed text naming what failed, for example `saving a lead failed` |
| `requestId` | the request's `cf-ray` header (looks like `8f1a2b3c4d5e6f70-SIN`), or a random uuid for cron runs |
| `error.name`, `error.message`, `error.stack`, `error.cause` | the error, redacted |
| others | safe context such as `path`, `status`, `resourceId` |

Two events mean nobody handled the error: `unhandled error` (a loader, action or render threw; the visitor saw the error page) and `request failed` (it escaped the router; the visitor got a plain 500).

`logError` removes SQL values, emails, query strings, bearer tokens and long random strings. That is a safety net: when adding a call, still leave personal data and secrets out. Cloudflare adds its own invocation log per request, with the URL and the visitor's IP address, and redacts only what its rules recognise, so never put an email or a lasting secret in a URL. Sign-in callback URLs carry a one-time code. It is normally spent by the time a log is read; after a refused callback (`bad_state`) it is not, but it cannot be used without our PKCE verifier, which is never logged.

`error.stack` may point at lines of the built bundle instead of our source files; the function names still tell where it happened.

Logs are kept for **7 days**. Copy what matters into the GitHub issue; a link to a log dies after a week.

## Find an error by request id

Every answer from the Worker has an `x-request-id` header with the same id as the log. Ask the reporter for it (browser dev tools > Network > the failed request > Response Headers), plus the time. Files under `/assets` and other static files are served without the Worker and have no id. A page the browser had cached shows the id of the request that first rendered it.

**Dashboard** ([Query Builder](https://developers.cloudflare.com/workers/observability/query-builder/)):

1. Cloudflare dashboard > **Observability** (account level).
2. Pick a time range that covers the report.
3. Add the filter `requestId` · Equals · `<the id>`. This is our own field; Cloudflare's `$metadata.requestId` is a different id.
4. Open the **Invocations** tab to see everything that request logged.

No result means the Worker logged no error for it. Paste the id into **Search** instead to find the request itself.

**Terminal**, live only (`wrangler tail` shows requests made while it runs, never past ones). Start it, then repeat the failing action:

```sh
npx wrangler tail zippitry-production --format json | grep "<the id, or an event name>"
npx wrangler tail zippitry-production --format pretty   # everything, readable
```

Use `zippitry-staging` for staging. The id is new on every request, so when you cannot know it beforehand, search for the event or the path.

## Saved queries

The `$workers.*` names are the ones in Cloudflare's [invocation log fields](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#invocation-log-fields). Save these once in the Query Builder with **Save Query**. They are shared by everyone on the Cloudflare account.

**`Zippitry errors by event`**

| Setting | Value |
|---|---|
| Visualization | Count |
| Filter | `$workers.scriptName` · Equals · `zippitry-production` |
| Filter | `level` · Equals · `error` |
| Group By | `event` |
| Order By | Count, desc |
| Limit | 50 |
| Time range | last 7 days |

To split one event into distinct errors, add the filter `event` · Equals · `<event>` and group by `error.message`.

**`Zippitry failed invocations`**: failures our code cannot log itself, such as running out of CPU or memory, and failed cron runs.

| Setting | Value |
|---|---|
| Visualization | Count |
| Filter | `$workers.scriptName` · Equals · `zippitry-production` |
| Filter | `$workers.outcome` · Does not equal · `ok` |
| Filter | `$workers.outcome` · Does not equal · `canceled` (the visitor left) |
| Group By | `$workers.outcome` |
| Time range | last 7 days |

## Weekly digest

Once a week, on a fixed day: logs last 7 days, so a skipped week loses errors for good.

1. Run both saved queries over the last 7 days.
2. Take each `event`, and each distinct `error.message` under `unhandled error` and `request failed`. One cause is one issue, however often it happened.
3. Search the repo's issues for the event text, open and closed. If an open issue covers it, comment with this week's count. If a closed one does, reopen it.
4. Otherwise open an issue with the **Bug** template, titled `<event>: <error.message, shortened>`:
   - *What happened*: the event, the count over the week, first and last time, one `requestId`, and the `error` object pasted from the log. Read it first: the repo's issues must not contain an email, a token or a creator's private data.
   - *What should happen*: the SPEC section for that path, or "no error".
   - *Steps to reproduce*: the method and `path`, or "cron run".
   - *Environment*: production or staging.
5. An error that needs no fix is still a defect in the log: open an issue to stop logging it, so the digest stays short.

A spike or a broken sign-in, unlock or upload should not wait for the digest: open the issue when you see it.

## Owner, by hand

- [ ] Create the two saved queries above (dashboard only; nothing in this repo creates them). Check that `event` and `error.message` are offered as fields, which needs at least one logged error.
- [ ] Put the weekly digest in a calendar.
- [ ] After the first production deploy, check that **Observability** shows requests for `zippitry-production`.

Optional, not turned on: Cloudflare can notify instead of waiting for the digest, with [Workers Issues](https://developers.cloudflare.com/workers/observability/issues/) (groups failures; an automation sends them to a webhook or chat) or an [alert monitor](https://developers.cloudflare.com/notifications/monitors/) (emails you when a log count passes a threshold). Both are set up in the dashboard. Issues must also be set in `wrangler.jsonc` (`observability.issues.enabled`), or the next deploy turns it off.
