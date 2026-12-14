// The editor's custom blocks (SPEC §8), on the props in app/lib/blocks.ts. Imported only by
// block-editor.client.tsx, so it stays in the lazily loaded editor chunk.
import {
  type BlockNoteEditor,
  BlockNoteSchema,
  defaultBlockSpecs,
  filterSuggestionItems,
  getDefaultSlashMenuItems,
  insertOrUpdateBlockForSlashMenu,
} from "@blocknote/core";
import {
  createReactBlockSpec,
  type DefaultReactSuggestionItem,
  getDefaultReactSlashMenuItems,
} from "@blocknote/react";
import { type ReactNode, useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { z } from "zod";

import {
  BLOCK_TEXT_MAX,
  CALLOUT_TONES,
  CUSTOM_BLOCK_PROPS,
  type CustomBlockType,
  IMAGE_ALT_MAX,
  imageUrl,
  stepsOf,
  videoUrl,
} from "~/lib/blocks";

// Whether the editor is editable, following changes to it (the block views outlive them).
type Editability = Pick<BlockNoteEditor, "isEditable" | "onEditableChange">;
function useEditable(editor: Editability) {
  const subscribe = useCallback(
    (onChange: () => void) => editor.onEditableChange(onChange),
    [editor],
  );
  const get = useCallback(() => editor.isEditable, [editor]);
  return useSyncExternalStore(subscribe, get, get);
}

// What every custom block's view needs from BlockNote to show the lock control.
type FrameEditor = Editability & {
  updateBlock(id: string, update: { props: { gated: boolean } }): unknown;
};
type FrameBlock = { id: string; props: { gated: boolean } };

const COPIED_MS = 2000;
const field =
  "w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-sm text-ink placeholder:text-muted focus-visible:outline-2 focus-visible:outline-ring";

function LockIcon({ open }: { open: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none">
      <rect x="3" y="7" width="10" height="7" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
      <path
        d={open ? "M5.5 7V5a2.5 2.5 0 0 1 4.9-.7" : "M5.5 7V5a2.5 2.5 0 0 1 5 0v2"}
        stroke="currentColor"
        strokeWidth="1.5"
      />
    </svg>
  );
}

// A custom block's box: its name, the `gated` lock control, and its body.
function Frame({
  label,
  block,
  editor,
  tools,
  children,
}: {
  label: string;
  block: FrameBlock;
  editor: FrameEditor;
  tools?: ReactNode;
  children: ReactNode;
}) {
  const editable = useEditable(editor);
  const { gated } = block.props;
  return (
    <div className="my-1 grid w-full gap-2 rounded-md border border-border bg-background p-3">
      <div contentEditable={false} className="flex items-center gap-2 text-xs text-muted">
        <span className="font-medium uppercase tracking-wide">{label}</span>
        <span className="flex-1" />
        {tools}
        <button
          type="button"
          aria-pressed={gated}
          disabled={!editable}
          title={
            gated
              ? "Gated: hidden until a visitor unlocks (enforced once gates go live)"
              : "Public: shown to every visitor"
          }
          onClick={() => editor.updateBlock(block.id, { props: { gated: !gated } })}
          className="inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-ink hover:bg-subtle aria-pressed:border-ink"
        >
          <LockIcon open={!gated} />
          {gated ? "Gated" : "Public"}
        </button>
      </div>
      {children}
    </div>
  );
}

// A URL input that writes to the block only once the URL passes the server's rule.
function UrlField({
  label,
  value,
  schema,
  editable,
  onCommit,
}: {
  label: string;
  value: string;
  schema: z.ZodType<string>;
  editable: boolean;
  onCommit: (url: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const error = schema.safeParse(draft.trim()).error?.issues[0]?.message;
  return (
    <label className="grid gap-1 text-sm">
      <span className="sr-only">{label}</span>
      <input
        type="url"
        value={draft}
        readOnly={!editable}
        placeholder={`${label}: https://…`}
        aria-invalid={error ? true : undefined}
        onChange={(event) => {
          setDraft(event.target.value);
          const url = schema.safeParse(event.target.value.trim());
          if (url.success) onCommit(url.data);
        }}
        className={field}
      />
      {error && <span className="text-danger">{error}</span>}
    </label>
  );
}

const promptBlock = createReactBlockSpec(
  { type: "prompt", propSchema: CUSTOM_BLOCK_PROPS.prompt, content: "none" },
  {
    render: function Prompt({ block, editor }) {
      const editable = useEditable(editor);
      const [copied, setCopied] = useState(false);
      useEffect(() => {
        if (!copied) return undefined;
        const timer = setTimeout(() => setCopied(false), COPIED_MS);
        return () => clearTimeout(timer);
      }, [copied]);
      // The clipboard is missing outside secure contexts and may refuse; then nothing is shown.
      const copy = async () => {
        try {
          if (!navigator.clipboard) return;
          await navigator.clipboard.writeText(block.props.text);
          setCopied(true);
        } catch {
          setCopied(false);
        }
      };
      const tools = (
        <button
          type="button"
          onClick={() => void copy()}
          className="rounded-full border border-border px-2 py-0.5 text-ink hover:bg-subtle"
        >
          {copied ? "Copied" : "Copy"}
        </button>
      );
      return (
        <Frame label="Prompt" block={block} editor={editor} tools={tools}>
          <textarea
            value={block.props.text}
            readOnly={!editable}
            maxLength={BLOCK_TEXT_MAX}
            spellCheck={false}
            placeholder="Paste or write the prompt. Spacing and line breaks are kept."
            onChange={(event) => editor.updateBlock(block, { props: { text: event.target.value } })}
            className={`${field} min-h-24 font-mono whitespace-pre-wrap [field-sizing:content]`}
          />
        </Frame>
      );
    },
  },
);

const stepsBlock = createReactBlockSpec(
  { type: "steps", propSchema: CUSTOM_BLOCK_PROPS.steps, content: "none" },
  {
    render: function Steps({ block, editor }) {
      const editable = useEditable(editor);
      return (
        <Frame label="Steps" block={block} editor={editor}>
          {editable ? (
            <textarea
              value={block.props.text}
              maxLength={BLOCK_TEXT_MAX}
              placeholder="One step per line"
              onChange={(event) =>
                editor.updateBlock(block, { props: { text: event.target.value } })
              }
              className={`${field} min-h-20 [field-sizing:content]`}
            />
          ) : (
            <ol className="list-decimal pl-6 text-sm text-ink">
              {stepsOf(block.props.text).map((step, i) => (
                <li key={i}>{step}</li>
              ))}
            </ol>
          )}
        </Frame>
      );
    },
  },
);

const calloutBlock = createReactBlockSpec(
  { type: "callout", propSchema: CUSTOM_BLOCK_PROPS.callout, content: "inline" },
  {
    render: function Callout({ block, editor, contentRef }) {
      const editable = useEditable(editor);
      const tools = (
        <select
          aria-label="Callout style"
          value={block.props.tone}
          disabled={!editable}
          onChange={(event) => {
            const tone = CALLOUT_TONES.find((t) => t === event.target.value);
            if (tone) editor.updateBlock(block, { props: { tone } });
          }}
          className="rounded-md border border-border bg-surface px-1 text-ink"
        >
          {CALLOUT_TONES.map((tone) => (
            <option key={tone} value={tone}>
              {tone[0].toUpperCase() + tone.slice(1)}
            </option>
          ))}
        </select>
      );
      return (
        <Frame label="Callout" block={block} editor={editor} tools={tools}>
          <div ref={contentRef} className="text-sm text-ink" />
        </Frame>
      );
    },
  },
);

const imageBlock = createReactBlockSpec(
  { type: "image", propSchema: CUSTOM_BLOCK_PROPS.image, content: "none" },
  {
    render: function ImageBlock({ block, editor }) {
      const editable = useEditable(editor);
      const { url, alt } = block.props;
      return (
        <Frame label="Image" block={block} editor={editor}>
          <UrlField
            label="Image link"
            value={url}
            schema={imageUrl}
            editable={editable}
            onCommit={(next) => editor.updateBlock(block, { props: { url: next } })}
          />
          <input
            value={alt}
            readOnly={!editable}
            maxLength={IMAGE_ALT_MAX}
            placeholder="Describe the image for screen readers"
            aria-label="Image description"
            onChange={(event) => editor.updateBlock(block, { props: { alt: event.target.value } })}
            className={field}
          />
          {url && <img src={url} alt={alt} className="max-h-80 rounded-md object-contain" />}
        </Frame>
      );
    },
  },
);

const videoBlock = createReactBlockSpec(
  { type: "video", propSchema: CUSTOM_BLOCK_PROPS.video, content: "none" },
  {
    render: function VideoBlock({ block, editor }) {
      const editable = useEditable(editor);
      return (
        <Frame label="Video" block={block} editor={editor}>
          <UrlField
            label="YouTube or Vimeo link"
            value={block.props.url}
            schema={videoUrl}
            editable={editable}
            onCommit={(next) => editor.updateBlock(block, { props: { url: next } })}
          />
          <p className="text-xs text-muted">
            The video will play on your public page once embedding arrives.
          </p>
        </Frame>
      );
    },
  },
);

const fileListBlock = createReactBlockSpec(
  { type: "fileList", propSchema: CUSTOM_BLOCK_PROPS.fileList, content: "none" },
  {
    render: function FileList({ block, editor }) {
      return (
        <Frame label="File list" block={block} editor={editor}>
          <p className="text-sm text-muted">
            This resource's files appear here, with a "Download all" button. File uploads are coming
            soon.
          </p>
        </Frame>
      );
    },
  },
);

// BlockNote's own image, video, audio and file blocks are left out: ours replace the first two,
// and the others need uploads, which come later (SPEC §11, M12).
const { image: _image, video: _video, audio: _audio, file: _file, ...builtIn } = defaultBlockSpecs;
export const schema = BlockNoteSchema.create({
  blockSpecs: {
    ...builtIn,
    prompt: promptBlock(),
    steps: stepsBlock(),
    callout: calloutBlock(),
    image: imageBlock(),
    video: videoBlock(),
    fileList: fileListBlock(),
  },
});
export type Editor = typeof schema.BlockNoteEditor;

const ITEMS: Record<CustomBlockType, Omit<DefaultReactSuggestionItem, "onItemClick">> = {
  prompt: { title: "Prompt", subtext: "Text visitors can copy", aliases: ["code", "copy"] },
  steps: { title: "Steps", subtext: "A numbered how-to", aliases: ["howto", "list"] },
  callout: { title: "Callout", subtext: "A highlighted note", aliases: ["note", "tip"] },
  image: { title: "Image", subtext: "An image from a link", aliases: ["picture", "photo"] },
  video: { title: "Video", subtext: "A YouTube or Vimeo video", aliases: ["youtube", "vimeo"] },
  fileList: { title: "File list", subtext: "The resource's files", aliases: ["download"] },
};

// The slash menu: BlockNote's items, with our blocks in place of its image and video. Only the
// core items carry a key; the React ones add icons and keep the titles.
export function slashMenuItems(editor: Editor, query: string) {
  const replaced = new Set(
    getDefaultSlashMenuItems(editor)
      .filter((item) => item.key === "image" || item.key === "video")
      .map((item) => item.title),
  );
  const builtInItems = getDefaultReactSlashMenuItems(editor).filter(
    (item) => !replaced.has(item.title),
  );
  const ours = Object.entries(ITEMS).map(([type, item]) => ({
    ...item,
    group: "Zippitry",
    onItemClick: () => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- keys of ITEMS
      insertOrUpdateBlockForSlashMenu(editor, { type: type as CustomBlockType });
    },
  }));
  return filterSuggestionItems([...builtInItems, ...ours], query);
}
