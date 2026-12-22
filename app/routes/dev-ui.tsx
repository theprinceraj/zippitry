import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { Input } from "~/components/ui/input";
import { Modal } from "~/components/ui/modal";
import { Pill } from "~/components/ui/pill";
import { ThemeToggle } from "~/components/ui/theme-toggle";
import { isDevUiEnabled } from "~/lib/dev-ui";
import { siteContext } from "~/lib/site";

import type { Route } from "./+types/dev-ui";

// Dashboard only, plus off-root hosts: PR previews have no app.<root> subdomain.
export function loader({ context }: Route.LoaderArgs) {
  const site = context.get(siteContext);
  const allowedHost = site.kind === "dashboard" || (site.kind === "marketing" && site.offRoot);
  if (!isDevUiEnabled(import.meta.env) || !allowedHost) {
    throw new Response("Not Found", { status: 404 });
  }
  return null;
}

export function meta() {
  return [{ title: "UI kit · Zippitry" }];
}

export default function DevUi() {
  const [open, setOpen] = useState(false);

  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-10 px-6 py-12">
      <header>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="font-mono text-xs text-muted uppercase">/_dev/ui</p>
          <ThemeToggle />
        </div>
        <h1 className="mt-2 font-semibold tracking-tight text-5xl">
          UI kit <em>preview</em>
        </h1>
        <p className="mt-2 text-muted">Design tokens and primitives. Not shipped to production.</p>
      </header>

      <section aria-labelledby="buttons" className="flex flex-col gap-4">
        <h2 id="buttons" className="font-semibold tracking-tight text-3xl">
          Buttons
        </h2>
        {(["primary", "secondary", "ghost"] as const).map((variant) => (
          <div key={variant} className="flex flex-wrap items-center gap-3">
            {(["sm", "md", "lg"] as const).map((size) => (
              <Button key={size} variant={variant} size={size}>
                {variant} {size}
              </Button>
            ))}
            <Button variant={variant} disabled>
              disabled
            </Button>
          </div>
        ))}
      </section>

      <section aria-labelledby="cards" className="flex flex-col gap-4">
        <h2 id="cards" className="font-semibold tracking-tight text-3xl">
          Cards and pills
        </h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <Card>
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-medium">Prompt pack</h3>
              <Pill tone="danger">Locked</Pill>
            </div>
            <p className="mt-2 text-sm text-muted">Follow on X to unlock 40 prompts.</p>
          </Card>
          <Card>
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-medium">Starter guide</h3>
              <Pill tone="success">Unlocked</Pill>
            </div>
            <p className="mt-2 text-sm text-muted">
              Includes <code className="font-mono">setup.md</code>. <Pill>Free</Pill>
            </p>
          </Card>
        </div>
      </section>

      <section aria-labelledby="inputs" className="flex flex-col gap-4">
        <h2 id="inputs" className="font-semibold tracking-tight text-3xl">
          Inputs
        </h2>
        <Card className="flex flex-col gap-4">
          <Input label="Email" type="email" placeholder="you@example.com" autoComplete="email" />
          <Input label="Post link" type="url" hint="Paste the X or Instagram post you came from." />
        </Card>
      </section>

      <section aria-labelledby="modal" className="flex flex-col items-start gap-4">
        <h2 id="modal" className="font-semibold tracking-tight text-3xl">
          Modal
        </h2>
        <Button onClick={() => setOpen(true)}>Open modal</Button>
        <Modal
          open={open}
          onClose={() => setOpen(false)}
          title="Unlock this resource"
          description="Follow the creator, then come back to continue."
        >
          <Input label="Your email" type="email" autoComplete="email" />
        </Modal>
      </section>
    </main>
  );
}
