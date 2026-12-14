// /_dev/ui and /_dev/login exist in local dev and PR previews (preview.yml builds with VITE_DEV_UI=1),
// and are 404s on staging and production builds.
export function isDevUiEnabled(env: { DEV: boolean; VITE_DEV_UI?: string }): boolean {
  return env.DEV || env.VITE_DEV_UI === "1";
}
