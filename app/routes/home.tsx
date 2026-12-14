import { env } from "cloudflare:workers";
import { Form, Link } from "react-router";

import { Button } from "~/components/ui/button";
import { ThemeToggle } from "~/components/ui/theme-toggle";
import { creatorSiteUrl, siteContext } from "~/lib/site";
import { requireWorkspace } from "~/server/session";

import type { Route } from "./+types/home";

// `/` on every host; which page it is depends on the host (SPEC §9).
// The dashboard needs a signed-in creator with a workspace: signed-out visitors go to /login,
// creators without a workspace to /onboarding.
export function loader({ context, request }: Route.LoaderArgs) {
  const site = context.get(siteContext);
  if (site.kind !== "dashboard") return { site, userName: null, workspace: null };
  const { user, tenant } = requireWorkspace(context, request);
  return {
    site,
    userName: user.name ?? user.email ?? "",
    workspace: {
      handle: tenant.handle,
      url: creatorSiteUrl(request.url, env.ROOT_DOMAIN, tenant.handle),
    },
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  const site = loaderData?.site;
  if (site?.kind === "creator") return [{ title: `${site.handle} · Zippitry` }];
  if (site?.kind === "dashboard") return [{ title: "Dashboard · Zippitry" }];
  return [{ title: "Zippitry" }];
}

export default function Home({ loaderData: { site, userName, workspace } }: Route.ComponentProps) {
  const [heading, text] =
    site.kind === "creator"
      ? [site.handle, "This creator's page is coming soon."]
      : site.kind === "dashboard"
        ? ["Dashboard", userName ? `Signed in as ${userName}.` : "You are signed in."]
        : ["Zippitry", "Coming soon."];

  return (
    <main className="mx-auto max-w-xl p-8">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">{heading}</h1>
        <ThemeToggle />
      </header>
      <p className="mt-2 text-muted">{text}</p>
      {workspace && (
        <p className="mt-4">
          Your page:{" "}
          <a className="font-medium underline" href={workspace.url}>
            {new URL(workspace.url).host}
          </a>{" "}
          <span className="text-muted">({workspace.handle})</span>
        </p>
      )}
      {workspace && (
        <p className="mt-2">
          <Link className="font-medium underline" to="/settings">
            Settings
          </Link>
        </p>
      )}
      {site.kind === "dashboard" && (
        <Form method="post" action="/sign-out" className="mt-6">
          <Button type="submit" variant="secondary">
            Sign out
          </Button>
        </Form>
      )}
    </main>
  );
}
