import { env } from "cloudflare:workers";
import {
  data,
  Form,
  isRouteErrorResponse,
  Link,
  redirect,
  type ShouldRevalidateFunctionArgs,
} from "react-router";
import { z } from "zod";

import { showsFileList } from "~/components/blocks/block-renderer";
import { DashboardFrame } from "~/components/dashboard-frame";
import { ResourceEditor } from "~/components/editor/resource-editor";
import { draftOf, editGates } from "~/components/gates/edit";
import { GatesPanel } from "~/components/gates/gates-panel";
import { PostLinksPanel } from "~/components/post-links-panel";
import { ShareLinks } from "~/components/share-links";
import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { Input } from "~/components/ui/input";
import { PageHeader } from "~/components/ui/page-header";
import { Pill, type PillProps } from "~/components/ui/pill";
import { Textarea } from "~/components/ui/textarea";
import {
  SAVE_CLOCK,
  SAVE_GONE,
  SAVE_OUTDATED,
  SAVE_ONBOARDING,
  SAVE_SIGNED_OUT,
  SAVE_STALE,
  SAVE_UNREACHABLE,
  SEQ_MAX_AHEAD_MS,
} from "~/lib/autosave";
import { IMAGE_LINK_REFUSED, keepMedia, mediaIdsOf, pageBlocks } from "~/lib/blocks";
import { parsePostUrl } from "~/lib/post-url";
import { cleanDisplayName } from "~/lib/profile";
import { creatorSiteUrl, siteContext } from "~/lib/site";
import { SLUG_MAX, SLUG_PATTERN } from "~/lib/slug";
import { readOnlyMessage } from "~/lib/workspace";
import { bundleInfo } from "~/server/bundles";
import { getDb } from "~/server/db/client";
import { captureMilestone } from "~/server/posthog";
import {
  BLOCKS_MAX_BYTES,
  blocksSchema,
  RESOURCE_TITLE_MAX,
  type ResourceStatus,
} from "~/server/db/schema";
import { deleteImage, imageFormTooLarge, storeImage } from "~/server/images";
import { listReadyFiles, listReadyMedia } from "~/server/repo/files";
import {
  deleteResource,
  getResource,
  setResourceBlocks,
  setResourceStatus,
  SlugTakenError,
  updateResource,
} from "~/server/repo/resources";
import {
  addResourcePost,
  listResourcePosts,
  PostTakenError,
  removeResourcePost,
} from "~/server/repo/resource-posts";
import type { TenantScope } from "~/server/repo/scope";
import { requireWorkspace } from "~/server/session";
import { processDueDeletions } from "~/server/uploads";

import type { Route } from "./+types/resource";

const SUMMARY_MAX = 300;
const SORT_MAX = 9999;
const SUSPENDED = "This resource is suspended by Zippitry, so it cannot be published or deleted.";

// What a creator may change here; status, blocks and gates are never read from this form.
const metadataSchema = z.object({
  title: z
    .string()
    .min(1, "Enter a title.")
    .max(RESOURCE_TITLE_MAX, `Use at most ${RESOURCE_TITLE_MAX} characters.`),
  // An empty summary is stored as NULL.
  summary: z
    .string()
    .max(SUMMARY_MAX, `Use at most ${SUMMARY_MAX} characters.`)
    .transform((summary) => summary || null),
  slug: z
    .string()
    .min(1, "Enter a slug.")
    .max(SLUG_MAX, `Use at most ${SLUG_MAX} characters.`)
    .regex(SLUG_PATTERN, "Use lowercase letters and digits, joined by single hyphens."),
  featured: z.boolean(),
  sort: z
    .string()
    .regex(/^\d{1,4}$/, `Use a whole number from 0 to ${SORT_MAX}.`)
    .transform(Number),
});

type Resource = NonNullable<Awaited<ReturnType<typeof getResource>>>;
type Values = { title: string; summary: string; slug: string; featured: boolean; sort: string };
// Keyed by form field name; `form` is for the whole page, `cover` for the image.
type Errors = Partial<Record<string, string>>;

