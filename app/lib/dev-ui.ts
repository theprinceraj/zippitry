// /_dev/ui exists in local dev and PR previews (preview.yml builds with VITE_DEV_UI=1),
// and is a 404 on staging and production builds.
export function isDevUiEnabled(env: { DEV: boolean; VITE_DEV_UI?: string }): boolean {
  return env.DEV || env.VITE_DEV_UI === "1";
}
