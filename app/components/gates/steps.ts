// What a visitor sees of a resource's gates (SPEC §7): one numbered step per gate, with the
// platform link its button opens. Built on the server, so only these fields reach the page.
import type { Gate } from "~/server/db/schema";

const PLATFORM_NAMES = { x: "X", instagram: "Instagram", tiktok: "TikTok", youtube: "YouTube" };

export type GateStep = {
  label: string;
  // The intent or profile URL the step opens in a new tab. Null for email, which this modal does
  // not collect yet (#26), and for a stored post link that is not https: such a resource cannot
  // be unlocked here.
  href: string | null;
};

const withParam = (base: string, name: string, value: string) => {
  const url = new URL(base);
  url.searchParams.set(name, value);
  return url.toString();
};

export function gateStep(gate: Gate): GateStep {
  if (gate.type === "email") return { label: "Enter your email address", href: null };
  const name = PLATFORM_NAMES[gate.platform];
  if (gate.type === "follow") {
    if (gate.platform === "youtube") {
      return {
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
    return { label: `Follow @${gate.handle} on ${name}`, href };
  }
  const what = gate.platform === "youtube" ? "video" : "post";
  const label = `Like the ${what} on ${name}`;
  // Rows saved before a schema change, or edited by hand, are not re-validated on read.
  const url = URL.parse(gate.url);
  if (url?.protocol !== "https:") return { label, href: null };
  // The X like intent needs the post id; a link without one opens the post itself.
  const id = gate.platform === "x" ? url.pathname.match(/\/status(?:es)?\/(\d+)/)?.[1] : null;
  return { label, href: id ? withParam("https://x.com/intent/like", "tweet_id", id) : url.href };
}