const valuesOf = (r: Resource): Values => ({
  title: r.title,
  summary: r.summary ?? "",
  slug: r.slug,
  featured: r.featured,
  sort: String(r.sort),
});

// `gateEdit` is set only by the gates panel's posts.
const fail = (status: number, errors: Errors, values: Values) =>
  data({ saved: false, errors, values, gateEdit: null }, { status });
const saved = (row: Resource) => {
  const errors: Errors = {};
  return data({ saved: true, errors, values: valuesOf(row), gateEdit: null });
};

const notFound = () => new Response("Not Found", { status: 404 });

// app.<root> only, for the signed-in creator's own resources: any other id is a 404.
async function load({ context, request, params }: Route.LoaderArgs | Route.ActionArgs) {
  if (context.get(siteContext).kind !== "dashboard") throw notFound();
  const { user, tenant, scope } = requireWorkspace(context, request);
  const resource = await getResource(scope, getDb(env.DB), params.id);
  if (!resource) throw notFound();
  return { user, tenant, scope, resource };
}

export async function loader(args: Route.LoaderArgs) {
  const { tenant, scope, resource } = await load(args);
  const files = await listReadyFiles(scope, getDb(env.DB), resource.id);
  return {
    files: files.map(({ id, name, size }) => ({ id, name, size })),
    bundle: await bundleInfo(scope, getDb(env.DB), tenant, resource, files),
    ownStorage: tenant.storageMode === "byo",
    values: valuesOf(resource),
    status: resource.status,
    coverKey: resource.coverKey,
    gates: resource.gates.map(draftOf),
    posts: await listResourcePosts(scope, getDb(env.DB), resource.id),
    id: resource.id,
    publicUrl: new URL(
      `/r/${resource.slug}`,
      creatorSiteUrl(args.request.url, env.ROOT_DOMAIN, tenant.handle),
    ).toString(),
    blocks: resource.blocks,
    blocksSeq: resource.blocksSeq,
    readOnly: readOnlyMessage(tenant.status, "its resources"),
  };
}

// Sets (a new upload) or clears (null) the cover. The old object is deleted only after the
// row points away from it, so a failed save never leaves the resource with a missing image.
async function setCover(scope: TenantScope, resource: Resource, upload: File | null) {
  const db = getDb(env.DB);
  let coverKey: string | null = null;
  if (upload) {
    const stored = await storeImage(env, resource.tenantId, "cover", upload);
    if (!stored.ok) return fail(400, { cover: stored.error }, valuesOf(resource));
    coverKey = stored.key;
  }
  const row = await updateResource(scope, db, resource.id, { coverKey }).catch(
    async (error: unknown) => {
      if (coverKey) await deleteImage(env, coverKey);
      throw error;
    },
  );
  if (!row) {
    if (coverKey) await deleteImage(env, coverKey);
    throw notFound();
  }
  if (resource.coverKey) await deleteImage(env, resource.coverKey);
  return saved(row);
}

