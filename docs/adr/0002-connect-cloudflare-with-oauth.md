# ADR-0002: Connect Cloudflare with OAuth and one-bucket keys

Date: 2026-12-16 · Status: proposed, until the live test below passes

## Context

Creators keep their files in their own R2 (SPEC §6.1). We want one click: use OAuth once to create a bucket, set its CORS and mint S3 keys limited to that bucket, then throw the OAuth token away. SPEC §12 item 3 asked whether Cloudflare's OAuth scopes allow that. The fallbacks were a storage Worker in the creator's account (A) and pasting keys by hand (B).

## Evidence

Documented by Cloudflare (checked 2026-12-16):

- Any account can register an OAuth client, under Manage account > OAuth clients or with `POST /accounts/{id}/oauth_clients`. Clients start private: only members of the owning account can authorize them. Going public needs a verified domain and cannot be undone ([docs](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/)).
- Authorization code flow with a client secret, PKCE, or both. Endpoints are `auth`, `token`, `revoke` and `userinfo` under `https://dash.cloudflare.com/oauth2/`.
- Account API tokens can be created with an OAuth token, limited to the permissions that the OAuth grant itself has ([changelog, 2026-10-01](https://developers.cloudflare.com/changelog/post/2026-10-01-account-api-token-provisioning/)).
- A token can be limited to one bucket with the resource `com.cloudflare.edge.r2.bucket.<account>_default_<bucket>`. Its S3 access key is the token's id, and the secret is the SHA-256 of its value ([docs](https://developers.cloudflare.com/r2/api/tokens/)).
- Creating account tokens needs the Super Administrator or API Token Provisioning role.
- R2's temporary credentials last at most 7 days and need a long-lived parent token, so they do not replace the minted key.

Seen on our own account, with a private client registered for this spike:

- The scopes offered include every one we need: Account Settings (Read, Edit), Workers R2 Storage (Read, Edit), Workers R2 Storage Bucket Item (Read, Edit) and Account API Tokens (Edit). Nearly every API permission is offered, in 13 groups.
- The consent screen asks which accounts to share, so Cloudflare already provides an account picker.
- **Account API Tokens is shown as a "Sensitive scope" and is off by default, even when the client marks it required.** A creator who just presses Authorize grants everything except the permission we need most.
- A private client's consent screen warns that the app "has not verified ownership of any domain".

Still to prove with a live run: which R2 scope the minted key needs the grant to hold, that CORS works with the same grant, that the key works on its bucket and is refused on others, and that it outlives the revoked grant.

## Decision

- **Use OAuth and keys limited to one bucket**, as SPEC §6.1 describes.
- Ask for `account-settings.read`, `workers-r2.write` and `account-api-tokens.write`; add `workers-r2-bucket-item.write` only if the live run shows that minting needs it.
- **Read the `scope` that the token endpoint returns.** When `account-api-tokens.write` is missing, do not continue: explain which switch to turn on and offer Connect again. Say so before sending the creator to Cloudflare too.
- **Fallback B, pasting keys by hand, is the way out** for creators who cannot or will not grant it (missing role, or an account that blocks third-party apps). Fallback A is dropped: it needs more permissions and leaves us a Worker to maintain in every creator's account.
- The account-token scope is powerful while the grant lives. Use it inside the callback request, then revoke the grant, also when a step fails.

## Consequences

- #34 builds the flow, the missing-permission state and the fallback form.
- Before launch the owner makes the production client public and verifies `zippitry.com` (#46). Until then only members of our account can connect.
- A creator sees a warning shield on the consent screen. Our own page has to explain why we ask and that we give the access back.
