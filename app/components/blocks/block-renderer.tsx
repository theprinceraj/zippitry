// Visitors' read-only view of a resource's blocks (SPEC §3, §8): BlockNote's document JSON as
// plain React, rendered on the server, with no BlockNote code. Every block, prop and piece of
// inline content is parsed here, and whatever does not parse (unknown types included) is skipped.
import { type CSSProperties, Fragment, type ReactNode } from "react";
import { z } from "zod";

import {
  BLOCKS_MAX_DEPTH,
  CUSTOM_BLOCK_PROP_SCHEMAS,
  type CustomBlockType,
  isCustomBlockType,
  isGated,
  stepsOf,
  videoUrl,
} from "~/lib/blocks";
import { formatBytes } from "~/lib/format-bytes";

import { LockIcon } from "../lock-icon";
import { CopyButton } from "./copy-button";

// BlockNote's colour names, as [text, background] in the light and then the dark theme.
const COLORS: Record<string, [string, string, string, string]> = {
  gray: ["#676767", "#e8e8e8", "#a3a3a3", "#383838"],
  brown: ["#7b5540", "#f1e5df", "#c79d86", "#473328"],
  red: ["#994a37", "#ffdfd6", "#e69783", "#5a2619"],
  orange: ["#8f5509", "#fbe3cd", "#daa168", "#532d00"],
  yellow: ["#796300", "#f0e8cb", "#c2ad61", "#453700"],
  green: ["#48722d", "#ddeed4", "#92bc7c", "#254112"],
  blue: ["#006d9a", "#cfedff", "#6ab8e4", "#003d5b"],
  purple: ["#6f549a", "#ece2ff", "#b7a0e4", "#3f2d5b"],
  pink: ["#904873", "#fddeee", "#dc94bc", "#542541"],
};
const palette = (name: unknown) =>
  typeof name === "string" && Object.hasOwn(COLORS, name) ? COLORS[name] : undefined;
function colorStyle(text: unknown, background: unknown): CSSProperties | undefined {
  const [t, b] = [palette(text), palette(background)];
  if (!t && !b) return undefined;
  return {
    ...(t && { color: `light-dark(${t[0]}, ${t[2]})` }),
    ...(b && { backgroundColor: `light-dark(${b[1]}, ${b[3]})` }),
  };
}

const LINK_PROTOCOLS = ["https:", "http:", "mailto:"];
// A link's href, normalised, or undefined when it is not an absolute https, http or mailto URL.
export function safeHref(href: string): string | undefined {
  const url = URL.parse(href);
  return url && LINK_PROTOCOLS.includes(url.protocol) ? url.href : undefined;
}

const YOUTUBE_ID = /^[\w-]{11}$/;
const VIMEO_ID = /^\d{1,12}$/;
// A stored video URL as a link rebuilt from its video id alone, or null when no id parses.
export function videoLink(stored: string): { href: string; site: string } | null {
  const url = videoUrl.safeParse(stored).success ? URL.parse(stored) : null;
  if (!url) return null;
  const host = url.hostname;
  const [first = "", second = ""] = url.pathname.split("/").filter(Boolean);
  const on = (domain: string) => host === domain || host.endsWith(`.${domain}`);
  let id: string | null = null;
  if (on("youtu.be")) id = first;
  else if (on("youtube.com")) {
    id = first === "watch" ? url.searchParams.get("v") : null;
    if (["embed", "shorts", "live", "v"].includes(first)) id = second;
  }
  if (id !== null && YOUTUBE_ID.test(id)) {
    return { href: `https://www.youtube.com/watch?v=${id}`, site: "YouTube" };
  }
  if (on("vimeo.com")) {
    id = first === "video" ? second : first;
    if (VIMEO_ID.test(id)) return { href: `https://vimeo.com/${id}`, site: "Vimeo" };
  }
  return null;
}

// Each field is parsed on its own: one malformed style drops only itself, not the others.
const flag = z.boolean().optional().catch(undefined);
const colour = z.string().optional().catch(undefined);
const styles = z
  .object({
    bold: flag,
    italic: flag,
    underline: flag,
    strike: flag,
    code: flag,
    textColor: colour,
    backgroundColor: colour,
  })
  .catch({});
const styledText = z.object({ type: z.literal("text"), text: z.string(), styles: styles });
const link = z.object({ type: z.literal("link"), href: z.string(), content: z.array(z.unknown()) });
const inlineItems = z.array(z.unknown()).catch([]);