export async function action(args: Route.ActionArgs) {
  const { user, tenant, scope, resource } = await load(args);
  const db = getDb(env.DB);
  // A suspended workspace's dashboard is read-only (SPEC §4).
  const readOnly = readOnlyMessage(tenant.status, "its resources");
  if (readOnly) return fail(403, { form: readOnly }, valuesOf(resource));
  // Cover uploads are the only large bodies.
  if (imageFormTooLarge(args.request)) {
    return fail(413, { cover: "Use an image of at most 1 MB." }, valuesOf(resource));
  }

  const form = await args.request.formData();
  const field = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value : "";
  };
  const intent = field("intent");
  if (intent === "delete") {
    const row = await deleteResource(scope, db, resource.id);
    if (!row) {
      const current = await getResource(scope, db, resource.id);
      if (!current) throw notFound();
      return fail(409, { form: SUSPENDED }, valuesOf(current));
    }
    await processDueDeletions(env, scope, db);
    if (row.coverKey) await deleteImage(env, row.coverKey);
    return redirect("/");
  }
  if (intent === "publish" || intent === "unpublish") {
    if (resource.status === "suspended") return fail(409, { form: SUSPENDED }, valuesOf(resource));
    const row = await setResourceStatus(
      scope,
      db,
      resource.id,
      intent === "publish" ? "published" : "draft",
    );
    // Suspended (or deleted) since it was read.
    if (!row) return fail(409, { form: SUSPENDED }, valuesOf(resource));
    if (intent === "publish" && resource.status !== "published") {
      captureMilestone(user.id, "resource_published", { resourceId: resource.id });
    }
    return saved(row);
  }
  if (intent === "save-gates") {
    const gateEdit = editGates(form, tenant.socials);
    if (gateEdit.gates) {
      const row = await updateResource(scope, db, resource.id, { gates: gateEdit.gates });
      if (!row) throw notFound();
    }
    const errors: Errors = {};
    const body = { saved: Boolean(gateEdit.gates), errors, values: valuesOf(resource), gateEdit };
    return data(body, { status: gateEdit.status });
  }
  if (intent === "add-post") {
    const post = parsePostUrl(field("url"));
    if (!post) {
      const error = "Use the https:// link of a post on X, Instagram, TikTok or YouTube.";
      return fail(400, { post: error }, valuesOf(resource));
    }
    try {
      await addResourcePost(scope, db, resource.id, post);
    } catch (error) {
      if (!(error instanceof PostTakenError)) throw error;
      return fail(
        409,
        { post: "That post is already linked in your workspace." },
        valuesOf(resource),
      );
    }
    return saved(resource);
  }
  if (intent === "remove-post") {
    await removeResourcePost(scope, db, resource.id, field("post"));
    return saved(resource);
  }
  if (intent === "remove-cover") return setCover(scope, resource, null);
  if (intent === "cover") {
    const upload = form.get("cover");
    if (!(upload instanceof File)) {
      return fail(400, { cover: "Choose an image to upload." }, valuesOf(resource));
    }
    return setCover(scope, resource, upload);
  }
  // The editor's autosave posts the whole document as JSON.
  if (intent === "save-blocks") {
    const raw = field("blocks");
    if (new TextEncoder().encode(raw).length > BLOCKS_MAX_BYTES) {
      return fail(413, { blocks: "The content is larger than 256 KB." }, valuesOf(resource));
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      json = null;
    }
    const parsed = blocksSchema.safeParse(json);
    if (!parsed.success) {
      const linked = parsed.error.issues.some((issue) => issue.message === IMAGE_LINK_REFUSED);
      const error = linked ? IMAGE_LINK_REFUSED : "The content is not valid editor content.";
      return fail(400, { blocks: error }, valuesOf(resource));
    }
    // The editor numbers its saves; a missing or malformed number is not a save.
    const seq = Number(field("seq"));
    // Older editors send none; a number far ahead of the clock would lock the resource.
    if (!Number.isSafeInteger(seq) || seq < 1) {
      return fail(400, { blocks: SAVE_OUTDATED }, valuesOf(resource));
    }
    if (seq > Date.now() + SEQ_MAX_AHEAD_MS)
      return fail(400, { blocks: SAVE_CLOCK }, valuesOf(resource));
    // Before the images: a stale save is refused as such. setResourceBlocks checks it again.
    if (seq <= resource.blocksSeq) return fail(409, { blocks: SAVE_STALE }, valuesOf(resource));
    // An image block shows only an uploaded image of this resource. One that is gone (deleted
    // after its grace period, or from elsewhere) is saved without it, so the save goes through.
    const media = new Set((await listReadyMedia(scope, db, resource.id)).map((file) => file.id));
    const kept = keepMedia(parsed.data, media);
    const row = await setResourceBlocks(scope, db, resource.id, kept, seq, mediaIdsOf(kept));
    // Answered, not thrown: a thrown response would replace the editor with the error page.
    if (!row) {
      // Gone since it was read, or a newer save is already stored.
      const current = await getResource(scope, db, resource.id);
      if (!current) return fail(404, { blocks: SAVE_GONE }, valuesOf(resource));
      return fail(409, { blocks: SAVE_STALE }, valuesOf(resource));
    }
    // Images unused for long enough were queued; those due go now.
    if (row.mediaQueued > 0) await processDueDeletions(env, scope, db);
    const shows = (blocks: Resource["blocks"]) => showsFileList(pageBlocks(blocks, true), true);
    const errors: Errors = {};
    const listChanged = shows(resource.blocks) !== shows(row.blocks);
    return data({ saved: true, errors, values: valuesOf(row), gateEdit: null, listChanged });
  }
  // Only the metadata form saves: a missing or misspelled intent changes nothing.
  if (intent !== "save") return fail(400, { form: "Unknown action." }, valuesOf(resource));

  const values: Values = {
    title: cleanDisplayName(field("title")),
    summary: field("summary").trim(),
    slug: field("slug").trim().toLowerCase(),
    featured: form.get("featured") === "on",
    sort: field("sort").trim(),
  };
  const parsed = metadataSchema.safeParse(values);
  if (!parsed.success) {
    const errors: Errors = {};
    for (const issue of parsed.error.issues) errors[issue.path.join(".")] ??= issue.message;
    return fail(400, errors, values);
  }
  let row;
  try {
    row = await updateResource(scope, db, resource.id, parsed.data);
  } catch (error) {
    if (!(error instanceof SlugTakenError)) throw error;
    return fail(409, { slug: "Another of your resources uses that slug." }, values);
  }
  if (!row) {
    if (!(await getResource(scope, db, resource.id))) throw notFound();
    return fail(409, { slug: "The slug cannot be changed while this is suspended." }, values);
  }
  return saved(row);
}

