// Catch-all: an unmatched URL would skip the root loader, so the 404 page would ignore the theme
// cookie. Matching here and throwing keeps the root loader running for the ErrorBoundary.
export function loader() {
  throw new Response("Not Found", { status: 404 });
}

// Never renders (the loader always throws); its presence makes this a UI route, not a resource route.
export default function NotFound() {
  return null;
}
