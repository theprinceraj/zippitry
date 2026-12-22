// Zippitry's custom blocks (SPEC §8): type names, props and their rules. Free of BlockNote, so the
// server (blocksSchema) and the visitor renderer share them with the editor.
import { z } from "zod";

export const CALLOUT_TONES = ["info", "tip", "warning"] as const;
// YouTube and Vimeo, subdomains such as www. and m. included. The URL is stored; pages embed it.
export const VIDEO_HOSTS = ["youtube.com", "youtu.be", "vimeo.com"] as const;
export const BLOCK_TEXT_MAX = 20_000;
export const BLOCK_URL_MAX = 2048;
export const IMAGE_ALT_MAX = 300;
// BlockNote nests through indentation. The cap keeps deep junk from exhausting the parser's
// stack: blocksSchema refuses more, and the renderer cuts deeper stored data.
export const BLOCKS_MAX_DEPTH = 32;

// Every custom block has `gated`: gated blocks stay hidden until unlock. New blocks start public,
// except file lists, which start gated so files are never public by accident.
// The shape is BlockNote's prop schema, plain data, so the editor passes it as is.
const gated = { default: false };
export const CUSTOM_BLOCK_PROPS = {
  prompt: { gated, text: { default: "" } },
  steps: { gated, text: { default: "" } },
  callout: { gated, tone: { default: "info", values: CALLOUT_TONES } },
  // `fileId` is an uploaded image (a `media` file of the resource); empty until there is one. Never a
  // link: a creator page loads images only from hosts we control (SPEC §6.3).
  image: { gated, alt: { default: "" }, fileId: { default: "" } },
  video: { gated, url: { default: "" } },
  fileList: { gated: { default: true } },
} as const;
export type CustomBlockType = keyof typeof CUSTOM_BLOCK_PROPS;
// Blocks holding rich text (BlockNote "inline" content); the others hold none.
export const INLINE_CONTENT_BLOCKS: readonly CustomBlockType[] = ["callout"];

// An empty URL is a block that has none yet. Userinfo or a port can disguise the real host.
export const videoUrl = z.union([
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
      return !host || VIDEO_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
    }, "Use a YouTube or Vimeo link."),
]);

const blockText = z.string().max(BLOCK_TEXT_MAX);
// Also what an editor opened before #143 shows: clearing the link there lets its changes save.
export const IMAGE_LINK_REFUSED =
  "Images can no longer be links. Clear the image's link and upload the image instead.";
const imageAlt = z.string().max(IMAGE_ALT_MAX);
const imageFileId = z.union([z.literal(""), z.uuid()]);
export const CUSTOM_BLOCK_PROP_SCHEMAS = {
  prompt: z.strictObject({ gated: z.boolean(), text: blockText }),
  steps: z.strictObject({ gated: z.boolean(), text: blockText }),
  callout: z.strictObject({ gated: z.boolean(), tone: z.enum(CALLOUT_TONES) }),
  image: z.strictObject({
    gated: z.boolean(),
    alt: imageAlt,
    // Optional: documents saved before uploads have none.
    fileId: imageFileId.optional(),
    // Documents and open editors from before #143 still send it, empty.
    url: z.literal("", { error: IMAGE_LINK_REFUSED }).optional(),
  }),
  video: z.strictObject({ gated: z.boolean(), url: videoUrl }),
  fileList: z.strictObject({ gated: z.boolean() }),
} satisfies Record<CustomBlockType, z.ZodType>;

export const isCustomBlockType = (type: string): type is CustomBlockType =>
  Object.hasOwn(CUSTOM_BLOCK_PROPS, type);

// Whether a stored block is gated: the one rule for the server, the renderer and the editor. A
// block whose flag is missing or malformed takes its type's default, so such a file list is gated.
export const isGated = ({ type, props }: { type: string; props: Record<string, unknown> }) =>
  typeof props.gated === "boolean"
    ? props.gated
    : isCustomBlockType(type) && CUSTOM_BLOCK_PROPS[type].gated.default;

// A steps block's text holds one step per line; blank lines are not steps.
export const stepsOf = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

