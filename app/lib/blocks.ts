// Zippitry's custom blocks (SPEC §8): type names, props and their rules. Free of BlockNote, so the
// server (blocksSchema) and the visitor renderer share them with the editor.
import { z } from "zod";

export const CALLOUT_TONES = ["info", "tip", "warning"] as const;
// YouTube and Vimeo, subdomains such as www. and m. included. The URL is stored; pages embed it.
export const VIDEO_HOSTS = ["youtube.com", "youtu.be", "vimeo.com"] as const;
export const BLOCK_TEXT_MAX = 20_000;
export const BLOCK_URL_MAX = 2048;
export const IMAGE_ALT_MAX = 300;

// Every custom block has `gated` (default false): M9 hides gated blocks until unlock.
// The shape is BlockNote's prop schema, plain data, so the editor passes it as is.
const gated = { default: false };
export const CUSTOM_BLOCK_PROPS = {
  prompt: { gated, text: { default: "" } },
  steps: { gated, text: { default: "" } },
  callout: { gated, tone: { default: "info", values: CALLOUT_TONES } },
  image: { gated, url: { default: "" }, alt: { default: "" } },
  video: { gated, url: { default: "" } },
  fileList: { gated },
} as const;
export type CustomBlockType = keyof typeof CUSTOM_BLOCK_PROPS;
// Blocks holding rich text (BlockNote "inline" content); the others hold none.
export const INLINE_CONTENT_BLOCKS: readonly CustomBlockType[] = ["callout"];

// An empty URL is a block that has none yet. Userinfo or a port can disguise the real host.
const blockUrl = (hosts?: readonly string[]) =>
  z.union([
    z.literal(""),
    z
      .url({ protocol: /^https$/, error: "Use an https:// link." })
      .max(BLOCK_URL_MAX)
      // An unparsable URL already failed z.url, so it gets no second message.
      .refine((url) => {
        const u = URL.parse(url);
        return !u || (!u.username && !u.password && !u.port);
      }, "Use an https:// link without a port or login.")
      .refine((url) => {
        const host = URL.parse(url)?.hostname;
        return !hosts || !host || hosts.some((h) => host === h || host.endsWith(`.${h}`));
      }, "Use a YouTube or Vimeo link."),
  ]);
export const imageUrl = blockUrl();
export const videoUrl = blockUrl(VIDEO_HOSTS);

const blockText = z.string().max(BLOCK_TEXT_MAX);
export const CUSTOM_BLOCK_PROP_SCHEMAS = {
  prompt: z.strictObject({ gated: z.boolean(), text: blockText }),
  steps: z.strictObject({ gated: z.boolean(), text: blockText }),
  callout: z.strictObject({ gated: z.boolean(), tone: z.enum(CALLOUT_TONES) }),
  image: z.strictObject({
    gated: z.boolean(),
    url: imageUrl,
    alt: z.string().max(IMAGE_ALT_MAX),
  }),
  video: z.strictObject({ gated: z.boolean(), url: videoUrl }),
  fileList: z.strictObject({ gated: z.boolean() }),
} satisfies Record<CustomBlockType, z.ZodType>;

export const isCustomBlockType = (type: string): type is CustomBlockType =>
  Object.hasOwn(CUSTOM_BLOCK_PROPS, type);

// A steps block's text holds one step per line; blank lines are not steps.
export const stepsOf = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