// A redirect during autosave is a session that ended or a workspace not set up yet.
const redirectMessage = (response: Response) =>
  new URL(response.headers.get("Location") ?? "/", "http://x").pathname === "/onboarding"
    ? SAVE_ONBOARDING
    : SAVE_SIGNED_OUT;

// Autosave failures (network errors, thrown 404s, a signed-out redirect) come back as a failed
// save, so the editor keeps its content instead of the page switching to the error boundary.
export async function clientAction({ request, serverAction }: Route.ClientActionArgs) {
  if ((await request.clone().formData()).get("intent") !== "save-blocks") return serverAction();
  try {
    return await serverAction();
  } catch (error) {
    let message = SAVE_UNREACHABLE;
    if (isRouteErrorResponse(error) && error.status === 404) message = SAVE_GONE;
    else if (error instanceof Response) {
      if (error.status === 404) message = SAVE_GONE;
      else if (error.status >= 300 && error.status < 400) message = redirectMessage(error);
    }
    const errors: Errors = { blocks: message };
    return { saved: false, errors, values: null, gateEdit: null };
  }
}

// Autosave changes only the blocks, which the editor already holds: reloading is wasted work,
// except when the file list came or went, which decides whether a "Download all" zip is wanted.
export function shouldRevalidate({
  formData,
  actionResult,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (formData?.get("intent") !== "save-blocks") return defaultShouldRevalidate;
  return z.object({ listChanged: z.literal(true) }).safeParse(actionResult).success;
}

const statusTone: Record<ResourceStatus, PillProps["tone"]> = {
  draft: "neutral",
  published: "success",
  suspended: "danger",
};

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: `${loaderData?.values.title ?? "Resource"} · Zippitry` }];
}

// The form of the title, summary, address, order and featured. Some of its fields are in the side
// column, outside its element, and join it by this id.
const DETAILS_FORM = "details";

const DETAILS_FIELDS = { title: "title", summary: "summary", slug: "slug", sort: "order" };

