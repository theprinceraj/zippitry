import { ThemeToggle } from "~/components/ui/theme-toggle";
import { siteContext } from "~/lib/site";

import type { Route } from "./+types/home";

// `/` on every host; which page it is depends on the host (SPEC §9).
export function loader({ context }: Route.LoaderArgs) {
  return { site: context.get(siteContext) };
}

export function meta({ loaderData }: Route.MetaArgs) {
  const site = loaderData?.site;
  if (site?.kind === "creator") return [{ title: `${site.handle} · Zippitry` }];
  if (site?.kind === "dashboard") return [{ title: "Dashboard · Zippitry" }];
  return [{ title: "Zippitry" }];
}

export default function Home({ loaderData: { site } }: Route.ComponentProps) {
  const [heading, text] =
    site.kind === "creator"
      ? [site.handle, "This creator's page is coming soon."]
      : site.kind === "dashboard"
        ? ["Dashboard", "Sign-in is coming soon."]
        : ["Zippitry", "Coming soon."];

  return (
    <main className="mx-auto max-w-xl p-8">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">{heading}</h1>
        <ThemeToggle />
      </header>
      <p className="mt-2 text-muted">{text}</p>
    </main>
  );
}