function renderText({ text, styles: s }: z.infer<typeof styledText>, key: number) {
  let node: ReactNode = text;
  if (s.code) node = <code className="rounded-sm bg-subtle px-1 font-mono text-sm">{node}</code>;
  if (s.bold) node = <strong>{node}</strong>;
  if (s.italic) node = <em>{node}</em>;
  if (s.underline) node = <u>{node}</u>;
  if (s.strike) node = <s>{node}</s>;
  const style = colorStyle(s.textColor, s.backgroundColor);
  return style ? (
    <span key={key} style={style}>
      {node}
    </span>
  ) : (
    <span key={key}>{node}</span>
  );
}

const texts = (items: unknown[]) =>
  items.flatMap((item) => {
    const text = styledText.safeParse(item);
    return text.success ? [text.data] : [];
  });

// Rich text: styled text and links. A link whose href is not allowed renders as its text.
function Inline({ content }: { content: unknown }) {
  return inlineItems.parse(content).map((item, i) => {
    const text = styledText.safeParse(item);
    if (text.success) return renderText(text.data, i);
    const a = link.safeParse(item);
    if (!a.success) return null;
    const inner = texts(a.data.content).map(renderText);
    const href = safeHref(a.data.href);
    if (!href) return <span key={i}>{inner}</span>;
    return (
      <a
        key={i}
        href={href}
        rel="nofollow noopener noreferrer"
        target="_blank"
        className="underline decoration-border-strong underline-offset-2 hover:decoration-ink"
      >
        {inner}
      </a>
    );
  });
}
const plainText = (content: unknown) =>
  texts(inlineItems.parse(content))
    .map((t) => t.text)
    .join("");

const blockShape = z.object({
  type: z.string(),
  props: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).catch({}),
  content: z.unknown().optional(),
  children: z.array(z.unknown()).catch([]),
});
type Node = z.infer<typeof blockShape>;
const defaultProps = z.object({
  textColor: z.string().catch("default"),
  backgroundColor: z.string().catch("default"),
  textAlignment: z.enum(["left", "center", "right", "justify"]).catch("left"),
  level: z.number().int().min(1).max(6).catch(1),
  start: z.number().int().min(0).max(1_000_000).optional().catch(undefined),
  checked: z.boolean().catch(false),
});
const tableContent = z.object({
  type: z.literal("tableContent"),
  headerRows: z.number().int().min(0).optional().catch(undefined),
  rows: z.array(z.object({ cells: z.array(z.unknown()) })),
});
const cellContent = z
  .union([
    z.array(z.unknown()),
    z.object({ content: z.array(z.unknown()) }).transform((c) => c.content),
  ])
  .catch([]);

// Page titles are h1, so a level-1 heading is an h2.
const HEADINGS = ["h2", "h3", "h4", "h5", "h6", "h6"] as const;
const HEADING_SIZES = ["text-2xl", "text-xl"];
const LISTS = { bulletListItem: "ul", numberedListItem: "ol", checkListItem: "ul" } as const;
type ListType = keyof typeof LISTS;
const isList = (type: string): type is ListType => Object.hasOwn(LISTS, type);
const TONES = {
  info: "bg-subtle",
  tip: "border-l-4 border-accent bg-tint text-tint-ink",
  warning: "bg-danger-soft",
};

// Where a gated block was, until a visitor unlocks it (M9). It shows none of the block.
export function GatedPlaceholder() {
  return (
    <p
      data-locked
      className="flex items-center gap-2 rounded-md bg-tint px-4 py-3 text-sm font-medium text-tint-ink"
    >
      <LockIcon className="size-4" />
      Locked
    </p>
  );
}

// A file of the list. Without `href` (the owner preview) it shows no link.
export type PageFile = { name: string; size: number; href?: string };
// The "Download all" zip, likewise.
export type PageBundle = Omit<PageFile, "name">;

// Plain links, so downloads work without JavaScript.
function FileList({ files, bundle }: { files: PageFile[]; bundle: PageBundle | null }) {
  if (files.length === 0) return <p className="text-sm text-muted">No files yet</p>;
  const all = bundle && `Download all (${formatBytes(bundle.size)})`;
  return (
    <div className="grid grid-cols-1 gap-4">
      <ul className="divide-y divide-border border-y border-border">
        {files.map((file, i) => (
          <li
            key={i}
            className={`relative flex items-baseline justify-between gap-3 py-3.5 ${file.href ? "transition-colors hover:bg-subtle" : ""}`}
          >
            {file.href ? (
              <a
                href={file.href}
                rel="nofollow"
                // The whole row is the link.
                className="min-w-0 font-medium break-words underline decoration-border-strong underline-offset-2 after:absolute after:inset-0"
              >
                {file.name}
              </a>
            ) : (
              <span className="min-w-0 font-medium break-words">{file.name}</span>
            )}
            <span className="shrink-0 text-sm text-muted">{formatBytes(file.size)}</span>
          </li>
        ))}
      </ul>
      {bundle?.href ? (
        <a
          href={bundle.href}
          rel="nofollow"
          className="flex h-12 items-center justify-center rounded-md bg-accent px-5 font-medium text-accent-foreground transition-colors hover:bg-accent/85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:justify-self-start"
        >
          {all}
        </a>
      ) : (
        all && <span className="text-sm font-medium">{all}</span>
      )}
    </div>
  );
}