// The result beside each Save: the fields and the page's "Saved." can be off screen from there.
function SaveResult({ done, errors }: { done: boolean; errors: Errors }) {
  const wrong = Object.entries(DETAILS_FIELDS).flatMap(([key, name]) =>
    errors[key] ? [name] : [],
  );
  if (wrong.length > 0) {
    return <p className="text-sm text-danger">{`Not saved. Check the ${wrong.join(" and ")}.`}</p>;
  }
  return done && <p className="text-sm text-muted">Saved.</p>;
}

export default function ResourcePage({ loaderData, actionData }: Route.ComponentProps) {
  // After a POST, show what was submitted (or saved): the loader may have read it before.
  const values = actionData?.values ?? loaderData.values;
  const errors: Errors = actionData?.errors ?? {};
  const { status, coverKey, readOnly } = loaderData;
  const gateEdit = actionData?.gateEdit;
  const savedDetails = Boolean(actionData?.saved) && !gateEdit;
  return (
    <DashboardFrame current="resources">
      <Link
        to="/"
        className="mb-3 inline-block rounded-md text-sm font-medium text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <span aria-hidden>← </span>Resources
      </Link>
      <PageHeader title={loaderData.values.title}>
        <Link
          to={`/resources/${loaderData.id}/preview`}
          className="inline-flex h-10 items-center rounded-md border border-border-strong px-4 text-sm font-medium hover:bg-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          Preview
        </Link>
      </PageHeader>
      {readOnly && <p className="mt-2 text-sm text-danger">{readOnly}</p>}
      {!readOnly && status === "suspended" && (
        <p className="mt-2 text-sm text-danger">{SUSPENDED}</p>
      )}
      {errors.form && !readOnly && errors.form !== SUSPENDED && (
        <p className="mt-2 text-sm text-danger">{errors.form}</p>
      )}
      {actionData?.saved && (
        <p role="status" className="mt-2 text-sm text-muted">
          Saved.
        </p>
      )}
      {/* Wide screens: the content at the left, everything about it at the right. One column
          otherwise, with publishing first. Grid columns and fieldsets default to their content's
          width; these may shrink on phones. */}
      <fieldset
        disabled={readOnly !== null}
        className="mt-6 grid min-w-0 grid-cols-1 gap-x-10 gap-y-8 xl:grid-cols-[minmax(0,1fr)_20rem] xl:grid-rows-[auto_1fr]"
      >
        <Card className="flex items-center justify-between gap-3 xl:col-start-2">
          <Pill tone={statusTone[status]}>{status}</Pill>
          {status !== "suspended" && (
            <Form method="post">
              <input
                type="hidden"
                name="intent"
                value={status === "published" ? "unpublish" : "publish"}
              />
              <Button type="submit" variant={status === "published" ? "secondary" : "primary"}>
                {status === "published" ? "Unpublish" : "Publish"}
              </Button>
            </Form>
          )}
        </Card>
        <div className="grid grid-cols-1 content-start gap-8 xl:col-start-1 xl:row-span-2 xl:row-start-1">
          <Form method="post" id={DETAILS_FORM} className="grid grid-cols-1 gap-5">
            <input type="hidden" name="intent" value="save" />
            <Input
              label="Title"
              name="title"
              defaultValue={values.title}
              error={errors.title}
              maxLength={RESOURCE_TITLE_MAX}
              required
            />
            <Textarea
              label="Summary"
              id="summary"
              name="summary"
              rows={3}
              defaultValue={values.summary}
              error={errors.summary}
              hint={`Optional, up to ${SUMMARY_MAX} characters.`}
              maxLength={SUMMARY_MAX}
            />
            {/* The main action once there is nothing to publish. */}
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="submit"
                variant={status === "draft" ? "secondary" : "primary"}
                className="justify-self-start"
              >
                Save
              </Button>
              <SaveResult done={savedDetails} errors={errors} />
            </div>
          </Form>
          <ResourceEditor
            key={loaderData.id}
            resourceId={loaderData.id}
            initialBlocks={loaderData.blocks}
            initialSeq={loaderData.blocksSeq}
            files={loaderData.files}
            bundle={loaderData.bundle}
            hasGates={loaderData.gates.length > 0}
            ownStorage={loaderData.ownStorage}
            readOnly={readOnly !== null}
          />
        </div>
        <div className="grid grid-cols-1 content-start divide-y divide-border *:py-8 *:first:pt-0 *:last:pb-0 max-xl:border-t max-xl:border-border max-xl:pt-8 xl:col-start-2">
          <section className="grid grid-cols-1 gap-3">
            {coverKey ? (
              <img
                src={`/_img/${coverKey}`}
                alt="Cover"
                className="aspect-video w-full max-w-md rounded-md border border-border object-cover"
              />
            ) : (
              <div aria-hidden className="aspect-video w-full max-w-md rounded-md bg-subtle" />
            )}
            <Form method="post" encType="multipart/form-data" className="flex items-start gap-3">
              <input type="hidden" name="intent" value="cover" />
              <div className="min-w-0 flex-1">
                <Input
                  label="Cover image"
                  name="cover"
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  error={errors.cover}
                  hint="PNG, JPEG or WebP, up to 1 MB."
                  required
                  className="py-2 file:mr-3 file:border-0 file:bg-transparent file:p-0 file:font-medium file:text-ink"
                />
              </div>
              <Button type="submit" variant="secondary" className="mt-6.5">
                Upload
              </Button>
            </Form>
            {coverKey && (
              <Form method="post">
                <input type="hidden" name="intent" value="remove-cover" />
                <Button type="submit" variant="ghost" size="sm" className="-ml-3">
                  Remove cover
                </Button>
              </Form>
            )}
          </section>
          <GatesPanel
            drafts={gateEdit?.drafts ?? loaderData.gates}
            errors={gateEdit?.errors ?? {}}
            notice={gateEdit?.notice}
          />
          <section className="grid grid-cols-1 gap-5">
            <Input
              form={DETAILS_FORM}
              label="Slug"
              name="slug"
              defaultValue={values.slug}
              error={errors.slug}
              hint="The end of the resource's address. Changing it breaks links to the old one."
              maxLength={SLUG_MAX}
              required
              autoCapitalize="none"
              spellCheck={false}
            />
            <Input
              form={DETAILS_FORM}
              label="Order"
              name="sort"
              type="number"
              min={0}
              max={SORT_MAX}
              defaultValue={values.sort}
              error={errors.sort}
              hint="Lower numbers come first."
              required
            />
            <label className="flex items-center gap-2 justify-self-start text-sm font-medium text-ink">
              <input
                form={DETAILS_FORM}
                type="checkbox"
                name="featured"
                defaultChecked={values.featured}
                className="size-4 accent-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              />
              Featured
            </label>
            {/* The same form's Save, for these fields: on phones the other one is far up. */}
            <div className="flex flex-wrap items-center gap-3">
              <Button
                form={DETAILS_FORM}
                type="submit"
                variant="secondary"
                className="justify-self-start"
              >
                Save
              </Button>
              <SaveResult done={savedDetails} errors={errors} />
            </div>
          </section>
          <PostLinksPanel
            key={loaderData.posts.length}
            posts={loaderData.posts}
            error={errors.post}
          />
          {/* Only a published resource of an active workspace has a page to share. */}
          {status === "published" && readOnly === null && (
            <ShareLinks
              pageUrl={loaderData.publicUrl}
              hint="Use the matching link on each platform, so your stats show where visitors came from."
            />
          )}
          {status !== "suspended" && (
            <details>
              <summary className="cursor-pointer rounded-sm text-sm font-medium text-danger focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                Delete this resource
              </summary>
              <Form method="post" className="mt-3 grid justify-items-start gap-3">
                <input type="hidden" name="intent" value="delete" />
                <p className="text-sm text-muted">
                  This deletes the resource, its cover, its files and its post links for good. It
                  cannot be undone. Emails collected by its email gate are kept, with its title.
                </p>
                <Button type="submit" variant="secondary">
                  Yes, delete it
                </Button>
              </Form>
            </details>
          )}
        </div>
      </fieldset>
    </DashboardFrame>
  );
}
