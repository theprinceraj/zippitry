# Zippitry — Agent & Human Shipyard

Zippitry lets creators publish resources behind follow/like/email gates on `<handle>.<root>`. Product and technical source of truth: `docs/SPEC.md`. This file holds only the rules that cannot be looked up there or in code.

## How work flows (do these in order)

1. **Pick one issue.** Run `node scripts/board.mjs promote`, then `node scripts/board.mjs ready`, and take the first Ready issue unless the owner named one. Work comes only from GitHub issues in `theprinceraj/zippitry` (milestones = phases, see SPEC §11). If a change has no issue, open one first using a template in `.github/ISSUE_TEMPLATE/`. Done when you have an issue number. Why: the issue carries the acceptance criteria the reviewer checks against; `promote` moves issues whose "Depends on" issues are all closed from Backlog to Ready, which GitHub's board workflows cannot do.
2. **Mark it started and branch.** Run `node scripts/board.mjs start <n>`, then branch `<issue-number>-<short-slug>` from an up-to-date `main`. Never commit to `main`. Done when the board shows the issue In progress. Why: the owner reads the board to see what is being worked on; `main` is protected and deploys to staging.
3. **Ask before you build.** Read the issue, the SPEC sections and ADRs it cites, then ask the owner about anything they leave open (behavior, edge cases, naming, UX, data shape) before writing code. Ask as many questions as you need, and ask again whenever a new doubt comes up mid-work. Record each answer in the issue (a comment, or edit the acceptance criteria). If something already decided must change, update SPEC or write an ADR as well. Done when no open question remains. Why: a wrong guess becomes a bug the owner finds in review or in production; a question costs one message, and the answer, once recorded, saves the next agent from asking again.
4. **Stay inside the issue.** One PR per issue, ideally < 400 changed lines excluding lockfiles and generated migrations. If the work grows, split it into a new issue instead of widening the PR. Why: small PRs are what keep an AI-built product from accumulating bugs; the owner reviews every PR.
5. **Prove it.** Run typecheck, lint and tests locally (`npm run check` once it exists) and add tests for the behavior in the acceptance criteria. Done when all pass and each criterion is ticked in the PR body.
6. **Open the PR** with `.github/pull_request_template.md`, linking `Closes #<n>`. The owner merges; agents never merge, approve, or push to `main`.

## Architecture principles (violations block review)

- **Tenant scope on every tenant query.** Tenant-owned tables are read and written only through `app/server/repo/**`, whose functions take `TenantScope` first. Cross-tenant access uses the explicit `PLATFORM_SCOPE` and appears only in admin code and background jobs. Enforced by `test/tenant-access.node.test.ts`. Why: D1 has no row-level security; this is the only isolation between creators.
- **The Worker never carries creator file bytes.** Uploads and downloads use presigned R2 URLs straight between browser and bucket. Allowed exceptions: the 50 MB trial migration job and avatar/cover images (≤ 1 MB, our R2). Why: creators bring their own R2 so our costs stay flat.
- **Creator R2 secrets never leave the server.** Decrypt only inside the request that signs a URL; never log, return, or put them in client bundles. Why: a leak exposes a creator's bucket.
- **No third-party scripts on `<handle>.<root>`.** Creator analytics are written server-side to Analytics Engine; PostHog loads only on `app.<root>` and the marketing site. One exception (ADR-0004): Cloudflare Turnstile, only where the email gate, paste-the-post-link or report form is shown. Why: visitors arrive in in-app browsers; pages must stay fast, cookieless and unblockable.
- **Gated content never renders before unlock.** Gated blocks and `/d/:fileId` check the signed unlock cookie on the server; hiding with CSS/JS is not gating. Why: page source is readable by anyone.
- **Honor gates are labelled honestly.** No v1 gate calls a social-platform API; creator UI must not claim a follow/like was verified. Why: misleading creators is a product-trust bug.

## Project conventions

- Stack decisions and their reasons live in `docs/SPEC.md` §2–3 and `docs/adr/`. Adding a runtime dependency not listed there needs an ADR. Why: agents otherwise pull in overlapping libraries (e.g. the deprecated `arctic`).
- Every D1 schema change ships as a Drizzle-generated migration in the same PR as the code using it. Why: preview, staging and prod each have their own D1 and apply migrations in CI.
- Local dev uses `*.localhost` subdomains (`app.localhost`, `<handle>.localhost`); never hard-code the root domain, read it from config. Why: the production domain is undecided (SPEC §12).
- Commits and PRs carry no AI-attribution trailers or footers.

## Shared background

- Product + technical spec: `docs/SPEC.md`
- Decision records: `docs/adr/` (one file per load-bearing decision, numbered)
- Runbooks: `docs/runbooks/` (`errors.md`: find an error by request id, weekly error digest)
- Brand: `docs/brand/` (logo for light and dark backgrounds, 1024 px icon); in the app use `app/components/logo.tsx`
- Glossary: `GLOSSARY.md` — on term conflicts GLOSSARY.md wins; record a new term the moment it settles.
- Scripts: `scripts/` — repo automation. `board.mjs` keeps the Project board in sync (needs `gh` with the `project` scope).

## Project board

Board: https://github.com/users/theprinceraj/projects/2. Columns: Backlog → Ready → In progress → In review → Done. Only issues are cards; a PR moves its issue's card through `Closes #<n>`. GitHub workflows handle: new issues → Backlog, PR linked → In review, changes requested → In progress, merged/closed → Done, reopened → Ready. `scripts/board.mjs` handles the rest (steps 1–2 above). When writing a new issue, list blocking issues under a `Depends on` heading (`##` or `###`, as the issue form makes) as `- #<n>`; `promote` reads only that heading.

## Agent guide

- Delivery follows plan → execute → review → verify. `/oh-my-claudecode:launch` is an optional governed pipeline; invoke it explicitly.
- When a deferred surface first appears (`docs/standards/`, `docs/business/`, `design-system/`, `.omc/skills/`, `scripts/`), add an index line for it here in the same change.
