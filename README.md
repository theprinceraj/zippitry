# Zippitry

Creators share resources (prompts, guides, files) behind follow, like or email gates. Creator files live in each creator's own Cloudflare R2; the app runs on Cloudflare Workers.

See [docs/SPEC.md](docs/SPEC.md).

## Environments

| Environment | Worker | D1 | R2 trial bucket |
|---|---|---|---|
| local (`npm run dev`, tests) | — | `zippitry-local` (simulated) | `zippitry-trial-local` (simulated) |
| staging (`main`, PR previews) | `zippitry-staging` | `zippitry-staging` | `zippitry-trial-staging` |
| production (release tag) | `zippitry-production` | `zippitry-production` | `zippitry-trial-production` |

GitHub Actions deploys: each PR gets a preview URL comment (`preview.yml`), `main` deploys to staging and a `v*` tag on `main` deploys to production after the owner approves (`deploy.yml`). Both apply D1 migrations before deploying; previews never do. To deploy by hand:

The environment is chosen at build time by the Vite plugin, not with `wrangler --env`. Always set `CLOUDFLARE_ENV` before a build you deploy; a build without it is for local use only.

```sh
CLOUDFLARE_ENV=staging npm run build
npx wrangler deploy            # staging; or `npx wrangler versions upload` for a preview URL

CLOUDFLARE_ENV=production npm run build
npx wrangler deploy            # production (no preview URLs)
```

Previews are versions of `zippitry-staging`, so they use the staging D1 and bucket. A version upload needs the Worker to exist, so deploy staging once first.

### Creating the Cloudflare resources

One-off, already done for the current account. Rerun on a new account and put the printed D1 ids in `wrangler.jsonc`:

```sh
npx wrangler login
npx wrangler d1 create zippitry-staging
npx wrangler d1 create zippitry-production
npx wrangler r2 bucket create zippitry-trial-staging
npx wrangler r2 bucket create zippitry-trial-production
```