// A custom block whose props already passed its schema and gate.
function customBlock(
  type: CustomBlockType,
  p: Record<string, unknown>,
  content: unknown,
  { files, bundle, media, onPromptCopy }: Page,
) {
  const text = typeof p.text === "string" ? p.text : "";
  const url = typeof p.url === "string" ? p.url : "";
  switch (type) {
    case "prompt":
      return (
        <figure className="grid grid-cols-1 gap-2 rounded-md bg-subtle p-4">
          <div className="flex justify-end">
            <CopyButton text={text} onCopy={onPromptCopy} />
          </div>
          <pre className="font-mono text-sm leading-6 whitespace-pre-wrap">{text}</pre>
        </figure>
      );
    case "steps": {
      const steps = stepsOf(text);
      if (steps.length === 0) return null;
      return (
        <ol className="list-decimal space-y-2 pl-6 marker:font-medium marker:text-muted">
          {steps.map((step, i) => (
            <li key={i}>{step}</li>
          ))}
        </ol>
      );
    }
    case "callout": {
      const tone = TONES[p.tone === "tip" || p.tone === "warning" ? p.tone : "info"];
      return (
        <aside role="note" className={`rounded-md px-4 py-3 ${tone}`}>
          <Inline content={content} />
        </aside>
      );
    }
    case "image": {
      // An uploaded image shows only when the server signed it for this page.
      const fileId = typeof p.fileId === "string" ? p.fileId : "";
      const src = fileId ? media?.[fileId] : undefined;
      // Not null, which would drop the blocks nested under it too.
      if (!src) return <></>;
      const alt = typeof p.alt === "string" ? p.alt : "";
      return (
        <img
          src={src}
          alt={alt}
          loading="lazy"
          referrerPolicy="no-referrer"
          className="max-w-full rounded-md"
        />
      );
    }
    case "video": {
      const video = videoLink(url);
      if (!video) return null;
      return (
        <a
          href={video.href}
          rel="nofollow noopener noreferrer"
          target="_blank"
          className="flex min-h-12 items-center rounded-md border border-border-strong px-4 py-3 font-medium transition-colors hover:bg-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          Watch on {video.site}
        </a>
      );
    }
    default: // fileList
      return <FileList files={files} bundle={bundle} />;
  }
}

