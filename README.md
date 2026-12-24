# Zippitry

Creators share resources (prompts, guides, files) behind follow, like or email gates. Creator files live in each creator's own Cloudflare R2; the app runs on Cloudflare Workers.

See [docs/SPEC.md](docs/SPEC.md).

## Environments

| Environment | Worker | Root domain | D1 | R2 trial bucket | R2 images bucket |
|---|---|---|---|---|---|
| local (`npm run dev`, tests) | — | `localhost` | `zippitry-local` (simulated) | `zippitry-trial-local` (simulated) | `zippitry-images-local` (simulated) |
| staging (`main`, PR previews) | `zippitry-staging` | `zippitry-staging.zippitry.workers.dev` | `zippitry-staging` | `zippitry-trial-staging` | `zippitry-images-staging` |
| production (release tag) | `zippitry-production` | `zippitry.com` (routes in #46) | `zippitry-production` | `zippitry-trial-production` | `zippitry-images-production` |

Locally, open `http://localhost:5173` (marketing), `http://app.localhost:5173` (dashboard) and `http://<handle>.localhost:5173` (creator site). Staging and PR previews are on `workers.dev`, which has no subdomains, so they show only marketing (previews also `/_dev/ui`). Test the dashboard, sign-in and creator pages locally.

Database: the schema lives in `app/server/db/schema.ts`. After changing it, run `npm run db:generate` to write a migration to `migrations/` and commit that migration with the change. `npm run db:migrate:local` applies migrations to the local D1; tests apply them automatically.

GitHub Actions deploys: each PR gets a preview URL comment (`preview.yml`), `main` deploys to staging and a `v*` tag on `main` deploys to production after the owner approves (`deploy.yml`). Both apply D1 migrations before deploying; previews never do.

The environment is chosen at build time by the Vite plugin, not with `wrangler --env`. Always set `CLOUDFLARE_ENV` before a build you deploy; a build without it is for local use only. To deploy by hand:

```sh
CLOUDFLARE_ENV=staging npm run build
npx wrangler deploy            # staging; or `npx wrangler versions upload` for a preview URL

CLOUDFLARE_ENV=production npm run build
npx wrangler deploy            # production (no preview URLs)
```

Previews are versions of `zippitry-staging`, so they use the staging D1 and buckets. A version upload needs the Worker to exist, so deploy staging once first.

### Creating the Cloudflare resources

One-off, already done for the current account. Rerun on a new account and put the printed D1 and KV ids in `wrangler.jsonc`:

```sh
npx wrangler login
npx wrangler d1 create zippitry-staging
npx wrangler d1 create zippitry-production
npx wrangler r2 bucket create zippitry-trial-staging
npx wrangler r2 bucket create zippitry-trial-production
npx wrangler r2 bucket create zippitry-images-staging
npx wrangler r2 bucket create zippitry-images-production
npx wrangler kv namespace create zippitry-staging
npx wrangler kv namespace create zippitry-production
npx wrangler queues create zippitry-jobs-staging
npx wrangler queues create zippitry-jobs-production
```
