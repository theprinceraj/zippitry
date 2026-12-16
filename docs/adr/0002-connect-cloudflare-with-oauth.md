# ADR-0002: Connect Cloudflare with OAuth and one-bucket keys

Date: 2026-12-16 · Status: accepted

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

Proven with a live run on 2026-12-16, with the grant `account-settings.read workers-r2.write account-api-tokens.write`:

| Step | Result |
|---|---|
| Exchange the code (PKCE, no client secret) | 200, valid for an hour, no refresh token |
| List accounts | one account; this login has two, and one was chosen on the consent screen |
| Create a bucket, set and read its CORS | 200 |
| Look up the permission group ids | 200; Bucket Item Write is `2efd5506f9c8494dacb1fa10a3e7d5b6` |
| Mint an account token for that bucket only | 200, without asking for `workers-r2-bucket-item.write`; `workers-r2.write` seems to cover it |
| S3 PUT with the new key | 401 at first, 200 after 4.5 seconds |
| S3 GET on its bucket | 200 |
| S3 LIST on another bucket of the account | 403 `AccessDenied` |
| Revoke the grant | 200; seconds later the OAuth token is refused |
| S3 GET and DELETE with the key after the revoke | 200 and 204 |

Not tried: an account with R2 turned off, and a member without the role to create tokens. #34 covers both.

## Decision

- **Use OAuth and keys limited to one bucket**, as SPEC §6.1 describes.
- Ask for `account-settings.read`, `workers-r2.write` and `account-api-tokens.write`, and nothing more.
- **Read the `scope` that the token endpoint returns.** When `account-api-tokens.write` is missing, do not continue: explain which switch to turn on and offer Connect again. Say so before sending the creator to Cloudflare too.
- **Fallback B, pasting keys by hand, is the way out** for creators who cannot or will not grant it (missing role, or an account that blocks third-party apps). Fallback A is dropped: it needs more permissions and leaves us a Worker to maintain in every creator's account.
- The account-token scope is powerful while the grant lives. Use it inside the callback request, then revoke the grant, also when a step fails.

## Consequences

- A new key needs a few seconds before it works, so the probe retries on 401 for a while before it reports a failure.
- No account picker of our own is needed for the usual case: list the accounts the grant covers and ask only when there is more than one.
- #34 builds the flow, the missing-permission state and the fallback form.
- Before launch the owner makes the production client public and verifies `zippitry.com` (#46). Until then only members of our account can connect.
- A creator sees a warning shield on the consent screen. Our own page has to explain why we ask and that we give the access back.
