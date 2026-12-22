import { type RouteConfig, index, route } from "@react-router/dev/routes";

import { ARTICLES, articlePath } from "./lib/articles";

export default [
  index("routes/home.tsx"),
  // Gated in its loader: 404 outside local dev and PR previews.
  route("_dev/ui", "routes/dev-ui.tsx"),
  // Same gate as /_dev/ui (app.<root> only): signs in as a test user without a provider.
  route("_dev/login", "routes/dev-login.tsx"),
  // Resource route: POST sets or clears the theme cookie.
  route("_theme", "routes/theme.ts"),
  // app.<root> only (SPEC §10): the sign-in page, and POST to end the session.
  route("login", "routes/login.tsx"),
  route("sign-out", "routes/sign-out.ts"),
  // app.<root> only: claim a handle and create the workspace, once per user.
  route("onboarding", "routes/onboarding.tsx"),
  // app.<root> only: edit the workspace's profile, handle and socials.
  route("settings", "routes/settings.tsx"),
  // app.<root> only: connect the workspace's own R2 bucket (POST starts OAuth or takes keys).
  route("storage", "routes/storage.tsx"),
  // app.<root> only: edit, publish, cover and delete one of the workspace's resources.
  route("resources/:id", "routes/resource.tsx"),
  // app.<root> only: the creator's own resource as its public page shows it, in any status.
  route("resources/:id/preview", "routes/resource-preview.tsx"),
  // app.<root> only: presigned uploads of the resource's files (POST, JSON).
  route("resources/:id/files", "routes/resource-files.ts"),
  // app.<root> only: the workspace's leads, and all of them as a CSV download.
  route("leads", "routes/leads.tsx"),
  route("leads/export", "routes/leads-export.ts"),
  // app.<root> only: the workspace's stats and the share links of its page.
  route("stats", "routes/stats.tsx"),
  // app.<root> only, for admins: reports, counts and the latest actions; what is suspended now.
  route("admin", "routes/admin.tsx"),
  route("admin/suspended", "routes/admin-suspended.tsx"),
  // <handle>.<root> only: a published resource's public page.
  route("r/:slug", "routes/public-resource.tsx"),
  // <handle>.<root> only: a file's download, as a redirect to a presigned URL.
  route("d/:fileId", "routes/download.ts"),
  // <handle>.<root> only: report the page or one of its resources to us.
  route("report", "routes/report.tsx"),
  // <handle>.<root> only: counts a copied prompt or an opened gate step (POST).
  route("api/e", "routes/visitor-event.ts"),
  // Sign in with Google: start (redirect to Google) and callback.
  route("auth/google", "routes/auth-google.ts"),
  route("auth/google/callback", "routes/auth-google-callback.ts"),
  // Sign in with X: start (redirect to X) and callback.
  route("auth/x", "routes/auth-x.ts"),
  route("auth/x/callback", "routes/auth-x-callback.ts"),
  // Connect Cloudflare: callback. POST /storage starts it.
  route("auth/cloudflare/callback", "routes/auth-cloudflare-callback.ts"),
  // <root> only (the marketing site): the privacy policy and the terms of service.
  route("privacy", "routes/privacy.tsx"),
  route("terms", "routes/terms.tsx"),
  // <root> only: the blog, one module per article, and what crawlers read.
  route("blog", "routes/blog.tsx"),
  ...ARTICLES.map(({ slug }) => route(articlePath(slug).slice(1), `content/blog/${slug}.tsx`)),
  route("compare", "routes/compare.tsx"),
  route("compare/:tool", "routes/compare-tool.tsx"),
  route("robots.txt", "routes/robots.ts"),
  route("sitemap.xml", "routes/sitemap.ts"),
  route("llms.txt", "routes/llms.ts"),
  // Last: unmatched URLs 404 through the root ErrorBoundary with the theme applied.
  route("*", "routes/not-found.tsx"),
] satisfies RouteConfig;
