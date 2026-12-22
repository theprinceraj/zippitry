import { env } from "cloudflare:workers";
import { data, Form, Link, redirect } from "react-router";

import { CreatorProfile, type CreatorProfileData } from "~/components/creator-profile";
import { Logo } from "~/components/logo";
import { PostMatch } from "~/components/post-match";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Pill, type PillProps } from "~/components/ui/pill";
import { ThemeToggle } from "~/components/ui/theme-toggle";
import { cleanDisplayName } from "~/lib/profile";
import { creatorSiteUrl, siteContext } from "~/lib/site";
import {
  skipSourceRevalidation,
  useCarriedQuery,
  useReferrerSource,
} from "~/lib/use-referrer-source";
import { CREATOR_CACHE_CONTROL, creatorTenant, loaderCacheControl } from "~/server/creator";
import { getDb } from "~/server/db/client";
import { RESOURCE_TITLE_MAX, type ResourceStatus } from "~/server/db/schema";
import { carriedQuery, trackView } from "~/server/events";
import { matchPost } from "~/server/post-match";
import { createResource, listResources, publishedResources } from "~/server/repo/resources";
import { requireWorkspace } from "~/server/session";
import { turnstileKeys } from "~/server/turnstile";

import type { Route } from "./+types/home";

// `<handle>.<root>/` (SPEC §8): the profile and its published resources.
async function creatorProfile(request: Request, handle: string) {
  const { tenant, rows: resources } = await creatorTenant(handle, publishedResources);
  // Only public fields leave the server.
  const profile: CreatorProfileData = {
    handle: tenant.handle,
    displayName: tenant.displayName,
    bio: tenant.bio,
    avatarKey: tenant.avatarKey,
    socials: tenant.socials,
    resources,
    query: carriedQuery(request),
  };
  trackView(request, tenant.id);
  // Absolute URLs for link previews, from the request origin (the root domain is config).
  const origin = new URL(request.url).origin;
  return {
    profile,
    url: `${origin}/`,
    image: tenant.avatarKey ? `${origin}/_img/${tenant.avatarKey}` : null,
    // Public; the paste box shows only when this is set: it needs Turnstile and something to find.
    siteKey: resources.length > 0 ? (turnstileKeys(env)?.siteKey ?? null) : null,
  };
}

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

// Keeps the root's Vary: Cookie and adds the creator profile's Cache-Control.
export const headers = loaderCacheControl;

export const shouldRevalidate = skipSourceRevalidation;

// Creator host: the "Paste the post link" box. Dashboard: create a draft resource from its
// title, then show it in the list.
export async function action({ context, request }: Route.ActionArgs) {
  const site = context.get(siteContext);
  if (site.kind === "creator") return matchPost(request, site.handle);
  if (site.kind !== "dashboard") throw new Response("Not Found", { status: 404 });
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
  useReferrerSource(creator !== null);
  const query = useCarriedQuery(creator?.profile.query ?? "");
  if (creator) {
    const { profile, siteKey } = creator;
    return (
      <CreatorProfile
        profile={{ ...profile, query }}
        postMatch={siteKey && <PostMatch siteKey={siteKey} result={actionData} />}
      />
    );
  }
  const signedIn = userName ? `Signed in as ${userName}.` : "You are signed in.";

  return (
    <main className="mx-auto max-w-xl p-8">
      {site.kind === "dashboard" && <Logo className="mb-6 h-8" />}
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">
          {site.kind === "dashboard" ? "Dashboard" : <Logo className="h-14" />}
        </h1>
        <ThemeToggle />
      </header>
      <p className="mt-2 text-muted">{site.kind === "dashboard" ? signedIn : "Coming soon."}</p>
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
        <p className="mt-2 flex gap-4">
          <Link className="font-medium underline" to="/stats">
            Stats
          </Link>
          <Link className="font-medium underline" to="/leads">
            Leads
          </Link>
          <Link className="font-medium underline" to="/storage">
            Storage
          </Link>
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
              defaultValue={actionData && "title" in actionData ? actionData.title : undefined}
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
      {site.kind === "marketing" && (
        <footer className="mt-10 flex gap-4 text-sm text-muted">
          <Link className="underline" to="/privacy">
            Privacy
          </Link>
          <Link className="underline" to="/terms">
            Terms
          </Link>
        </footer>
      )}
    </main>
  );
}
