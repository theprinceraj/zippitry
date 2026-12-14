import { env } from "cloudflare:workers";
import { data, Form, Link } from "react-router";
import { z } from "zod";

import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { Input } from "~/components/ui/input";
import { handleProblem } from "~/lib/handle";
import { BIO_MAX, cleanDisplayName, DISPLAY_NAME_MAX } from "~/lib/profile";
import { siteContext } from "~/lib/site";
import { getDb } from "~/server/db/client";
import { SOCIAL_PLATFORMS, type SocialPlatform, socialsSchema } from "~/server/db/schema";
import { TenantConflictError, updateTenant } from "~/server/repo/tenants";
import type { SessionTenant } from "~/server/repo/sessions";
import { requireWorkspace } from "~/server/session";

import type { Route } from "./+types/settings";

const SOCIAL_LABELS: Record<SocialPlatform, string> = {
  x: "X",
  instagram: "Instagram",
  tiktok: "TikTok",
  youtube: "YouTube",
};

const SUSPENDED = "This workspace is suspended, so its settings cannot be changed.";
const DELETED = "This workspace is deleted, so its settings cannot be changed.";

// Only an active workspace can change its settings; a deleted one keeps its handle (SPEC §5).
function readOnlyMessage(status: string): string | null {
  if (status === "active") return null;
  return status === "deleted" ? DELETED : SUSPENDED;
}

// What a creator may change here; status, owner and storage are never read from the form.
const settingsSchema = z.object({
  displayName: z
    .string()
    .trim()
    .min(1, "Enter a display name.")
    .max(DISPLAY_NAME_MAX, `Use at most ${DISPLAY_NAME_MAX} characters.`),
  // An empty bio is stored as NULL.
  bio: z
    .string()
    .trim()
    .max(BIO_MAX, `Use at most ${BIO_MAX} characters.`)
    .transform((bio) => bio || null),
  handle: z
    .string()
    .trim()
    .toLowerCase()
    .superRefine((handle, ctx) => {
      const problem = handleProblem(handle);
      if (problem) ctx.addIssue({ code: "custom", message: problem });
    }),
  socials: socialsSchema,
});

type Values = {
  handle: string;
  displayName: string;
  bio: string;
  socials: Record<SocialPlatform, string>;
};
// Keyed by form field name: `displayName`, `socials.x`, ...; `form` is for the whole form.
type Errors = Partial<Record<string, string>>;

const socialsFrom = (get: (platform: SocialPlatform) => string): Values["socials"] => ({
  x: get("x"),
  instagram: get("instagram"),
  tiktok: get("tiktok"),
  youtube: get("youtube"),
});

const valuesOf = (tenant: SessionTenant): Values => ({
  handle: tenant.handle,
  displayName: tenant.displayName,
  bio: tenant.bio ?? "",
  socials: socialsFrom((p) => tenant.socials[p] ?? ""),
});

const fail = (status: number, errors: Errors, values: Values) =>
  data({ saved: false, errors, values }, { status });

// app.<root> only; signed-out visitors go to /login, users without a workspace to /onboarding.
function assertSettings({ context, request }: Route.LoaderArgs | Route.ActionArgs) {
  if (context.get(siteContext).kind !== "dashboard") {
    throw new Response("Not Found", { status: 404 });
  }
  return requireWorkspace(context, request);
}

export function loader(args: Route.LoaderArgs) {
  const { tenant } = assertSettings(args);
  return { values: valuesOf(tenant), readOnly: readOnlyMessage(tenant.status) };
}

