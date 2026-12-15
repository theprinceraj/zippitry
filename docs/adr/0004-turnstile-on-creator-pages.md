# ADR-0004: Cloudflare Turnstile may load on creator pages, only with a form that needs it

Date: 2026-12-15 · Status: accepted

## Context

No third-party script runs on `<handle>.<root>`: visitors arrive in in-app browsers, and pages must stay fast, cookieless and unblockable. But three forms there accept input from anonymous visitors and would be filled by bots: the email gate (#26), the paste-the-post-link box (#29) and the report form (#42). Turnstile is our bot check (SPEC §7), and its widget needs Cloudflare's script. Cloudflare says not to proxy or cache that script: a stale copy stops working when they update it.

## Decision

The owner approved a narrow exception.

- The only script allowed is `https://challenges.cloudflare.com/turnstile/v0/api.js` (query parameters such as `render=explicit` are fine), loaded from that URL directly.
- It loads only where one of those three forms is shown. For the email gate that is `/r/:slug` while the page is locked, has an email step and can be unlocked. Profiles without such a form, unlocked pages, the owner preview and resources without an email gate never load it, and tests assert that.
- The server verifies every token with siteverify and checks `success`, hostname and action. Without both keys the form is off: it fails closed.
- Any other third-party script, or Turnstile on another form, needs a new ADR.

## Consequences

- A visitor on a page with one of these forms makes a request to Cloudflare, which already serves the page.
- These forms need JavaScript and fail where the script is blocked; they say so. Honor gates alone keep working without it.
- The script can outlast client-side navigation: after an unlock, or a move to another page of the site without a full load, it stays in memory until the next full page load. The pages themselves do not load it.
