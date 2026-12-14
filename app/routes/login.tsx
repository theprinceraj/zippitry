import { redirect } from "react-router";

import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { siteContext } from "~/lib/site";
import { userContext } from "~/server/session";

import type { Route } from "./+types/login";

// `/login` on app.<root> only. The provider buttons are wired up by the Google and X sign-in issues.
export function loader({ context }: Route.LoaderArgs) {
  if (context.get(siteContext).kind !== "dashboard") {
    throw new Response("Not Found", { status: 404 });
  }
  if (context.get(userContext)) throw redirect("/");
  return null;
}

export const meta: Route.MetaFunction = () => [{ title: "Sign in · Zippitry" }];

export default function Login() {
  return (
    <main className="mx-auto max-w-sm p-8">
      <Card>
        <h1 className="text-2xl font-semibold">Sign in</h1>
        <p className="mt-2 text-muted">Sign-in opens soon.</p>
        <div className="mt-6 grid gap-3">
          <Button variant="secondary" disabled>
            Continue with Google
          </Button>
          <Button variant="secondary" disabled>
            Continue with X
          </Button>
        </div>
      </Card>
    </main>
  );
}