export async function action(args: Route.ActionArgs) {
  const { tenant, scope } = assertSettings(args);
  // A suspended workspace's dashboard is read-only (SPEC §4).
  const readOnly = readOnlyMessage(tenant.status);
  if (readOnly) return fail(403, { form: readOnly }, valuesOf(tenant));

  const form = await args.request.formData();
  const field = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value : "";
  };
  // Socials are bare handles: trimmed, one leading "@" dropped. Empty removes the link.
  const socials = socialsFrom((p) => field(`socials.${p}`).trim().replace(/^@/, "").trim());
  const values: Values = {
    handle: field("handle").trim().toLowerCase(),
    displayName: cleanDisplayName(field("displayName")),
    bio: field("bio").trim(),
    socials,
  };

  const parsed = settingsSchema.safeParse({
    ...values,
    socials: Object.fromEntries(Object.entries(socials).filter(([, handle]) => handle)),
  });
  if (!parsed.success) {
    const errors: Errors = {};
    for (const issue of parsed.error.issues) errors[issue.path.join(".")] ??= issue.message;
    return fail(400, errors, values);
  }

  const { handle, ...profile } = parsed.data;
  let row;
  try {
    // Passing the handle only when it changes keeps the handle cache untouched otherwise;
    // updateTenant clears both the old and the new handle's entries when it does change.
    row = await updateTenant(
      scope,
      { db: getDb(env.DB), kv: env.KV },
      handle === tenant.handle ? profile : { ...profile, handle },
    );
  } catch (error) {
    if (!(error instanceof TenantConflictError) || error.column !== "handle") throw error;
    return fail(409, { handle: "That handle is taken." }, values);
  }
  if (!row) throw new Response("Not Found", { status: 404 });
  const errors: Errors = {};
  return data({ saved: true, errors, values: valuesOf(row) });
}

export const meta: Route.MetaFunction = () => [{ title: "Settings · Zippitry" }];

export default function Settings({ loaderData, actionData }: Route.ComponentProps) {
  // After a POST, show what was submitted (or saved): the loader's tenant was read before it.
  const values = actionData?.values ?? loaderData.values;
  const errors: Errors = actionData?.errors ?? {};
  const readOnly = loaderData.readOnly;
  return (
    <main className="mx-auto max-w-xl p-8">
      <p>
        <Link to="/" className="text-sm text-muted underline">
          Back to dashboard
        </Link>
      </p>
      <Card className="mt-4">
        <h1 className="text-2xl font-semibold">Settings</h1>
        {readOnly && <p className="mt-2 text-sm text-danger">{readOnly}</p>}
        {errors.form && !readOnly && <p className="mt-2 text-sm text-danger">{errors.form}</p>}
        {actionData?.saved && (
          <p role="status" className="mt-2 text-sm text-muted">
            Saved.
          </p>
        )}
        <Form method="post" className="mt-6">
          <fieldset disabled={readOnly !== null} className="grid gap-4">
            <Input
              label="Display name"
              name="displayName"
              defaultValue={values.displayName}
              error={errors.displayName}
              maxLength={DISPLAY_NAME_MAX}
              required
            />
            <div className="flex flex-col gap-1.5">
              <label htmlFor="bio" className="text-sm font-medium text-ink">
                Bio
              </label>
              <textarea
                id="bio"
                name="bio"
                rows={3}
                defaultValue={values.bio}
                maxLength={BIO_MAX}
                aria-describedby="bio-hint"
                aria-invalid={errors.bio ? true : undefined}
                className="rounded-md border border-border-strong bg-surface px-3 py-2 text-sm text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              />
              <p id="bio-hint" className={`text-sm ${errors.bio ? "text-danger" : "text-muted"}`}>
                {errors.bio ?? `Up to ${BIO_MAX} characters.`}
              </p>
            </div>
            <Input
              label="Handle"
              name="handle"
              defaultValue={values.handle}
              error={errors.handle}
              hint="Changing it moves your page to the new address; the old one stops working."
              required
              autoCapitalize="none"
              spellCheck={false}
            />
            {SOCIAL_PLATFORMS.map((p) => (
              <Input
                key={p}
                label={SOCIAL_LABELS[p]}
                name={`socials.${p}`}
                defaultValue={values.socials[p]}
                error={errors[`socials.${p}`]}
                hint="Your username, without @. Leave empty to hide it."
                autoCapitalize="none"
                spellCheck={false}
              />
            ))}
            <Button type="submit">Save</Button>
          </fieldset>
        </Form>
      </Card>
    </main>
  );
}
