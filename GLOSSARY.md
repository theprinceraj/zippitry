---
documentLanguage: en
---

# Glossary

One entry per term: definition, boundaries, one resolved ambiguity. Agents write here the moment a term is settled. Vocabulary here is law for all specs, tickets, and code naming. Ship-specific terms only: a concept any sea chart carries does not get an entry.

## Creator
- Definition: the person who owns a workspace and publishes resources.
- Boundary: is the signed-in owner, not the visitor.
- Avoid: "user" when the creator is meant (`users` is the auth table for anyone who signs in).
- Resolved ambiguity: one creator owns exactly one workspace in v1.

## Workspace (tenant)
- Definition: a creator's isolated space, served at `<handle>.<root>`; the row in `tenants`.
- Boundary: is the unit of data isolation (`tenant_id`), not a team; v1 has no members besides the owner.
- Avoid: "organization", "account", "site".
- Resolved ambiguity: code says `tenant`/`tenantId`; UI copy says "workspace" only where needed, otherwise "your page".

## Soft delete
- Definition: marking a row deleted instead of removing it: `deleted_at` on `users` and `auth_accounts`, `status = 'deleted'` on `tenants`.
- Boundary: a soft-deleted user's email and provider accounts are free to sign up again; a deleted workspace keeps its handle forever. Sessions are always hard-deleted.
- Avoid: "archive", "deactivate".
- Resolved ambiguity: "delete" on users, auth accounts and workspaces means soft delete unless stated otherwise.

## Handle hold
- Definition: a handle a workspace renamed away from, kept for that workspace for 30 days; a row in `handle_holds`.
- Boundary: to everyone else the handle is taken; the workspace itself can take it back. At most 5 per workspace at once.
- Avoid: "reserved handle" (that is a name nobody can claim, SPEC §9), "redirect".
- Resolved ambiguity: a hold expires; a deleted workspace's current handle is never reused.

## Visitor
- Definition: an anonymous person viewing a creator's public pages and passing gates.
- Boundary: never has an account; identified only by the unlock cookie.
- Avoid: "follower", "fan", "user".
- Resolved ambiguity: an email captured by an email gate makes a lead, not an account.

## Resource
- Definition: one publishable item (blocks + files + gates) at `<handle>.<root>/r/<slug>`.
- Boundary: is the thing being unlocked, not a single file.
- Avoid: "post" (that means a social-media post), "asset", "drop".
- Resolved ambiguity: a resource may have zero files (prompt/text only).

## Gate
- Definition: one condition a visitor completes to unlock a resource (`follow`, `like`, `email`).
- Boundary: all gates on a resource must be completed (AND), shown as numbered steps.
- Avoid: "lock", "wall", "task".
- Resolved ambiguity: social gates are honor gates in v1.

## Honor gate
- Definition: a gate where we open the platform's follow/like/subscribe page and trust that the visitor did it; the step completes after a short delay.
- Boundary: never calls a platform API; bypassable by design.
- Avoid: "verified", "checked" in UI copy for these gates.
- Resolved ambiguity: YouTube subscribe is also an honor gate (decided 2026-12-12).