function defaultBlock(block: Node, children: ReactNode): ReactNode {
  const p = defaultProps.parse(block.props);
  const style = colorStyle(p.textColor, p.backgroundColor);
  const align = p.textAlignment === "left" ? undefined : { textAlign: p.textAlignment };
  const look = style || align ? { ...style, ...align } : undefined;
  switch (block.type) {
    case "paragraph":
      return (
        <p style={look}>
          <Inline content={block.content} />
        </p>
      );
    case "heading": {
      const Tag = HEADINGS[p.level - 1];
      return (
        <Tag
          style={look}
          className={`mt-3 font-semibold tracking-tight ${HEADING_SIZES[p.level - 1] ?? "text-lg"}`}
        >
          <Inline content={block.content} />
        </Tag>
      );
    }
    case "quote":
      return (
        <blockquote style={look} className="border-l-2 border-border-strong pl-4 text-muted">
          <Inline content={block.content} />
        </blockquote>
      );
    case "codeBlock":
      return (
        <pre className="overflow-x-auto rounded-md bg-subtle p-4 font-mono text-sm">
          <code>{plainText(block.content)}</code>
        </pre>
      );
    case "divider":
      return <hr className="border-border" />;
    case "toggleListItem":
      return (
        <details style={look}>
          <summary>
            <Inline content={block.content} />
          </summary>
          {children}
        </details>
      );
    case "table": {
      const table = tableContent.safeParse(block.content);
      if (!table.success) return null;
      return (
        <div className="overflow-x-auto">
          <table className="border-collapse text-sm">
            <tbody>
              {table.data.rows.map((row, r) => (
                <tr key={r}>
                  {row.cells.map((cell, c) => {
                    const Cell = r < (table.data.headerRows ?? 0) ? "th" : "td";
                    return (
                      <Cell key={c} className="border border-border px-3 py-2 text-left">
                        <Inline content={cellContent.parse(cell)} />
                      </Cell>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    default:
      if (!isList(block.type)) return null;
      return (
        <li style={look}>
          {block.type === "checkListItem" && (
            <input type="checkbox" checked={p.checked} disabled readOnly className="mr-2" />
          )}
          <Inline content={block.content} />
          {children}
        </li>
      );
  }
}

// Consecutive list items of one type share a list; any other block stands alone.
type Entry = { list?: ListType; start?: number; nodes: ReactNode[] };
const keyed = (nodes: ReactNode[]) => nodes.map((node, i) => <Fragment key={i}>{node}</Fragment>);

// `files` and `bundle` are what a file list shows; `fileLists` counts the lists that made it into
// the output.
type Page = {
  files: PageFile[];
  bundle: PageBundle | null;
  // Signed URLs of uploaded images, by file id.
  media?: Record<string, string>;
  fileLists: number;
  onPromptCopy?: () => void;
};

function renderBlocks(
  blocks: unknown[],
  showGated: boolean,
  depth: number,
  page: Page,
): ReactNode[] {
  if (depth > BLOCKS_MAX_DEPTH) return [];
  const entries: Entry[] = [];
  for (const raw of blocks) {
    const parsed = blockShape.safeParse(raw);
    if (!parsed.success) continue;
    const block = parsed.data;
    let props: Record<string, unknown> | undefined;
    if (isCustomBlockType(block.type)) {
      const custom = CUSTOM_BLOCK_PROP_SCHEMAS[block.type].safeParse(block.props);
      if (!custom.success) continue;
      props = custom.data;
    }
    // Any block marked gated, built-in ones included; its children are part of what it hides.
    // A gated list item stays an item of its list, so the list is not split.
    const gatedItem = isGated(block) && !showGated;
    const listsBefore = page.fileLists;
    const nested = gatedItem ? [] : renderBlocks(block.children, showGated, depth + 1, page);
    const children = nested.length > 0 ? <div className="pl-6">{keyed(nested)}</div> : null;
    const holds = isList(block.type) || block.type === "toggleListItem";
    let node: ReactNode;
    if (gatedItem) {
      node = isList(block.type) ? (
        <li>
          <GatedPlaceholder />
        </li>
      ) : (
        <GatedPlaceholder />
      );
    } else if (props && isCustomBlockType(block.type)) {
      node = customBlock(block.type, props, block.content, page);
      if (block.type === "fileList") page.fileLists++;
    } else node = defaultBlock(block, holds ? children : null);
    if (!node) {
      // Its children are dropped with it.
      page.fileLists = listsBefore;
      continue;
    }
    const last = entries.at(-1);
    if (isList(block.type) && last?.list === block.type) last.nodes.push(node);
    else if (isList(block.type)) {
      entries.push({
        list: block.type,
        start: defaultProps.parse(block.props).start,
        nodes: [node],
      });
    } else entries.push({ nodes: holds ? [node] : [node, children] });
  }
  return entries.map((entry, i) => {
    if (!entry.list) return <Fragment key={i}>{keyed(entry.nodes)}</Fragment>;
    const Tag = LISTS[entry.list];
    const marker = {
      bulletListItem: "list-disc space-y-1 pl-6",
      numberedListItem: "list-decimal space-y-1 pl-6",
    };
    return (
      <Tag
        key={i}
        start={entry.list === "numberedListItem" ? entry.start : undefined}
        className={entry.list === "checkListItem" ? "list-none space-y-1" : marker[entry.list]}
      >
        {keyed(entry.nodes)}
      </Tag>
    );
  });
}

const blockList = (blocks: unknown) => z.array(z.unknown()).catch([]).parse(blocks);

// Whether the page made of `blocks` shows the resource's files: the renderer itself answers, so
// the two cannot disagree. Pass the page's own blocks (pageBlocks) and unlock state.
export function showsFileList(blocks: unknown, showGated: boolean): boolean {
  const page: Page = { files: [], bundle: null, fileLists: 0 };
  void renderBlocks(blockList(blocks), showGated, 1, page);
  return page.fileLists > 0;
}

// Gated blocks show only as <GatedPlaceholder /> unless `showGated` (set once the visitor unlocked).
export function BlockRenderer({
  blocks,
  showGated = false,
  files = [],
  bundle = null,
  media,
  onPromptCopy,
}: {
  blocks: unknown;
  showGated?: boolean;
  files?: PageFile[];
  bundle?: PageBundle | null;
  media?: Record<string, string>;
  // A prompt reached the visitor's clipboard.
  onPromptCopy?: () => void;
}) {
  const page: Page = { files, bundle, media, fileLists: 0, onPromptCopy };
  const nodes = renderBlocks(blockList(blocks), showGated, 1, page);
  return <div className="grid grid-cols-1 gap-4 leading-7 break-words text-ink">{nodes}</div>;
}
