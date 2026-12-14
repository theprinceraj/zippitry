import { env } from "cloudflare:workers";
import { data, Form, Link, redirect } from "react-router";

import { CreatorProfile, type CreatorProfileData } from "~/components/creator-profile";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Pill, type PillProps } from "~/components/ui/pill";
import { ThemeToggle } from "~/components/ui/theme-toggle";
import { cleanDisplayName } from "~/lib/profile";
import { creatorSiteUrl, siteContext } from "~/lib/site";
import { getDb } from "~/server/db/client";
import { RESOURCE_TITLE_MAX, type ResourceStatus } from "~/server/db/schema";
import { createResource, listPublishedResources, listResources } from "~/server/repo/resources";
import { tenantScope } from "~/server/repo/scope";
import { findTenantByHandle, getTenant } from "~/server/repo/tenants";
import { requireWorkspace } from "~/server/session";

import type { Route } from "./+types/home";

const notFound = () => new Response("Not Found", { status: 404 });

// `<handle>.<root>/` (SPEC §4, §8): anonymous, so no session lookup. The handle lookup (KV-cached)
// gives the scope; the row read through it has the current status, which wins over the cache.
async function creatorProfile(request: Request, handle: string) {
  const ctx = { db: getDb(env.DB), kv: env.KV };
  const ref = await findTenantByHandle(ctx, handle);
  if (!ref || ref.status === "deleted") throw notFound();
  if (ref.status === "suspended") throw new Response("Unavailable", { status: 451 });
  const scope = tenantScope(ref.id);
  const [tenant, resources] = await Promise.all([
    getTenant(scope, ctx),
    listPublishedResources(scope, ctx.db),
  ]);
  // A stale handle cache can still point at a tenant that renamed away.
  if (!tenant || tenant.status === "deleted" || tenant.handle !== handle.toLowerCase()) {
    throw notFound();
  }
  if (tenant.status === "suspended") throw new Response("Unavailable", { status: 451 });
  // Only public fields leave the server.
  const profile: CreatorProfileData = {
    handle: tenant.handle,
    displayName: tenant.displayName,
    bio: tenant.bio,
    avatarKey: tenant.avatarKey,
    socials: tenant.socials,
    resources,
  };
  // Absolute URLs for link previews, from the request origin (the root domain is config).
  const origin = new URL(request.url).origin;
  return {
    profile,
    url: `${origin}/`,
    image: tenant.avatarKey ? `${origin}/_img/${tenant.avatarKey}` : null,
  };
}

// The creator profile is the same for every visitor (no session, no unlock state), so browsers
// may keep it for a minute; Vary: Cookie from the root still separates the theme cookie's
// variants. 60 s matches the handle cache, so edits show within the lag SPEC §4 already allows.
const CREATOR_CACHE_CONTROL = "public, max-age=60";

// `/` on every host; which page it is depends on the host (SPEC §9).
// The dashboard needs a signed-in creator with a workspace: signed-out visitors go to /login,
// creators without a workspace to /onboarding.
export async function loader({ context, request }: Route.LoaderArgs) {
  const site = context.get(siteContext);
  if (site.kind === "creator") {
    const creator = await creatorProfile(request, site.handle);
    return data(
      { site, userName: null, workspace: null, resources: [], creator },
      { headers: { "Cache-Control": CREATOR_CACHE_CONTROL } },
    );
  }
  if (site.kind !== "dashboard") {
    return { site, userName: null, workspace: null, resources: [], creator: null };
  }
  const { user, tenant, scope } = requireWorkspace(context, request);
  return {
    site,
    userName: user.name ?? user.email ?? "",
    workspace: {
      handle: tenant.handle,
      url: creatorSiteUrl(request.url, env.ROOT_DOMAIN, tenant.handle),
    },
    resources: await listResources(scope, getDb(env.DB)),
    creator: null,
  };
}

// Keeps the root's Vary: Cookie and adds the loader's Cache-Control (creator profile only).
export const headers: Route.HeadersFunction = ({ parentHeaders, loaderHeaders }) => {
  const merged = new Headers(parentHeaders);
  const cacheControl = loaderHeaders.get("Cache-Control");
  if (cacheControl) merged.set("Cache-Control", cacheControl);
  return merged;
};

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
  const creator = loaderData?.creator;
  if (creator) {
    const { displayName, handle, bio } = creator.profile;
    const title = `${displayName} (@${handle})`;
    const description = bio ?? `Resources from ${displayName} on Zippitry.`;
    return [
      { title },
      { name: "description", content: description },
      { property: "og:title", content: title },
      { property: "og:description", content: description },
      { property: "og:url", content: creator.url },
      ...(creator.image ? [{ property: "og:image", content: creator.image }] : []),
      { name: "twitter:card", content: "summary" },
    ];
  }
  if (site?.kind === "dashboard") return [{ title: "Dashboard · Zippitry" }];
  return [{ title: "Zippitry" }];
}

export default function Home({ loaderData, actionData }: Route.ComponentProps) {
  const { site, userName, workspace, resources, creator } = loaderData;
  if (creator) return <CreatorProfile profile={creator.profile} />;
  const [heading, text] =
    site.kind === "dashboard"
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