## Gate modal
- Definition: the dialog on a locked resource page that lists its gates as numbered steps and posts the unlock.
- Boundary: shown only while the visitor's `zp_u` does not cover the resource; it never holds gated content.
- Avoid: "paywall", "popup".
- Resolved ambiguity: a completed step only means its link was opened (without JavaScript, that the visitor ticked "Done"); the modal never says a step was verified, nor that nobody checks (decided 2026-12-24, #179).

## Lead
- Definition: an email address a visitor gave at a resource's email gate; a row in `leads`, owned by the workspace.
- Boundary: one per address per existing resource; unverified, and not an account or a newsletter subscription.
- Avoid: "subscriber", "signup", "contact".
- Resolved ambiguity: deleting a resource keeps its leads, detached and with the resource's title at that moment (owner's decision, 2026-12-15, #26).

## Report
- Definition: a visitor's anonymous message to us that a creator's page or one of its resources breaks the rules; a row in `reports`, sent from `<handle>.<root>/report`.
- Boundary: for admins only. The creator is not told about it, and nothing that identifies the visitor is stored.
- Avoid: "flag", "complaint", "ticket".
- Resolved ambiguity: deleting a resource keeps its reports, detached and with the resource's title at that moment, as with leads (#42).

## Suspension
- Definition: an admin's reversible takedown of a workspace or one resource (`status = 'suspended'`), recorded in `admin_audit`. A restore ends it.
- Boundary: only an admin lifts it; the creator can neither publish nor delete what is suspended.
- Avoid: "ban", "block", "delete".
- Resolved ambiguity: restoring a resource returns it to the status it was suspended from, so a draft stays a draft (#43).

## Lock badge
- Definition: the "Locked" marker on a resource card on a creator's profile, shown when the resource has at least one gate.
- Boundary: says the resource has gates, not whether this visitor has unlocked it; the profile is the same for every visitor.
- Avoid: "paywall", "premium".
- Resolved ambiguity: a resource without gates gets no badge (decided 2026-12-15, #21).

## Owner preview
- Definition: `app.<root>/resources/:id/preview`, a creator's own resource shown as its public page shows it, in any status (drafts included), marked "Preview — not public".
- Boundary: shows what a visitor sees before unlocking, so gated blocks are Locked there too; it is never public, cached or indexed.

## Unlock
- Definition: the moment all gates on a resource are completed; recorded in the signed `zp_u` cookie on the creator's subdomain.
- Boundary: per resource, per browser; not an account entitlement.
- Avoid: "purchase", "access grant".
- Resolved ambiguity: the cookie lasts 30 days.

## File list
- Definition: the block that shows a resource's uploaded files with their sizes and download links.
- Boundary: holds no files of its own; every file list on a resource shows all of that resource's files. A visitor can download exactly the files their page shows.
- Avoid: "attachments", "downloads block".
- Resolved ambiguity: `gated` hides the list, not single files: next to an open file list, a gated one protects nothing. A new file list starts gated, and so counts one without the flag; a public one downloads without an unlock even when the resource has gates (confirmed by the owner 2026-12-15, #31).

## Bundle
- Definition: the zip of all of a resource's ready files behind "Download all"; a `files` row of kind `bundle`.
- Boundary: built by the creator's browser, at most one per resource, removed as soon as those files change; never listed as a file.
- Avoid: "archive", "package".
- Resolved ambiguity: UI copy says "Download all" or "the zip"; "bundle" is for code and specs. In trial storage it counts toward the 50 MB.

## Uploaded image
- Definition: an image uploaded into an image block; a `files` row of kind `media` (PNG, JPEG, WebP or GIF, at most 10 MB), shown through a 1 h signed URL.
- Boundary: never listed in a file list, zipped into a bundle or served by `/d/`. An image block holds only an uploaded image, never a link (#143).
- Avoid: "media file" in UI copy.
- Resolved ambiguity: removing it from the document starts a 3 h grace (`unused_since`); undo within it restores the image, after it the image is deleted.

## Post link
- Definition: a URL of a creator's social post (X, Instagram, TikTok, YouTube) linked to a resource in `resource_posts`.
- Boundary: used for "paste the post link" matching and attribution; not a gate.
- Avoid: "source link", "tweet" (platform-specific).
- Resolved ambiguity: matching is by platform + post ID within one workspace.

## Visitor event
- Definition: one counted action on a creator's public pages (`view`, `gate_step_click`, `unlock`, `download`, `prompt_copy`, `email_captured`, `match_success`, `match_fail`), written by the server to Analytics Engine (SPEC §8a).
- Boundary: says what happened to which resource, never who did it; bots and the owner preview are not counted. Our own product analytics (PostHog) are separate.
- Avoid: "hit", "tracking event".

## Share link
- Definition: the address of a creator's profile or published resource with `?s=x|ig|tt|yt`, one per platform, so visits through it are counted under that source (SPEC §8a).
- Boundary: made from the page's address, never stored; not a post link, which points to a social post.
- Avoid: "tracking link", "campaign link".

## Source
- Definition: the platform a visitor came from: `x`, `ig`, `tt` or `yt`, from a share link's `?s=`, else a known referrer, else unknown.
- Boundary: not the post: the exact post is known only after "paste the post link", and travels as `?p=`.
- Avoid: "channel", "UTM".

## Trial storage
- Definition: up to 50 MB of a creator's files kept on our R2 before they connect Cloudflare.
- Boundary: moved automatically to the creator's bucket on connect (the migration job, SPEC §6.4), then deleted from ours an hour later.
- Avoid: "free tier".
- Resolved ambiguity: avatars and covers are not trial storage; they always live on our R2.

## Reservation
- Definition: the declared size of an upload, added to `tenants.trial_bytes_used` when its URL is signed, before any byte arrives.
- Boundary: replaced by the real size once a HEAD confirms the upload; given back when the pending deletion of a removed, failed or never confirmed upload is carried out.
- Avoid: "usage" for reserved bytes that never arrived.
- Resolved ambiguity: `trial_bytes_used` counts reservations and confirmed files together (decided 2026-12-15, #30).

## Pending deletion
- Definition: a removed file whose object, in our bucket or the creator's, is still to be deleted; a row in `file_deletions`.
- Boundary: the creator no longer sees the file, but a trial file's bytes stay reserved until the object is gone, at the earliest an hour after the upload was signed.
- Avoid: "soft delete" (the file cannot come back), "trash".
- Resolved ambiguity: "removed" means gone from the creator's list, not yet gone from storage (decided 2026-12-15, #30).

## Connect Cloudflare
- Definition: the one-time Cloudflare OAuth flow that creates the creator's bucket, CORS and bucket-scoped R2 keys, after which the OAuth token is discarded.
- Boundary: we keep only the encrypted bucket-scoped keys (`storage_conns`).
- Avoid: "link storage", "BYO setup".
- Resolved ambiguity: a broken connection (keys revoked, bucket gone) is shown as "Reconnect", never as an R2 error to visitors.

## Probe
- Definition: writing, reading and deleting the small object `.zippitry-probe` in a creator's bucket, to prove that the stored key works there.
- Boundary: checks the key and the bucket, not the bucket's CORS policy.
- Avoid: "ping", "test upload" in code and specs (UI copy may say "test upload" or "test file").

## Dev sign-in
- Definition: `/_dev/login` on `app.<root>`, which signs in as a test user named in the form (default "Test Creator") without any provider.
- Boundary: local dev only: needs the `/_dev/ui` build gate and `ROOT_DOMAIN` `localhost` at runtime, so PR previews, staging and production 404. Dev users have a `<name>@dev.invalid` email and no `auth_accounts`.
- Avoid: "test login", "backdoor".
- Resolved ambiguity: it is for local and agent testing only, never a sign-in method creators see.

## Onboarding
- Definition: `/onboarding` on `app.<root>`, where a signed-in user claims a handle and so creates their workspace.
- Boundary: happens once per user; a user with a workspace never sees it again, and one without a workspace cannot reach any other dashboard page.
- Avoid: "sign-up", "registration" (signing in already created the user).
- Resolved ambiguity: the handle is changed later in `/settings`, not by re-running onboarding.

## Block
- Definition: one unit of a resource's content in the BlockNote editor (paragraph, heading, list item, image, ...), stored in `resources.blocks` as BlockNote's document JSON.
- Boundary: a resource's blocks are its whole body; title, summary and cover are metadata, not blocks.
- Avoid: "section", "widget".
- Resolved ambiguity: custom blocks (prompt, steps, callout, ...) are still blocks, with their own `type`.

## Block renderer
- Definition: the visitors' read-only view of a resource's blocks (`app/components/blocks/block-renderer.tsx`): plain React rendered on the server, never BlockNote.
- Boundary: it renders only what parses; unknown block types, bad props and disallowed links are dropped, not shown raw.
- Avoid: "viewer", "read-only editor".

## Gated block
- Definition: a custom block whose `gated` prop is true (the lock control in the editor); visitors see it only when their unlock cookie covers the resource. The block renderer leaves it (and its children) out, showing a gated placeholder that reads "Locked", unless the server tells it the visitor unlocked; `/r/:slug` does so only from a valid `zp_u` cookie.
- Boundary: a per-block flag; which gates unlock the resource is set by its gates, not by the block.
- Avoid: "locked block", "private block".
- Resolved ambiguity: a block that is not gated is public on `/r/:slug` even when the resource has gates. New blocks start public, except file lists, which start gated. On a resource without gates a gated block stays locked for everyone (confirmed by the owner 2026-12-15, #31).
