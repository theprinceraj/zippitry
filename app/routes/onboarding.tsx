import { env } from "cloudflare:workers";
import { data, Form, redirect } from "react-router";

import { Logo } from "~/components/logo";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { claimedHandle, handleFromXUsername, handleProblem } from "~/lib/handle";
import { cleanDisplayName, DISPLAY_NAME_MAX } from "~/lib/profile";
import { siteContext } from "~/lib/site";
import { getDb } from "~/server/db/client";
import { captureMilestone } from "~/server/posthog";
import { createTenant, findTenantIdByOwner, TenantConflictError } from "~/server/repo/tenants";
import { findXUsername } from "~/server/repo/users";
import { requireUser, tenantContext } from "~/server/session";

import type { Route } from "./+types/onboarding";

// app.<root> only, signed in, and only until the user has a workspace (then: the dashboard).
function assertOnboarding({ context, request }: Route.LoaderArgs | Route.ActionArgs) {
  if (context.get(siteContext).kind !== "dashboard") {
    throw new Response("Not Found", { status: 404 });
  }
  const user = requireUser(context, request);
  if (context.get(tenantContext)) throw redirect("/");
  return user;
}

// The handle is prefilled with the name typed on the homepage (`?handle=`), else from the X username,
// even when that is not a valid handle: the error shows on submit, not before.
export async function loader(args: Route.LoaderArgs) {
  const user = assertOnboarding(args);
  const username = await findXUsername(getDb(env.DB), user.id);
  const claimed = claimedHandle(new URL(args.request.url).searchParams);
  return {
    handle: claimed || (username ? handleFromXUsername(username) : ""),
    displayName: user.name ?? "",
  };
}

type Errors = { handle?: string; displayName?: string };

export async function action(args: Route.ActionArgs) {
  const user = assertOnboarding(args);
  const form = await args.request.formData();
  const field = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value.trim() : "";
  };
  const handle = field("handle").toLowerCase();
  const displayName = cleanDisplayName(field("displayName"));

  const errors: Errors = {};
  const problem = handleProblem(handle);
  if (problem) errors.handle = problem;
  if (!displayName) errors.displayName = "Enter a display name.";
  else if (displayName.length > DISPLAY_NAME_MAX)
    errors.displayName = `Use at most ${DISPLAY_NAME_MAX} characters.`;
  const values = { handle, displayName };
  if (errors.handle || errors.displayName) return data({ errors, values }, { status: 400 });

  const db = getDb(env.DB);
  try {
    await createTenant(
      { db, kv: env.KV },
      { ownerUserId: user.id, handle, displayName, status: "active", storageMode: "trial" },
    );
  } catch (error) {
    if (!(error instanceof TenantConflictError)) throw error;
    // Another request (a double submit, a second tab) created this user's workspace first.
    // Checked on every conflict: SQLite reports the handle index first when both clash.
    if (await findTenantIdByOwner(db, user.id)) throw redirect("/");
    return data(
      { errors: { handle: "That handle is taken." } satisfies Errors, values },
      { status: 409 },
    );
  }
  captureMilestone(user.id, "handle_claimed");
  return redirect("/");
}

export const meta: Route.MetaFunction = () => [{ title: "Claim your handle · Zippitry" }];

export default function Onboarding({ loaderData, actionData }: Route.ComponentProps) {
  const values = actionData?.values ?? loaderData;
  const errors: Errors = actionData?.errors ?? {};
  return (
    <main className="mx-auto max-w-sm px-4 py-12 sm:py-20">
      <Logo className="mb-10 h-10" />
      <h1 className="text-3xl font-semibold tracking-tight">Claim your handle</h1>
      <p className="mt-2 text-muted">Your page lives at your handle's address.</p>
      <Form method="post" className="mt-6 grid gap-4">
        <Input
          label="Handle"
          name="handle"
          defaultValue={values.handle}
          error={errors.handle}
          hint="3 to 30 lowercase letters, digits or hyphens."
          required
          autoCapitalize="none"
          spellCheck={false}
        />
        <Input
          label="Display name"
          name="displayName"
          defaultValue={values.displayName}
          error={errors.displayName}
          maxLength={DISPLAY_NAME_MAX}
          required
        />
        <Button type="submit">Create my page</Button>
      </Form>
    </main>
  );
}
