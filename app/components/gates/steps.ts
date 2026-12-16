// What a visitor sees of a resource's gates (SPEC §7): one numbered step per gate, with the
// platform link its button opens. Built on the server, so only these fields reach the page.
import type { Gate } from "~/server/db/schema";

const PLATFORM_NAMES = { x: "X", instagram: "Instagram", tiktok: "TikTok", youtube: "YouTube" };

// Ties a Turnstile token to the email gate: set by the widget, checked by the server.
export const EMAIL_GATE_ACTION = "email-gate";

export type GateStep =
  // `href` is the intent or profile URL the step opens in a new tab. Null for a stored post link
  // that is not https: such a resource cannot be unlocked.
  | { type: "link"; label: string; href: string | null }
  // Collected in the modal, behind Turnstile; off when its keys are not set.
  | { type: "email"; label: string };

const withParam = (base: string, name: string, value: string) => {
  const url = new URL(base);
  url.searchParams.set(name, value);
  return url.toString();
};

export function gateStep(gate: Gate): GateStep {
  if (gate.type === "email") return { type: "email", label: "Enter your email address" };
  const name = PLATFORM_NAMES[gate.platform];
  if (gate.type === "follow") {
    if (gate.platform === "youtube") {
      return {
        type: "link",
        label: "Subscribe on YouTube",
        href: withParam(
          `https://www.youtube.com/channel/${gate.channelId}`,
          "sub_confirmation",
          "1",
        ),
      };
    }
    const href = {
      x: withParam("https://x.com/intent/follow", "screen_name", gate.handle),
      instagram: `https://www.instagram.com/${gate.handle}/`,
      tiktok: `https://www.tiktok.com/@${gate.handle}`,
    }[gate.platform];
    return { type: "link", label: `Follow @${gate.handle} on ${name}`, href };
  }
  const what = gate.platform === "youtube" ? "video" : "post";
  const label = `Like the ${what} on ${name}`;
  // Rows saved before a schema change, or edited by hand, are not re-validated on read.
  const url = URL.parse(gate.url);
  if (url?.protocol !== "https:") return { type: "link", label, href: null };
  // The X like intent needs the post id; a link without one opens the post itself.
  const id = gate.platform === "x" ? url.pathname.match(/\/status(?:es)?\/(\d+)/)?.[1] : null;
  const href = id ? withParam("https://x.com/intent/like", "tweet_id", id) : url.href;
  return { type: "link", label, href };
}

// The gates that make a step. Asking for the email twice adds nothing, so only the first email gate
// does; the modal, its action and `/api/e` share this list, so their step numbers agree.
export function stepGates(gates: Gate[]): Gate[] {
  const firstEmail = gates.findIndex((gate) => gate.type === "email");
  return gates.filter((gate, i) => gate.type !== "email" || i === firstEmail);
}

export const gateSteps = (gates: Gate[]): GateStep[] => stepGates(gates).map(gateStep);

// A step that cannot be completed keeps the resource locked.
export const isStepAvailable = (step: GateStep, turnstile: boolean) =>
  step.type === "email" ? turnstile : step.href !== null;
