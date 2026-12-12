import { type RouteConfig, index, route } from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  // Gated in its loader: 404 outside local dev and PR previews.
  route("_dev/ui", "routes/dev-ui.tsx"),
] satisfies RouteConfig;