// BlockNote's own audio and file blocks; blocksSchema refuses them. Files go in our file list.
export const REMOVED_BLOCK_TYPES: readonly string[] = ["audio", "file"];

type DocBlock = { type: string; props: Record<string, string | number | boolean> };
// Documents saved before our blocks (#18) may hold BlockNote's image, video, audio and file
// blocks, which the editor cannot load or the server would refuse. Video keeps a URL that passes our
// rule and loses its other props. Image keeps its description and uploaded image; one with a link
// (allowed before #143) becomes empty. Audio and file blocks are dropped, their children taking
// their place. A file list without its `gated` flag gets it spelled out (isGated).
export function normalizeLegacyBlocks<B extends DocBlock & { children: B[] }>(blocks: B[]): B[] {
  return blocks.flatMap((block): B[] => {
    const children = normalizeLegacyBlocks(block.children);
    if (REMOVED_BLOCK_TYPES.includes(block.type)) return children;
    if (block.type === "fileList") {
      return [{ ...block, props: { ...block.props, gated: isGated(block) }, children }];
    }
    const isLocked = block.props.gated === true;
    if (block.type === "image") {
      const alt = imageAlt.safeParse(block.props.alt).data ?? "";
      const fileId = imageFileId.safeParse(block.props.fileId).data ?? "";
      return [{ ...block, props: { gated: isLocked, alt, fileId }, children }];
    }
    if (block.type !== "video") return [{ ...block, children }];
    if (CUSTOM_BLOCK_PROP_SCHEMAS.video.safeParse(block.props).success) {
      return [{ ...block, children }];
    }
    const url = videoUrl.safeParse(block.props.url).data ?? "";
    return [{ ...block, props: { gated: isLocked, url }, children }];
  });
}

// The uploaded images a document's image blocks show, at most BLOCKS_MAX_DEPTH deep. Pass the
// page's own blocks (pageBlocks): gated ones are cut there, so their images are never signed.
export function mediaIdsOf(blocks: BlockTree[], depth = 1): string[] {
  if (depth > BLOCKS_MAX_DEPTH) return [];
  return blocks.flatMap((block) => {
    const image = block.type === "image" && CUSTOM_BLOCK_PROP_SCHEMAS.image.safeParse(block.props);
    const id = image && image.success ? image.data.fileId : "";
    return [...(id ? [id] : []), ...mediaIdsOf(block.children, depth + 1)];
  });
}

// The same blocks, each image block whose uploaded image is not in `kept` without it (empty).
export function keepMedia<B extends BlockTree>(blocks: B[], kept: ReadonlySet<string>): B[] {
  return blocks.map((block) => {
    const { fileId } = block.props;
    const gone =
      block.type === "image" && typeof fileId === "string" && fileId && !kept.has(fileId);
    const props = gone ? { ...block.props, fileId: "" } : block.props;
    return { ...block, props, children: keepMedia(block.children, kept) };
  });
}

// What a visitor's page may hold of a document. Loader data is serialized into the page for
// hydration, so gated blocks (and their children) are cut here, on the server, not only in the
// renderer: each becomes a content-free block the renderer shows as its "Locked" placeholder.
// A gated list item keeps its type, so the renderer keeps it in its list: a standalone
// placeholder would split the list and restart a numbered list's count.
const LIST_ITEM_TYPES = ["bulletListItem", "numberedListItem", "checkListItem"];
type BlockTree = DocBlock & { children: BlockTree[] };
export function visibleBlocks(blocks: BlockTree[], showGated: boolean): BlockTree[] {
  if (showGated) return blocks;
  return blocks.map((block) =>
    isGated(block)
      ? {
          type: LIST_ITEM_TYPES.includes(block.type) ? block.type : "locked",
          props: { gated: true },
          children: [],
        }
      : { ...block, children: visibleBlocks(block.children, false) },
  );
}

// A resource page's blocks for one visitor. `/r/:slug` renders these and `/d/:fileId` decides from
// them (showsFileList), so a download is allowed exactly when the page lists the file.
export const pageBlocks = (blocks: BlockTree[], showGated: boolean): BlockTree[] =>
  normalizeLegacyBlocks(visibleBlocks(blocks, showGated));
