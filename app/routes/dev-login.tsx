import { env } from "cloudflare:workers";
import { Form, redirect } from "react-router";

import { Logo } from "~/components/logo";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { isDevLoginEnabled } from "~/lib/dev-ui";
import { siteContext } from "~/lib/site";
import { getDb } from "~/server/db/client";
import { findOrCreateDevUser } from "~/server/repo/users";
import { safeRedirectPath, startSession } from "~/server/session";

import type { Route } from "./+types/dev-login";

const DEFAULT_DEV_NAME = "Test Creator";

// Local dev only (see isDevLoginEnabled), and app.<root> only: sessions live there.
function assertEnabled(context: Route.LoaderArgs["context"]) {
  const enabled = isDevLoginEnabled(import.meta.env, env.ROOT_DOMAIN);
  if (!enabled || context.get(siteContext).kind !== "dashboard") {
    throw new Response("Not Found", { status: 404 });
  }
}

export function loader({ request, context }: Route.LoaderArgs) {
  assertEnabled(context);
  return { redirectTo: safeRedirectPath(new URL(request.url).searchParams.get("redirectTo")) };
}

// POST: signs in as the dev user with that name, creating it on first use. No provider involved.
export async function action({ request, context }: Route.ActionArgs) {
  assertEnabled(context);
  const form = await request.formData();
  const raw = form.get("name");
  const name = (typeof raw === "string" && raw.trim().slice(0, 80)) || DEFAULT_DEV_NAME;
  const db = getDb(env.DB);
  const setCookie = await startSession(db, await findOrCreateDevUser(db, name));
  const to = form.get("redirectTo");
  return redirect(safeRedirectPath(typeof to === "string" ? to : null), {
    headers: { "Set-Cookie": setCookie },
  });
}

export const meta: Route.MetaFunction = () => [{ title: "Dev sign-in · Zippitry" }];

export default function DevLogin({ loaderData: { redirectTo } }: Route.ComponentProps) {
  return (
    <main className="mx-auto max-w-sm px-4 py-12 sm:py-20">
      <Logo className="mb-10 h-10" />
      <p className="font-mono text-xs text-muted">/_dev/login</p>
      <h1 className="mt-2 text-3xl font-semibold tracking-tight">Dev sign-in</h1>
      <p className="mt-2 text-muted">Signs in without a provider. Local dev only.</p>
      <Form method="post" className="mt-6 grid gap-4">
        <input type="hidden" name="redirectTo" value={redirectTo} />
        <Input label="Name" name="name" defaultValue={DEFAULT_DEV_NAME} maxLength={80} />
        <Button type="submit">Sign in</Button>
      </Form>
    </main>
  );
}
