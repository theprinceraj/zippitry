import { env } from "cloudflare:workers";
import { data, Form, Link, redirect } from "react-router";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Pill, type PillProps } from "~/components/ui/pill";
import { ThemeToggle } from "~/components/ui/theme-toggle";
import { cleanDisplayName } from "~/lib/profile";
import { creatorSiteUrl, siteContext } from "~/lib/site";
import { getDb } from "~/server/db/client";
import { RESOURCE_TITLE_MAX, type ResourceStatus } from "~/server/db/schema";
import { createResource, listResources } from "~/server/repo/resources";
import { requireWorkspace } from "~/server/session";

import type { Route } from "./+types/home";

// `/` on every host; which page it is depends on the host (SPEC §9).
// The dashboard needs a signed-in creator with a workspace: signed-out visitors go to /login,
// creators without a workspace to /onboarding.
export async function loader({ context, request }: Route.LoaderArgs) {
  const site = context.get(siteContext);
  if (site.kind !== "dashboard") return { site, userName: null, workspace: null, resources: [] };
  const { user, tenant, scope } = requireWorkspace(context, request);
  return {
    site,
    userName: user.name ?? user.email ?? "",
    workspace: {
      handle: tenant.handle,
      url: creatorSiteUrl(request.url, env.ROOT_DOMAIN, tenant.handle),
    },
    resources: await listResources(scope, getDb(env.DB)),
  };
}

// Dashboard only: create a draft resource from its title, then show it in the list.
export async function action({ context, request }: Route.ActionArgs) {
  if (context.get(siteContext).kind !== "dashboard") {
    throw new Response("Not Found", { status: 404 });
  }
  const { tenant, scope } = requireWorkspace(context, request);
  const value = (await request.formData()).get("title");
  const title = typeof value === "string" ? cleanDisplayName(value) : "";
  // A suspended workspace's dashboard is read-only (SPEC §4), like /settings.
  if (tenant.status !== "active") {
    return data(
      { error: `This workspace is ${tenant.status}, so resources cannot be created.`, title },
      { status: 403 },
    );
  }
  const error = !title
    ? "Enter a title."
    : title.length > RESOURCE_TITLE_MAX
      ? `Use at most ${RESOURCE_TITLE_MAX} characters.`
      : null;
  if (error) return data({ error, title }, { status: 400 });
  await createResource(scope, getDb(env.DB), { title });
  return redirect("/");
}

const statusTone: Record<ResourceStatus, PillProps["tone"]> = {
  draft: "neutral",
  published: "success",
  suspended: "danger",
};

export function meta({ loaderData }: Route.MetaArgs) {
  const site = loaderData?.site;
  if (site?.kind === "creator") return [{ title: `${site.handle} · Zippitry` }];
  if (site?.kind === "dashboard") return [{ title: "Dashboard · Zippitry" }];
  return [{ title: "Zippitry" }];
}

export default function Home({ loaderData, actionData }: Route.ComponentProps) {
  const { site, userName, workspace, resources } = loaderData;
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
        <section className="mt-8">
          <h2 className="text-lg font-semibold">Resources</h2>
          {resources.length === 0 ? (
            <p className="mt-2 text-muted">No resources yet. Create your first one below.</p>
          ) : (
            <ul className="mt-3 divide-y divide-border">
              {resources.map((r) => (
                <li key={r.id} className="flex items-center justify-between gap-3 py-2">
                  <Link className="truncate underline" to={`/resources/${r.id}`}>
                    {r.title}
                  </Link>
                  <Pill tone={statusTone[r.status]}>{r.status}</Pill>
                </li>
              ))}
            </ul>
          )}
          <Form method="post" className="mt-4 grid justify-items-start gap-3">
            <Input
              label="New resource"
              name="title"
              placeholder="Title"
              defaultValue={actionData?.title}
              error={actionData?.error}
              maxLength={RESOURCE_TITLE_MAX}
              required
            />
            <Button type="submit">Create</Button>
          </Form>
        </section>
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
