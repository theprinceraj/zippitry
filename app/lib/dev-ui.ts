// /_dev/ui exists in local dev and PR previews (preview.yml builds with VITE_DEV_UI=1),
// and is a 404 on staging and production builds.
export function isDevUiEnabled(env: { DEV: boolean; VITE_DEV_UI?: string }): boolean {
  return env.DEV || env.VITE_DEV_UI === "1";
}

// /_dev/login is local dev only: the /_dev/ui build gate, and also ROOT_DOMAIN "localhost" at
// runtime, so a preview build (staging config) or a misbuilt deploy never offers it.
export function isDevLoginEnabled(
  build: { DEV: boolean; VITE_DEV_UI?: string },
  rootDomain: string,
): boolean {
  return isDevUiEnabled(build) && rootDomain === "localhost";
}
