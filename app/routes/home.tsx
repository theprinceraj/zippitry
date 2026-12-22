import { env } from "cloudflare:workers";
import { data, Form, Link, redirect } from "react-router";

import { CreatorProfile, type CreatorProfileData } from "~/components/creator-profile";
import { DashboardFrame } from "~/components/dashboard-frame";
import { HOME_DESCRIPTION, HOME_HEADLINE, MarketingHome } from "~/components/marketing-home";
import { PostMatch } from "~/components/post-match";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { PageHeader } from "~/components/ui/page-header";
import { Pill, type PillProps } from "~/components/ui/pill";
import { homeJsonLd } from "~/lib/marketing-meta";
import { cleanDisplayName } from "~/lib/profile";
import { creatorSiteUrl, marketingUrls, siteContext } from "~/lib/site";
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
      { site, userName: null, workspace: null, resources: [], creator, marketing: null },
      { headers: { "Cache-Control": CREATOR_CACHE_CONTROL } },
    );
  }
  if (site.kind !== "dashboard") {
    return {
      site,
      userName: null,
      workspace: null,
      resources: [],
      creator: null,
      marketing: marketingUrls(request.url, env.ROOT_DOMAIN),
    };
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
    marketing: null,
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
  const home = loaderData?.marketing?.home;
  if (!home) return [{ title: "Zippitry" }];
  return [
    { title: "Zippitry" },
    { name: "description", content: HOME_DESCRIPTION },
    { tagName: "link", rel: "canonical", href: home },
    { property: "og:type", content: "website" },
    { property: "og:site_name", content: "Zippitry" },
    { property: "og:title", content: HOME_HEADLINE },
    { property: "og:description", content: HOME_DESCRIPTION },
    { property: "og:url", content: home },
    { name: "twitter:card", content: "summary" },
    { name: "twitter:title", content: HOME_HEADLINE },
    { name: "twitter:description", content: HOME_DESCRIPTION },
    homeJsonLd(home),
  ];
}

export default function Home({ loaderData, actionData }: Route.ComponentProps) {
  const { site, userName, workspace, resources, creator, marketing } = loaderData;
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
  if (site.kind === "dashboard") {
    return (
      <DashboardFrame current="resources">
        <PageHeader
          title="Resources"
          description={userName ? `Signed in as ${userName}.` : "You are signed in."}
        >
          {workspace && (
            <a
              href={workspace.url}
              className="inline-flex h-10 items-center rounded-md border border-border-strong px-4 text-sm font-medium hover:bg-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              {`View ${new URL(workspace.url).host}`}
            </a>
          )}
        </PageHeader>
        <Form method="post" className="mt-8 flex flex-wrap items-start gap-3">
          <div className="min-w-0 flex-1 basis-60">
            <Input
              label="New resource"
              name="title"
              placeholder="Title"
              defaultValue={actionData && "title" in actionData ? actionData.title : undefined}
              error={actionData?.error}
              maxLength={RESOURCE_TITLE_MAX}
              required
            />
          </div>
          <Button type="submit" className="mt-6.5">
            Create
          </Button>
        </Form>
        {resources.length === 0 ? (
          <p className="mt-8 rounded-xl bg-subtle p-6 text-muted">
            No resources yet. Give your first one a title above.
          </p>
        ) : (
          <ul className="mt-8 divide-y divide-border border-y border-border">
            {resources.map((r) => (
              <li key={r.id}>
                <Link
                  className="flex items-center justify-between gap-3 px-2 py-4 font-medium hover:bg-subtle focus-visible:outline-2 focus-visible:outline-ring"
                  to={`/resources/${r.id}`}
                >
                  <span className="min-w-0 truncate">{r.title}</span>
                  <Pill tone={statusTone[r.status]}>{r.status}</Pill>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </DashboardFrame>
    );
  }

  return marketing && <MarketingHome signInUrl={marketing.signIn} host={marketing.host} />;
}
