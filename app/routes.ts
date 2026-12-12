import { type RouteConfig, index, route } from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  // Gated in its loader: 404 outside local dev and PR previews.
  route("_dev/ui", "routes/dev-ui.tsx"),
  // Resource route: POST sets or clears the theme cookie.
  route("_theme", "routes/theme.ts"),
  // Last: unmatched URLs 404 through the root ErrorBoundary with the theme applied.
  route("*", "routes/not-found.tsx"),
] satisfies RouteConfig;
